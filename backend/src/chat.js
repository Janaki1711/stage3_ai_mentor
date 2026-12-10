// Instant Offline Faculty Code Search + Structured Answers powered by
// all-MiniLM-L6-v2 + ms-marco-MiniLM-L-6-v2 reranking + static analysis facts.
// Optional on-demand local Ollama prose explanation when explicitly requested.

const { retrieveRelevantChunks } = require("./rag");
const { checkOllamaStatus, streamChatWithOllama } = require("./llm");
const { repairGarbledUtf16String, cleanProseText } = require("./paths");

const CONVERSATIONAL_RE = /^(?:hi|hello|hey|ok|okay|thanks|thank you|continue|more|next|yes|no|help|\?+)$/i;

function isConversationalOnly(question) {
  const clean = String(question || "").trim();
  if (CONVERSATIONAL_RE.test(clean)) return true;
  return clean.split(/\s+/).length <= 1 && clean.length < 5;
}

function trimCleanly(text, maxLen = 220) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || s.length <= maxLen) return s;
  const sub = s.slice(0, maxLen);
  const sentenceEnd = Math.max(sub.lastIndexOf(". "), sub.lastIndexOf("! "), sub.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(maxLen * 0.45)) {
    return sub.slice(0, sentenceEnd + 1).trim();
  }
  const wordEnd = sub.lastIndexOf(" ");
  const clipped = (wordEnd > 40 ? sub.slice(0, wordEnd) : sub).replace(/[,;:\-]+$/, "").trim();
  return `${clipped}...`;
}

