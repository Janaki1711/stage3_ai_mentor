// Builds a concise 30-second Onboarding Report for faculty reviewing an
// unfamiliar repository: purpose, entry points, folder roles, stack, and
// setup/run commands. Works deterministically offline and enriches with local
// Ollama when available.

const fs = require("fs");
const path = require("path");
const { readTextFileSync, cleanProseText } = require("./paths");
const { chatWithOllama, parseJsonSafely } = require("./llm");

const ENTRY_RE = /(?:^|\/)(?:server|app|main|index|cli|bot|manage|run|wsgi|asgi)\.(?:js|ts|py|cpp|c|java|go)$|(?:^|\/)src\/(?:App|main|index)\.[jt]sx?$/i;

function extractReadmeOverview(rootDir, readmeFile) {
  if (!readmeFile) return { summary: "", commands: [] };
  let text = "";
  try {
    text = readTextFileSync(path.join(rootDir, readmeFile));
  } catch {
    return { summary: "", commands: [] };
  }

  // Extract first meaningful descriptive paragraph (skip titles, badges, HTML, code).
  const paras = [];
  let inCode = false;
  let buf = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (!line) {
      if (buf.length) {
        paras.push(buf.join(" "));
        buf = [];
      }
      continue;
    }
    if (/^(?:#|!\[|<img|<div|<p|<h\d|\[!\[|---|\*\*\*|>\s)/i.test(line)) continue;
    buf.push(line);
  }
  if (buf.length) paras.push(buf.join(" "));

  const cleanedParas = paras
    .map((p) =>
      cleanProseText(
        p.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[*_`]/g, ""),
        0
      )
    )
    .filter(Boolean);
  const picked = cleanedParas.find((p) => p.length >= 40) || cleanedParas[0] || "";
  const summary = cleanProseText(picked, 360);

  // Pull runnable command snippets from markdown code fences.
  const commands = [];
  const blockRe = /```(?:bash|sh|shell|zsh|powershell|console|)?\r?\n([\s\S]*?)```/gi;
  let m;
  while ((m = blockRe.exec(text)) && commands.length < 6) {
    for (const ln of m[1].split(/\r?\n/)) {
      const cmd = ln.replace(/^\$\s*/, "").trim();
      if (!cmd || cmd.startsWith("#")) continue;
      if (/^(?:npm|pnpm|yarn|npx|python3?|pip3?|pytest|uvicorn|flask|docker|git clone|node|mvn|gradle|go run|cargo)\b/i.test(cmd)) {
        if (!commands.includes(cmd)) commands.push(cmd.slice(0, 100));
      }
      if (commands.length >= 6) break;
    }
  }

  return { summary, commands };
}

function collectRunScripts(rootDir, allRel) {
  const pkgFiles = allRel.filter((p) => /(?:^|\/)package\.json$/i.test(p) && !/node_modules/.test(p)).slice(0, 4);
  const scripts = [];
  for (const rel of pkgFiles) {
    try {
      const pkg = JSON.parse(readTextFileSync(path.join(rootDir, rel)));
      const dir = path.posix.dirname(rel);
      const prefix = dir === "." ? "" : `(${dir}) `;
      for (const [k, v] of Object.entries(pkg.scripts || {})) {
        if (["start", "dev", "build", "test", "lint"].includes(k)) {
          scripts.push({ name: `${prefix}npm run ${k}`, command: String(v).slice(0, 80) });
        }
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return scripts.slice(0, 8);
}

function inferProjectKind(architecture, languages, templates) {
  const g = architecture.graph || {};
  const lang = (languages && languages[0] && languages[0].language) || "Unknown";
  if (templates && templates.length) return `${templates[0].name} (${lang}) application`;
  if (g.usesWebFramework && g.usesDatabase) return `Database-backed web application (${lang})`;
  if (g.usesWebFramework) return `Web / API project (${lang})`;
  if (g.usesDatabase) return `Data / database-backed ${lang} project`;
  return `${lang} software project`;
}

async function buildOnboardingReport(rootDir, { metadata, allRel, summary, languages, architecture, originality, chunks, llmStatus }) {
  const readmeInfo = extractReadmeOverview(rootDir, architecture.readme && architecture.readme.file);
  const runScripts = collectRunScripts(rootDir, allRel);
  const entryPoints = allRel
    .filter((p) => ENTRY_RE.test(p))
    .sort((a, b) => a.length - b.length)
    .slice(0, 8);

  const stack = [
    ...(languages || []).slice(0, 3).map((l) => l.language),
    ...((architecture.graph && architecture.graph.topExternal) || []).slice(0, 5).map((p) => p.name),
  ];

  const folderRoles = ((architecture.folders && architecture.folders.topLevelDirs) || []).slice(0, 6).map((d) => ({
    name: d.name,
    files: d.files,
    role:
      /^(?:frontend|client|web|ui|src\/components|views|pages)$/i.test(d.name) ? "Frontend / UI"
      : /^(?:backend|server|api|routes|controllers)$/i.test(d.name) ? "Backend / API"
      : /^(?:tests?|spec|__tests__)$/i.test(d.name) ? "Tests"
      : /^(?:models?|schemas?|db|database|migrations)$/i.test(d.name) ? "Data / Models"
      : "Application modules",
  }));

  const projectType = inferProjectKind(architecture, languages, originality && originality.templates);
  const basePurpose =
    cleanProseText(metadata.description, 360) ||
    readmeInfo.summary ||
    `${projectType} with ${summary.sourceCodeLines.toLocaleString()} student-written code lines across ${summary.analyzedFiles} analyzed files.`;

  const report = {
    projectType,
    purpose: basePurpose,
    techStack: [...new Set(stack)],
    entryPoints,
    runScripts,
    runCommands: readmeInfo.commands.length ? readmeInfo.commands : runScripts.map((s) => s.name),
    folderRoles,
    aiGenerated: false,
    modelUsed: null,
  };

  // Optional 100% offline LLM enrichment when Ollama is running locally.
  if (llmStatus && llmStatus.available) {
    try {
      const digest = [
        `Repository: ${metadata.full_name || "submission"}`,
        `Type: ${projectType}`,
        `Description: ${metadata.description || "none"}`,
        `Languages: ${(languages || []).slice(0, 4).map((l) => `${l.language} (${l.percent}%)`).join(", ")}`,
        `Folders: ${folderRoles.map((f) => `${f.name}/ -> ${f.role}`).join(", ") || "root"}`,
        `Packages: ${((architecture.graph && architecture.graph.topExternal) || []).map((p) => p.name).join(", ") || "none"}`,
        `Entry points: ${entryPoints.join(", ") || "none"}`,
        `Key files: ${(chunks || []).slice(0, 8).map((c) => `${c.file}${c.symbol ? `:${c.symbol}` : ""}`).join(", ")}`,
        readmeInfo.summary ? `README excerpt: ${readmeInfo.summary}` : "",
      ].filter(Boolean).join("\n");

      const reply = await chatWithOllama(
        [
          {
            role: "system",
            content:
              "You summarize student GitHub projects for university faculty in simple plain English. Reply ONLY as JSON: {\"purpose\": \"2-3 sentence summary of what the project does and how components fit\", \"keyFlows\": [\"short flow 1\", \"short flow 2\"]}. Do not invent features not supported by the digest.",
          },
          { role: "user", content: digest },
        ],
        { model: llmStatus.selectedModel, timeoutMs: 15000, json: true, numPredict: 160, numCtx: 1536 }
      );
      const parsed = parseJsonSafely(reply.content);
      if (parsed && typeof parsed.purpose === "string" && parsed.purpose.trim().length > 20) {
        report.purpose = cleanProseText(parsed.purpose, 500);
        if (Array.isArray(parsed.keyFlows)) {
          report.keyFlows = parsed.keyFlows
            .filter((x) => typeof x === "string" && x.trim())
            .map((x) => cleanProseText(x, 180))
            .slice(0, 4);
        }
        report.aiGenerated = true;
        report.modelUsed = reply.model;
      }
    } catch {
      // keep clean deterministic report on timeout/failure
    }
  }

  return report;
}

module.exports = { buildOnboardingReport };