function extractLeadingComment(code) {
  const lines = String(code || "").split(/\r?\n/);
  const notes = [];
  for (const raw of lines.slice(0, 14)) {
    const ln = raw.trim();
    if (!ln || /^#!/.test(ln)) continue;
    if (/^(?:\/\/|#|"""|'''|\*|\/\*)/.test(ln)) {
      const cleaned = ln
        .replace(/^\/\*+|\*+\/$|^\*+\s?|^\/\/+\s?|^#+\s?|^"""|"""$|^'''|'''$/g, "")
        .trim();
      if (cleaned && cleaned.length > 8 && !/^[-=*#\/]{3,}$/.test(cleaned)) {
        notes.push(cleaned);
      }
    } else if (notes.length) {
      break;
    } else {
      break;
    }
  }
  return trimCleanly(notes.join(" "), 220);
}

const SIGNATURE_NOISE_RE = /^(?:import|from|using|package|#include|\{|\}|<\/?div\b|export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type)\b|async\s+def\b|def\b)/;

function extractHighlightLine(code, query) {
  const words = String(query || "")
    .toLowerCase()
    .match(/[a-z0-9_]{3,}/g) || [];
  const lines = String(code || "").split(/\r?\n/);
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln || /^#!/.test(ln) || ln.length < 10 || SIGNATURE_NOISE_RE.test(ln)) continue;
    const low = ln.toLowerCase();
    if (words.some((w) => low.includes(w))) {
      return trimCleanly(ln, 140);
    }
  }
  const meaningful = lines.map((l) => l.trim()).find((l) => l.length > 15 && !/^#!/.test(l) && !SIGNATURE_NOISE_RE.test(l) && !/^(?:\/\/|#)/.test(l));
  return meaningful ? trimCleanly(meaningful, 140) : "";
}

function buildStaticFactSections(result, question) {
  const q = question.toLowerCase();
  const sections = [];
  const onboarding = result.onboarding || {};
  const arch = result.architecture || {};
  const rob = result.robustness || {};
  const secrets = result.secrets || {};
  const testing = result.testing || {};
  const prov = result.provenance || {};
  const auth = result.authorship || {};

  // 1. Flow / Architecture / Project Overview / Features
  if (/\b(?:flows?|architect\w*|works?|working|structures?|overview|pipeline|interact\w*|modules?|entry|start|runs?|how|what does|features?|capabilit\w*|purpose|system|project|stack|main)\b/.test(q)) {
    const lines = [];
    const cleanPurpose = cleanProseText(onboarding.purpose, 360);
    if (cleanPurpose) lines.push(`- **Purpose:** ${cleanPurpose}`);
    if (onboarding.techStack && onboarding.techStack.length) {
      lines.push(`- **Tech stack:** ${onboarding.techStack.slice(0, 6).join(", ")}`);
    }
    if (arch.visual && arch.visual.layers && arch.visual.layers.length) {
      lines.push(`- **Layers:** ${arch.visual.layers.map((l) => `${l.name} (${l.count})`).join(" -> ")}`);
    }
    if (onboarding.entryPoints && onboarding.entryPoints.length) {
      lines.push(`- **Entry points:** ${onboarding.entryPoints.slice(0, 4).map((e) => `\`${e}\``).join(", ")}`);
    }
    if (onboarding.folderRoles && onboarding.folderRoles.length) {
      const folders = onboarding.folderRoles.filter((f) => f.name !== "(root)").slice(0, 5);
      if (folders.length) {
        lines.push(`- **Key modules:** ${folders.map((f) => `\`${f.name}/\` (${f.files} files)`).join(", ")}`);
      }
    }
    if (lines.length) sections.push({ heading: "Project Flow & Structure (from static analysis)", lines });
  }

  // 2. Errors / Reliability / Swallowed exceptions
  if (/\b(?:errors?|catch|exceptions?|swallow\w*|fail\w*|crash\w*|robust\w*|try|reliab\w*|bugs?)\b/.test(q)) {
    const lines = [];
    const groups = rob.groups || [];
    const swallowed = groups.find((g) => g.type === "swallowed-error");
    if (swallowed) {
      lines.push(`- **Swallowed errors:** ${swallowed.count} empty catch/except blocks across ${swallowed.files} file(s).`);
      for (const s of (swallowed.samples || []).slice(0, 3)) {
        lines.push(`  - \`${s.file}:${s.line}\` — ${s.label}: \`${s.snippet}\``);
      }
    } else if (rob.totalFindings !== undefined) {
      lines.push(`- **Swallowed errors:** 0 empty catch/except blocks detected.`);
    }
    if (rob.structuralCount) {
      lines.push(`- **Syntax/brace warnings:** ${rob.structuralCount} file(s) (${(rob.structuralIssues || []).slice(0, 2).map((x) => `\`${x.file}\`: ${x.issues}`).join("; ")})`);
    }
    if (lines.length) sections.push({ heading: "Error Handling Scan", lines });
  }

  // 3. Input validation / Security / Secrets / Injection
  if (/\b(?:validat\w*|secur\w*|auth\w*|secrets?|tokens?|passwords?|keys?|inject\w*|sanitiz\w*|inputs?|vuln\w*|env|urls?|hardcod\w*)\b/.test(q)) {
    const lines = [];
    lines.push(`- **Committed secrets scan:** ${secrets.total || 0} finding(s) (${secrets.high || 0} high severity).`);
    const secGroups = (rob.groups || []).filter((g) => !/debug|comment/.test(g.type));
    for (const g of secGroups.slice(0, 3)) {
      const sample = g.samples && g.samples[0] ? ` (e.g. \`${g.samples[0].file}:${g.samples[0].line}\`)` : "";
      lines.push(`- **${g.label}:** ${g.count} in ${g.files} file(s)${sample}`);
    }
    if (lines.length) sections.push({ heading: "Security & Validation Scan", lines });
  }

  // 4. Testing & Verification
  if (/\b(?:tests?|assert\w*|pytest|jest|unit|specs?|coverage|verify)\b/.test(q)) {
    const lines = [
      `- **Test suite:** ${testing.testFiles || 0} test file(s), ${testing.testLines || 0} test lines (${testing.testToSourceRatioPercent || 0}% of source lines).`,
    ];
    if (testing.evidence && testing.evidence.cases) {
      lines.push(`- **Evidence:** ${testing.evidence.cases} test cases with ${testing.evidence.assertions} assertions.`);
    }
    if (onboarding.runCommands && onboarding.runCommands.length) {
      lines.push(`- **Commands found in README:** ${onboarding.runCommands.slice(0, 2).map((c) => `\`${c}\``).join(", ")}`);
    }
    sections.push({ heading: "Testing Scan", lines });
  }

  // 5. Fork / Authorship
  if (/\b(?:forks?|authors?|contribut\w*|blame|who wrote|original|commits?)\b/.test(q)) {
    const lines = [];
    if (prov.isFork && prov.postFork) {
      lines.push(`- **Fork contribution:** Forked from \`${prov.parent}\` — ${prov.postFork.codeSharePercent}% post-fork code added (+${prov.postFork.codeAdditions} lines across ${prov.postFork.commitsAhead} commit(s)).`);
    }
    if (auth.contributors && auth.contributors.length) {
      lines.push(`- **Top contributors:** ${auth.contributors.slice(0, 4).map((c) => `${c.name} (${c.percent}%)`).join(", ")}`);
    }
    if (lines.length) sections.push({ heading: "Authorship & Provenance", lines });
  }

  return sections;
}

function buildStructuredAnswer({ result, question, matched, mode }) {
  const parts = [];
  const factSections = buildStaticFactSections(result, question);

  for (const sec of factSections) {
    parts.push(`**${sec.heading}**\n${sec.lines.join("\n")}`);
  }

  if (matched.length) {
    const keyTerms = [...new Set(
      matched
        .slice(0, 4)
        .flatMap((c) => [
          c.symbol && !/^[(<]/.test(c.symbol) ? c.symbol : null,
          ...(String(c.code || "").match(/\b(?:scapy|dpkt|fastapi|websocket|sqlite|react|numpy|pil|sklearn|tcp|udp|icmp|arp|dns|http|json|jwt|pydantic|express)\b/gi) || []),
        ])
        .filter(Boolean)
    )].slice(0, 7);

    const topLines = matched.slice(0, 3).map((c, idx) => {
      const sym = c.symbol && c.symbol !== "(module top-level)" ? ` (\`${c.symbol}\`)` : "";
      const comment = extractLeadingComment(c.code);
      const highlight = comment || extractHighlightLine(c.code, question) || c.summary || "Matched code block";
      const label = idx === 0 ? "Top match" : `Match ${idx + 1}`;
      return `- **${label} — \`${c.file}:${c.startLine}-${c.endLine}\`${sym}:** ${highlight}`;
    });
    if (keyTerms.length) {
      topLines.push(`- **Key symbols / APIs in matches:** ${keyTerms.map((t) => `\`${t}\``).join(", ")}`);
    }
    parts.push(`**Most Relevant Code Locations (${mode})**\n${topLines.join("\n")}`);
  } else {
    parts.push("No matching indexed snippets were found for that query. Try naming a feature, file, or concept in the repository.");
  }

  return parts.join("\n\n");
}

async function answerRepoQuestion({ analysisId, result, chunks, question }) {
  const cleanQuestion = String(question || "").trim();
  if (!cleanQuestion) {
    const err = new Error("Please enter a question about the repository.");
    err.status = 400;
    throw err;
  }
  if (!chunks || !chunks.length) {
    const err = new Error("This saved analysis does not have indexed code snippets yet. Click Re-analyze to enable Code Chat.");
    err.status = 409;
    throw err;
  }

  if (isConversationalOnly(cleanQuestion)) {
    return {
      analysisId,
      answer:
        "Ask a specific question about this project's features, files, error handling, validation, or workflow — for example:\n" +
        "- *\"Where is user input validated before saving or processing?\"*\n" +
        "- *\"Explain the end-to-end flow of this project.\"*\n" +
        "- *\"Where are errors handled or potentially swallowed?\"*",
      citations: [],
      retrievalMode: "instant",
      model: null,
      llmAvailable: false,
      canExplainWithAi: false,
    };
  }

  const { items: rawMatched, mode } = await retrieveRelevantChunks(chunks, cleanQuestion, 6);
  const matched = [...rawMatched];
  const isOverviewQuery = /\b(?:features?|capabilit\w*|what does|overview|main|architecture|purpose|how does)\b/i.test(cleanQuestion);
  if (isOverviewQuery && !matched.some((c) => c.kind === "docs" || /^readme/i.test(c.file || ""))) {
    const readmeChunk = chunks.find((c) => c.kind === "docs" || /^readme/i.test(c.file || ""));
    if (readmeChunk) matched.splice(Math.min(1, matched.length), 0, readmeChunk);
  }
  const finalMatched = matched.slice(0, 6);
  const llmStatus = await checkOllamaStatus();

  const citations = finalMatched.map((c) => ({
    file: c.file,
    startLine: c.startLine,
    endLine: c.endLine,
    symbol: c.symbol || null,
    language: c.language || null,
    code: c.code,
  }));

  const answer = buildStructuredAnswer({ result, question: cleanQuestion, matched: finalMatched, mode });

  return {
    analysisId,
    answer,
    citations,
    retrievalMode: mode,
    model: null,
    llmAvailable: Boolean(llmStatus && llmStatus.available),
    selectedAiModel: llmStatus && llmStatus.available ? llmStatus.selectedModel : null,
    canExplainWithAi: Boolean(llmStatus && llmStatus.available && citations.length),
  };
}

/**
 * Streams a concise local Ollama explanation grounded strictly in the already-
 * retrieved code citations. Runs automatically after hybrid retrieval unless stopped.
 */
async function streamAiExplanation({ result, question, citations, onMeta, onToken, signal }) {
  const cleanQuestion = String(question || "").trim();
  const cites = Array.isArray(citations) ? citations : [];
  if (!cleanQuestion || !cites.length) {
    const err = new Error("Question and code citations are required for AI explanation.");
    err.status = 400;
    throw err;
  }

  const onboarding = result.onboarding || {};
  const folderList = (onboarding.folderRoles || [])
    .filter((f) => f.name && f.name !== "(root)")
    .slice(0, 4)
    .map((f) => `${f.name} (${f.role})`)
    .join(", ");
  const hasPy = (onboarding.techStack || []).some((s) => /^python$/i.test(s));
  const hasTsJs = (onboarding.techStack || []).some((s) => /^(?:typescript|javascript|next|react)$/i.test(s));
  const stackNote = hasPy && hasTsJs ? " (Python = backend API/services, TypeScript/React = frontend UI)" : "";
  const projectHeader = [
    `Repo: ${(result.repo && result.repo.fullName) || "unknown"}`,
    onboarding.projectType ? `Type: ${onboarding.projectType}` : "",
    onboarding.purpose ? `Overview: ${cleanProseText(onboarding.purpose, 220)}` : "",
    onboarding.techStack && onboarding.techStack.length ? `Stack: ${onboarding.techStack.slice(0, 6).join(", ")}${stackNote}` : "",
    folderList ? `Modules: ${folderList}` : "",
    onboarding.entryPoints && onboarding.entryPoints.length ? `Entry points: ${onboarding.entryPoints.slice(0, 3).join(", ")}` : "",
    onboarding.keyFlows && onboarding.keyFlows.length ? `Flows: ${onboarding.keyFlows.slice(0, 2).join("; ")}` : "",
  ].filter(Boolean).join("\n");

  const distinctCites = [];
  const seenFiles = new Set();
  for (const c of cites) {
    if (!seenFiles.has(c.file)) {
      seenFiles.add(c.file);
      distinctCites.push(c);
    }
    if (distinctCites.length >= 3) break;
  }

  const contextText = distinctCites
    .map((c, idx) => {
      const header = `[${idx + 1}] ${c.file}:${c.startLine}-${c.endLine}${c.symbol ? ` (${c.symbol})` : ""}`;
      return `${header}\n\`\`\`${c.language || ""}\n${String(c.code || "").slice(0, 360)}\n\`\`\``;
    })
    .join("\n\n");

  const llmStatus = await checkOllamaStatus();
  if (!llmStatus.available) {
    const err = new Error(llmStatus.reason);
    err.status = 503;
    throw err;
  }

  if (onMeta) onMeta({ model: llmStatus.selectedModel });

  const messages = [
    {
      role: "system",
      content:
        "You explain how a software project works to university faculty. Using ONLY the project overview and code excerpts, answer concretely in 3-4 concise bullet points or sentences focused on real capabilities, backend/frontend wiring, and data flow (skip UI styling/hero markup). Cite exact `[file:start-end]` paths where useful and finish cleanly.",
    },
    {
      role: "user",
      content: `${projectHeader}\n\nExcerpts:\n${contextText}\n\nQuestion: ${cleanQuestion}`,
    },
  ];

  const reply = await streamChatWithOllama(
    messages,
    { model: llmStatus.selectedModel, timeoutMs: 120000, numPredict: 360, numCtx: 1792, signal },
    onToken
  );

  return { model: reply.model, content: reply.content.trim() };
}

module.exports = { answerRepoQuestion, streamAiExplanation };
