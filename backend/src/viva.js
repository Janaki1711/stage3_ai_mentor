// Builds a Domain-Adaptive Project-First oral-defence sheet grounded in the
// submission's actual domain, extracted features, API endpoints, module roles,
// real static-analysis flaws, testing evidence, and authorship/provenance.

const fs = require("fs");
const path = require("path");
const { isGeneratedPath, readTextFileSync, repairGarbledUtf16String, cleanProseText } = require("./paths");
const { checkOllamaStatus, streamChatWithOllama } = require("./llm");

const MAX_FUNCTIONS = 6;
const MAX_MCQ = 6;
const MAX_SNIPPET_LINES = 35;
const VIVA_SHEET_VERSION = 5;

function trimWords(text, maxLen = 140) {
  return cleanProseText(text, maxLen, { ellipsis: false });
}

const TECH_ROLES = [
  { re: /^(react|vue|svelte|angular|next|nuxt|three|leaflet|recharts)$/i, role: "Frontend UI or interactive visualization" },
  { re: /^(fastapi|express|flask|django|koa|hapi|nestjs|starlette|spring)$/i, role: "Backend HTTP API and routing" },
  { re: /^(sklearn|scikit-learn|tensorflow|torch|pytorch|keras|xgboost|transformers|onnxruntime|numpy|pandas|scipy|pil|pillow|cv2)$/i, role: "Data processing, image/math computation, or ML" },
  { re: /^(sqlite3|better-sqlite3|sqlalchemy|prisma|mongoose|pymongo|pg|mysql2|psycopg2?|redis)$/i, role: "Data persistence or database queries" },
  { re: /^(pytest|jest|vitest|mocha|playwright|cypress|junit)$/i, role: "Automated testing and verification" },
  { re: /^(scapy|dpkt|pyshark|simple-git|axios|requests|httpx|okhttp3|retrofit2?)$/i, role: "Networking, packet parsing, or HTTP/Git integration" },
];

function readSnippet(rootDir, file, startLine, endLine) {
  if (!rootDir || !file) return null;
  try {
    const lines = readTextFileSync(path.join(rootDir, file)).split(/\r\n|\r|\n/);
    const s = Math.max(0, (startLine || 1) - 1);
    const e = Math.min(lines.length, endLine || s + MAX_SNIPPET_LINES, s + MAX_SNIPPET_LINES);
    const code = lines.slice(s, e).join("\n");
    return code ? { startLine: s + 1, endLine: e, truncated: (endLine || e) > e, code } : null;
  } catch {
    return null;
  }
}

async function blameRange(git, file, startLine, endLine) {
  let out;
  try {
    out = await git.raw(["blame", "--line-porcelain", "-L", `${startLine},${endLine}`, "HEAD", "--", file]);
  } catch {
    return null;
  }
  const authors = new Map();
  let earliest = null;
  let latest = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("author ")) {
      const name = line.slice(7).trim();
      authors.set(name, (authors.get(name) || 0) + 1);
    } else if (line.startsWith("author-time ")) {
      const t = parseInt(line.slice(12).trim(), 10) * 1000;
      if (!Number.isNaN(t)) {
        earliest = earliest === null ? t : Math.min(earliest, t);
        latest = latest === null ? t : Math.max(latest, t);
      }
    }
  }
  if (!authors.size) return null;
  const ranked = [...authors.entries()].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((s, [, n]) => s + n, 0);
  return {
    primaryAuthor: ranked[0][0],
    authorShare: Math.round((ranked[0][1] / total) * 1000) / 10,
    authors: ranked.slice(0, 4).map(([name, lines]) => ({ name, lines })),
    firstWritten: earliest ? new Date(earliest).toISOString().slice(0, 10) : null,
    lastTouched: latest ? new Date(latest).toISOString().slice(0, 10) : null,
  };
}

function buildCallGraph(functions) {
  const byName = new Map();
  for (const f of functions) {
    if (!f.name || /^</.test(f.name)) continue;
    const list = byName.get(f.name) || [];
    list.push(f);
    byName.set(f.name, list);
  }
  const callers = new Map();
  for (const f of functions) {
    if (!f.name || /^</.test(f.name)) continue;
    for (const callee of f.calls || []) {
      if (!byName.has(callee)) continue;
      const set = callers.get(callee) || new Set();
      set.add(f.name);
      callers.set(callee, set);
    }
  }
  const internalCalls = (f) => (f.calls || []).filter((c) => byName.has(c) && c !== f.name);
  return { byName, callers, internalCalls };
}

function shuffleDeterministic(items, seed) {
  const out = [...items];
  let s = seed >>> 0;
  for (let i = out.length - 1; i > 0; i--) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    const j = (s >>> 16) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function hash(str) {
  let h = 7;
  for (let i = 0; i < str.length; i++) h = (Math.imul(h, 31) + str.charCodeAt(i)) >>> 0;
  return h;
}

function makeMcq(stem, correct, distractors, explanation, seed) {
  const options = [...new Set([correct, ...distractors])].slice(0, 4);
  if (options.length < 3) return null;
  const shuffled = shuffleDeterministic(options, hash(seed));
  return {
    question: stem,
    options: shuffled.map((text, i) => ({ letter: "ABCD"[i], text })),
    answer: "ABCD"[shuffled.indexOf(correct)],
    explanation,
  };
}

// ---------------------------------------------------------------------------
// Feature, Endpoint, Domain & Weak-Spot Extractor
// ---------------------------------------------------------------------------
function extractDetailedFeatures(readmeText, onboarding) {
  const features = [];
  const seen = new Set();
  const addFeature = (name, detail, { topicOverride } = {}) => {
    const cleanName = trimWords(
      String(name || "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_#:\d.]+$/g, "")
        .replace(/^[\d.)\-\s*`#]+/, "")
        .replace(/[`*_]/g, ""),
      44
    );
    const cleanDetail = trimWords(
      String(detail || "")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/[`*_]/g, ""),
      135
    );
    if (!cleanName || cleanName.length < 3 || (!topicOverride && cleanName.length > 55)) return;
    if (/^(?:table of contents|install|installation|setup|getting started|license|contributing|prerequisites|tech stack|environment|usage|api endpoints?|folder structure|overview|features?)$/i.test(cleanName)) {
      return;
    }
    if (/^(?:pip install|npm |pnpm |yarn |git clone|cd |python |uvicorn |docker )/i.test(`${cleanName} ${cleanDetail}`)) {
      return;
    }
    const key = cleanDetail.toLowerCase().slice(0, 40) || cleanName.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    features.push({ name: cleanName, detail: cleanDetail, titled: !topicOverride, topic: topicOverride || trimWords(cleanName, 26) });
  };

  for (const raw of String(readmeText || "").split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln || /^```/.test(ln)) continue;
    // Pattern 1: "- **Feature Name**: description" or "1. **Feature Name** - description"
    const boldColon = ln.match(/^(?:[-*]|\d+\.)\s*\*\*([^*]{3,60})\*\*\s*(?::|\s+[—\-]\s+)\s*(.{12,})/);
    if (boldColon) {
      addFeature(boldColon[1], boldColon[2]);
      continue;
    }
    // Pattern 2: "- Feature Name: description" or "1. Feature Name - description" (never split hyphenated words!)
    const plainColon = ln.match(/^(?:[-*]|\d+\.)\s+([A-Z][^:]{3,50})(?::|\s+[—\-]\s+)\s*(.{15,})/);
    if (plainColon) {
      addFeature(plainColon[1], plainColon[2]);
      continue;
    }
    // Pattern 3: Plain capability sentence bullet (keep whole sentence cleanly instead of chopping half-phrases)
    const bullet = ln.match(/^[-*]\s+(.{18,})/);
    if (bullet) {
      const clean = trimWords(bullet[1].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*_]/g, ""), 115);
      if (clean && !/^(?:uses?|built with|scalable|easy to maintain)/i.test(clean)) {
        addFeature(clean, clean, { topicOverride: `Capability ${features.length + 1}` });
      }
    }
  }

  for (const flow of (onboarding && onboarding.keyFlows) || []) {
    const clean = trimWords(String(flow || ""), 115);
    if (clean.length >= 12) {
      const parts = clean.split(/:\s+|\s+[—\-]\s+/);
      if (parts.length > 1) {
        addFeature(parts[0], parts.slice(1).join(" ").trim());
      } else {
        addFeature(clean, clean, { topicOverride: `Workflow ${features.length + 1}` });
      }
    }
  }
  return features.slice(0, 5);
}

function extractDomainEntities(chunks) {
  const counts = new Map();
  const skip = new Set(["id", "data", "item", "items", "result", "results", "state", "props", "config", "error", "test", "http", "json", "api"]);
  const patterns = [
    /\.(?:table|from)\(\s*["']([a-zA-Z_][a-zA-Z0-9_]{2,30})["']\s*\)/g,
    /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-zA-Z_][a-zA-Z0-9_]{2,30})\b/gi,
    /\bclass\s+([A-Z][A-Za-z0-9]{3,28})\(\s*(?:BaseModel|SQLModel|Model|db\.Model)\s*\)/g,
  ];
  for (const c of chunks || []) {
    if (!c.code || isDecorativeChunk(c)) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(c.code))) {
        const entity = m[1].trim();
        const low = entity.toLowerCase();
        if (skip.has(low)) continue;
        counts.set(entity, (counts.get(entity) || 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name]) => name)
    .slice(0, 6);
}

function extractDistinctiveCapabilities(ctx) {
  const chunkText = (ctx.chunks || [])
    .filter((c) => c.kind !== "docs" && !isDecorativeChunk(c))
    .slice(0, 40)
    .map((c) => `${c.file} ${c.symbol || ""} ${String(c.code || "").slice(0, 350)}`)
    .join("\n");
  const corpus = `${(ctx.stack || []).join(" ")} ${(ctx.topExternal || []).join(" ")} ${ctx.readmeText || ""} ${chunkText}`.toLowerCase();

  const caps = [];
  // minTerms: how many DIFFERENT matching words are needed, so one loose word (e.g. "slot") cannot trigger a capability.
  const check = (id, re, label, focusHint, minTerms = 1) => {
    const g = new RegExp(re.source, "gi");
    const terms = new Set((corpus.match(g) || []).map((t) => t.toLowerCase()));
    if (terms.size >= minTerms) caps.push({ id, label, focusHint });
  };
  check("visual_workflow", /@xyflow\/react|reactflow|workflowbuilder|normalizeedges|canvas.*node/i, "visual node/workflow builder", "visual node graph & workflow execution");
  check("pdf_pipeline", /\b(?:pymupdf|fitz|pdfplumber|pypdf|pdf_service|parse_pdf|pdfupload)\b/i, "PDF parsing & document upload", "PDF text extraction & upload safety");
  check("packet_capture", /\b(?:af_packet|scapy|dpkt|pyshark|pcap|packet_capture|sniff)\b/i, "raw network packet capture", "live packet capture & decoding");
  check("realtime_ws", /\b(?:websocket|socket\.io|@app\.websocket|ws:\/\/)\b/i, "real-time WebSocket streaming", "WebSocket streaming & backpressure");
  // Only real AI libraries/APIs count: plain words like "vector" (C++ std::vector) or "embedding" are not evidence of an LLM pipeline.
  check("llm_rag", /\b(?:langchain|langgraph|litellm|openai|anthropic|ollama|chromadb|qdrant|pinecone|faiss|sentence[_-]transformers|google[._-]generativeai|whisper)\b/i, "AI / LLM / RAG processing", "AI pipeline, prompts, and long-running jobs");
  check("scheduling_booking", /\b(?:availability|appointments?|bookings?|reservations?|consultations?|calendar)\b/i, "booking & reservation flow", "availability lookup & booking consistency", 2);
  check("geospatial_3d", /\b(?:three\.?js|webgl|leaflet|mapbox|planetary|traversal|cockpit|terrain|geospatial|heightmap)\b/i, "interactive map / 3D viewport", "coordinate sync & rendering performance");
  check("credentials_auth", /\b(?:credentialsservice|jwt|oauth|supabase\.auth|rbac|session)\b/i, "authentication & credential management", "access control & secret isolation");
  return caps;
}

function findMatchingRefForText(queryText, chunks, fallbackRef) {
  const words = String(queryText || "")
    .toLowerCase()
    .replace(/[^a-z0-9_ ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  let best = null;
  let bestScore = 0;
  for (const c of chunks || []) {
    if (!c.file || c.kind === "docs" || isDecorativeChunk(c) || isGeneratedPath(c.file)) continue;
    const hay = `${c.file} ${c.symbol || ""} ${String(c.code || "").slice(0, 400)}`.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (hay.includes(w)) score += c.file.toLowerCase().includes(w) ? 3 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best ? `${best.file}:${best.startLine}-${best.endLine}` : fallbackRef;
}

function extractReadmeHighlights(readmeText) {
  const bullets = [];
  const headings = [];
  for (const raw of String(readmeText || "").split(/\r?\n/)) {
    const ln = raw.trim();
    if (!ln) continue;
    const h = ln.match(/^#{1,4}\s+(.+)/);
    if (h) {
      const clean = h[1].replace(/[`*_#]/g, "").trim();
      if (clean && !/^(?:table of contents|install|setup|license|authors?|usage|requirements?)$/i.test(clean)) {
        headings.push(clean.slice(0, 70));
      }
      continue;
    }
    const b = ln.match(/^[-*]\s+(.+)/);
    if (b) {
      const clean = b[1].replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*_]/g, "").trim();
      if (clean.length >= 16 && !/^(?:pip install|npm install|git clone|cd |python )/i.test(clean)) {
        bullets.push(clean.slice(0, 120));
      }
    }
  }
  return { headings: headings.slice(0, 5), bullets: bullets.slice(0, 5) };
}

function extractEndpoints(referenceFiles, chunks) {
  const found = [];
  const seen = new Set();
  const sources = (referenceFiles || []).length
    ? referenceFiles.map((f) => ({ path: f.path, text: f.text }))
    : (chunks || []).map((c) => ({ path: c.file, text: c.code }));

  const patterns = [
    /@(?:app|router|bp)\.(get|post|put|patch|delete|websocket)\(\s*["']([^"']+)["']/gi,
    /\b(?:app|router)\.(get|post|put|patch|delete)\(\s*["']([^"']+)["']/gi,
  ];
  for (const src of sources.slice(0, 80)) {
    if (!src.text || isGeneratedPath(src.path || "")) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src.text)) && found.length < 8) {
        const sig = `${m[1].toUpperCase()} ${m[2]}`;
        if (!seen.has(sig)) {
          seen.add(sig);
          found.push({ sig, file: src.path });
        }
      }
    }
  }
  return found;
}

function summarizeCoreFiles(chunks, architecture) {
  const nodes = ((architecture && architecture.visual && architecture.visual.nodes) || [])
    .filter((n) => n.layer !== "Tests" && !isGeneratedPath(n.id));
  const seenFiles = new Set();
  const picked = [];

  for (const n of nodes) {
    if (picked.length >= 6) break;
    if (!seenFiles.has(n.id)) {
      seenFiles.add(n.id);
      picked.push({ file: n.id, layer: n.layer, fanIn: n.fanIn, fanOut: n.fanOut });
    }
  }
  for (const c of chunks || []) {
    if (picked.length >= 6) break;
    if (!c.file || c.kind === "docs" || isGeneratedPath(c.file)) continue;
    if (/(?:^|\/)scripts?\//i.test(c.file)) continue;
    if (!seenFiles.has(c.file)) {
      seenFiles.add(c.file);
      picked.push({ file: c.file, layer: c.language || "Module", symbol: c.symbol });
    }
  }
  return picked;
}

function extractAuditSpots(ctx, robustness, architecture, dependencies, vulnerabilities) {
  const spots = [];
  const rob = robustness || {};
  const groups = rob.groups || [];
  const swallowed = groups.find((g) => g.type === "swallowed-error");
  if (swallowed && swallowed.count > 0) {
    const sampleObj = swallowed.samples && swallowed.samples[0];
    const sample = sampleObj ? `${sampleObj.file}:${sampleObj.line}` : null;
    const sampleArea = sampleObj ? humanizeChunkConcept({ file: sampleObj.file }) : "the project";
    spots.push({
      kind: "swallowed-error",
      label: "Silent error handling",
      focusArea: sample || `${swallowed.files} file(s)`,
      question: `Error checking found ${swallowed.count} places where failures can be caught silently (such as in ${sampleArea}). If an unexpected error happens there during use, what breaks for the user and how would you know?`,
      expected: "Should identify what failure could be hidden, how it affects the user experience, and how errors should be logged or surfaced cleanly.",
    });
  }

  const godCandidates = [
    ...(rob.godFiles || []),
    ...((architecture && architecture.godFiles) || []),
  ].filter((g) => g && g.codeLines >= 450 && !isGeneratedPath(g.path) && !isDecorativeChunk({ file: g.path }));
  const god = godCandidates[0];
  if (god) {
    const godArea = humanizeChunkConcept({ file: god.path });
    spots.push({
      kind: "god-file",
      label: "Module boundaries",
      focusArea: `${god.path} (${god.codeLines} lines)`,
      question: `The module handling ${godArea} has grown quite large (${god.codeLines} lines${god.functions ? ` across ${god.functions} functions` : ""}). What distinct responsibilities are bundled together inside it, and how would you organize them cleanly?`,
      expected: `Should explain the separate responsibilities inside \`${god.path}\` and how to keep features modular.`,
    });
  }

  const cycles = (architecture && architecture.graph && architecture.graph.cycles) || [];
  if (cycles.length > 0) {
    const sampleCycle = cycles[0].slice(0, 3).join(" -> ");
    spots.push({
      kind: "cycle",
      label: "Dependency cycle",
      focusArea: sampleCycle,
      question: `The dependency check found circular imports (${sampleCycle}). Why do those modules depend on each other in a loop, and how could you untangle them cleanly?`,
      expected: "Should explain the shared types/helpers causing the cycle and suggest extracting a shared module or interface.",
    });
  }

  const hardcodedUrl = groups.find((g) => g.type === "hardcoded-url" || g.type === "hardcoded-path");
  if (hardcodedUrl && hardcodedUrl.samples && hardcodedUrl.samples[0]) {
    const s = hardcodedUrl.samples[0];
    spots.push({
      kind: "hardcoded",
      label: "Portability & config",
      focusArea: `${s.file}:${s.line}`,
      question: `\`${s.file}:${s.line}\` contains a hardcoded ${hardcodedUrl.type === "hardcoded-url" ? "localhost URL" : "local path"} (\`${s.snippet}\`). How is the project configured cleanly across different laptops or deployment environments?`,
      expected: "Should explain environment variables / config files needed so it runs outside the original developer's laptop.",
    });
  }

  if (vulnerabilities && vulnerabilities.vulnerablePackages > 0) {
    const v = (vulnerabilities.list || [])[0];
    spots.push({
      kind: "vuln",
      label: "Dependency security",
      focusArea: v ? `${v.name}@${v.version}` : "Dependencies",
      question: `Dependency audit flagged ${vulnerabilities.vulnerablePackages} vulnerable package(s)${v ? ` including \`${v.name}\`` : ""}. Is that vulnerability reachable in how this project uses the package, and how would you mitigate it?`,
      expected: "Should discuss where the package is used, exposure risk, and upgrading/patching strategy.",
    });
  }

  return spots;
}

function buildProjectContext(opts) {
  const {
    repoName = "this project",
    description = "",
    languages = [],
    dependencies = {},
    testing = {},
    authorship = {},
    provenance = {},
    originality = {},
    onboarding = {},
    architecture = {},
    robustness = {},
    vulnerabilities = {},
    chunks = [],
    referenceFiles = [],
  } = opts;

  const readmeChunk = (chunks || []).find((c) => c.kind === "docs" || /^readme/i.test(c.file || ""));
  const readmeText = readmeChunk ? String(readmeChunk.code || "") : "";
  const readmeMeta = extractReadmeHighlights(readmeText);
  const detailedFeatures = extractDetailedFeatures(readmeText, onboarding);
  const domainEntities = extractDomainEntities(chunks);

  const visual = (architecture && architecture.visual) || {};
  const layers = (visual.layers || []).map((l) => l.name);
  const topModules = (visual.nodes || [])
    .filter((n) => n.layer !== "Tests" && !isGeneratedPath(n.id))
    .slice(0, 8)
    .map((n) => `${n.id} (${n.layer}, in:${n.fanIn}/out:${n.fanOut})`);

  const folders = (onboarding.folderRoles || [])
    .filter((f) => f.name && f.name !== "(root)")
    .map((f) => `${f.name}/ (${f.files} files)`);

  const stack = (onboarding.techStack && onboarding.techStack.length)
    ? onboarding.techStack
    : (languages || []).slice(0, 4).map((l) => l.language);

  const cleanOnboardingPurpose = repairGarbledUtf16String(onboarding.purpose || "");
  const shortPurpose = trimWords(
    String(cleanOnboardingPurpose || description || `${repoName} implementation`).split(/(?<=[.!?])\s+/)[0],
    145
  ).replace(/,\s*(?:and|or|with|using)$/i, "").trim();

  const endpoints = extractEndpoints(referenceFiles, chunks);
  const coreFiles = summarizeCoreFiles(chunks, architecture);

  const stackCorpus = `${stack.join(" ")} ${(architecture.graph && architecture.graph.topExternal || []).map((p) => p.name).join(" ")} ${coreFiles.map((f) => f.file).join(" ")} ${readmeText.slice(0, 600)}`.toLowerCase();
  const domains = {
    hasDataML: /\b(?:numpy|pandas|scipy|sklearn|scikit|pytorch|torch|tensorflow|keras|pil|pillow|cv2|matplotlib|onnx|dataset|model)\b/.test(stackCorpus),
    hasVisualization3D: /\b(?:three|webgl|canvas|leaflet|mapbox|recharts|d3|viewport|cockpit|terrain|3d|render|shader|geospatial|chart)\b/.test(stackCorpus),
    hasNetworkSockets: /\b(?:scapy|dpkt|pyshark|websocket|socket|udp|tcp|icmp|arp|packet|pcap|sniff|protocol)\b/.test(stackCorpus),
    hasMobileAndroid: /\b(?:android|kotlin|mainactivity|gradle|jetpack|compose|flutter|apk)\b/.test(stackCorpus),
    hasWebBackend: Boolean((architecture.graph && architecture.graph.usesWebFramework) || endpoints.length || /\b(?:fastapi|express|flask|django|uvicorn)\b/.test(stackCorpus)),
    hasDatabase: Boolean((architecture.graph && architecture.graph.usesDatabase) || /\b(?:sqlite|postgres|mysql|mongodb|prisma|sqlalchemy)\b/.test(stackCorpus)),
  };
  domains.isClientOnly = !domains.hasWebBackend && !domains.hasDatabase;

  const contributors = (authorship && authorship.contributors) || [];
  const topAuthor = contributors[0] || null;

  const ctx = {
    repoName,
    description,
    projectType: onboarding.projectType || "software project",
    purpose: cleanOnboardingPurpose || description || `${repoName} implementation`,
    shortPurpose,
    keyFlows: onboarding.keyFlows || [],
    stack,
    languages: (languages || []).slice(0, 4).map((l) => `${l.language} (${l.percent}%)`),
    entryPoints: onboarding.entryPoints || [],
    runCommands: onboarding.runCommands || [],
    folders,
    folderRoles: onboarding.folderRoles || [],
    layers,
    topModules,
    topExternal: ((architecture.graph && architecture.graph.topExternal) || []).map((p) => p.name),
    usesDatabase: domains.hasDatabase,
    usesWebFramework: domains.hasWebBackend,
    readmeText: readmeText.slice(0, 1200),
    readmeHeadings: readmeMeta.headings,
    readmeBullets: readmeMeta.bullets,
    detailedFeatures,
    domainEntities,
    endpoints,
    coreFiles,
    domains,
    testFiles: testing.testFiles || 0,
    testLines: testing.testLines || 0,
    testRatio: testing.testToSourceRatioPercent || 0,
    sourceFiles: testing.sourceFiles || 0,
    testFrameworks: dependencies.testFrameworks || testing.frameworks || [],
    isFork: Boolean(provenance && provenance.isFork),
    forkParent: provenance && provenance.parent ? provenance.parent : null,
    postFork: provenance && provenance.postFork ? provenance.postFork : null,
    templates: (originality && originality.templates) || [],
    contributors,
    topAuthor,
    singleDump: Boolean(authorship && authorship.granularity && authorship.granularity.singleDump),
    authorGap: Boolean(topAuthor && contributors.length > 1 && topAuthor.percent >= 75),
    chunks: chunks || [],
  };
  ctx.capabilities = extractDistinctiveCapabilities(ctx);
  ctx.auditSpots = extractAuditSpots(ctx, robustness, architecture, dependencies, vulnerabilities);
  return ctx;
}

// ---------------------------------------------------------------------------
// Domain-Adaptive Project Viva Questions (genuinely different per repo)
// ---------------------------------------------------------------------------
function buildCapabilityQuestion(cap, ctx) {
  const ref = (pattern, fallback) => findMatchingRefForText(pattern, ctx.chunks, fallback || "Project architecture");
  const handlers = {
    visual_workflow: () => ({
      topic: "Workflow Graph",
      focusArea: ref("workflow builder normalize edges graph node", "Workflow builder"),
      question: "In your interactive workflow builder, how are drag-and-drop nodes and edge connections validated, saved, and executed in the right order on the backend?",
      expected: "Should explain frontend graph state vs stored workflow schema, cycle/edge checks, and sequential step execution.",
    }),
    pdf_pipeline: () => ({
      topic: "PDF Processing",
      focusArea: ref("pdf service parse upload preview document", "PDF service"),
      question: "When a user uploads a PDF document, how do you extract text reliably on the server, and what happens if the file is scanned, encrypted, or corrupted?",
      expected: "Should walk through upload limits, PDF library extraction steps, and error states shown on bad files.",
    }),
    packet_capture: () => ({
      topic: "Packet Capture",
      focusArea: ref("capture live af_packet iface socket sniff", "Live capture"),
      question: "Why did you capture packets using raw sockets / `AF_PACKET` instead of reading static dump files, and how does the system handle interface permissions or traffic spikes?",
      expected: "Should explain packet framing/filtering choices, OS permissions, and avoiding capture-loop stalls.",
    }),
    realtime_ws: () => ({
      topic: "Live Streaming",
      focusArea: ref("websocket stream broadcast ws", "WebSocket transport"),
      question: "Why does this project stream live updates over WebSockets instead of standard REST polling, and how do you handle disconnects or slow clients cleanly?",
      expected: "Should explain connection lifecycle, message format, reconnect behavior, and backpressure limits.",
    }),
    llm_rag: () => ({
      topic: "AI & Ingestion",
      focusArea: ref("embedding prompt llm source notebook chat vector", "AI / RAG pipeline"),
      question: "When processing user content with LLMs or embeddings, how do you prepare inputs cleanly and avoid long blocking waits or hallucinated answers?",
      expected: "Should describe chunking/context limits, async processing, grounding rules, and fallback behavior if the model fails.",
    }),
    scheduling_booking: () => ({
      topic: "Booking Flow",
      focusArea: ref("availability booking reservation appointment schedule", "Booking flow"),
      question: "How does your booking flow stop two users from reserving the same item (seat, slot or room) at the same moment, and what is left in storage if a booking fails halfway?",
      expected: "Should explain the availability check, how the booking is saved, and how failures or concurrent requests are handled.",
    }),
    geospatial_3d: () => ({
      topic: "Viewport & Coords",
      focusArea: ref("viewport canvas terrain heightmap map projection traversal", "Interactive viewport"),
      question: "How do you keep coordinates, zoom levels, and overlays synchronized between preprocessed datasets and the interactive browser viewport?",
      expected: "Should trace data formats/scales from preprocessing scripts to runtime rendering and user controls.",
    }),
    credentials_auth: () => ({
      topic: "Auth & Secrets",
      focusArea: ref("credentials auth token key login session", "Credentials & auth"),
      question: "How does your project store and isolate user credentials, API keys, or session tokens without exposing sensitive data to unauthorized requests?",
      expected: "Should cover credential storage, route protection, and failure responses on invalid/missing auth.",
    }),
  };
  const fn = handlers[cap.id];
  return fn ? { ...fn(), source: "project-analysis" } : null;
}

function buildDeterministicProjectQuestions(ctx) {
  const qs = [];
  const seenTopics = new Set();
  const seenQuestions = new Set();
  const pushQ = (item) => {
    if (!item || !item.question) return false;
    const qKey = item.question.toLowerCase().replace(/\W+/g, " ").trim().slice(0, 70);
    if (seenQuestions.has(qKey)) return false;
    seenQuestions.add(qKey);
    seenTopics.add(String(item.topic || "").toLowerCase());
    qs.push({ source: "project-analysis", ...item });
    return true;
  };

  const folderText = ctx.folders.length ? ctx.folders.slice(0, 4).join(", ") : ctx.stack.slice(0, 4).join(", ");
  const fallbackRef = (ctx.coreFiles[0] && ctx.coreFiles[0].file) || ctx.entryPoints[0] || ctx.repoName;
  const repoLabel = ctx.repoName.includes("/") ? ctx.repoName.split("/")[1] : ctx.repoName;

  // 1. Core Domain Problem & Users (grounded in real project purpose)
  pushQ({
    topic: "Project Purpose",
    focusArea: folderText || ctx.repoName,
    question: `What concrete problem was ${repoLabel} built to solve (${ctx.shortPurpose}), and how do its main modules split UI, processing, and storage cleanly?`,
    expected: "Should explain the real target users, core problem, and each major module's responsibility cleanly.",
  });

  // 2–4. Up to 3 Real Features Extracted From This Specific Repo
  const featurePrompts = [
    (f) =>
      f.titled && f.detail && f.detail.toLowerCase() !== f.name.toLowerCase()
        ? `How does **${f.name}** work in practice (${f.detail})—what triggers it on the user side, and how are results processed and displayed?`
        : `How does your project implement "${f.detail || f.name}" in practice—what triggers it on screen, and how are results processed and displayed?`,
    (f) =>
      f.titled && f.detail && f.detail.toLowerCase() !== f.name.toLowerCase()
        ? `Walk through **${f.name}** (${f.detail}) from input to saved/displayed output—what checks prevent bad input here?`
        : `Walk through "${f.detail || f.name}" from user input to saved/displayed output—what validation or checks prevent bad state here?`,
    (f) =>
      f.titled && f.detail && f.detail.toLowerCase() !== f.name.toLowerCase()
        ? `How is **${f.name}** (${f.detail}) wired behind the scenes to backend logic or stored data, and what would fail if it went down?`
        : `How is "${f.detail || f.name}" wired behind the scenes to backend logic or stored data, and what breaks if a dependency goes down?`,
  ];
  const featList = ctx.detailedFeatures || [];
  for (let i = 0; i < Math.min(3, featList.length); i++) {
    const f = featList[i];
    const ref = findMatchingRefForText(`${f.name} ${f.detail}`, ctx.chunks, fallbackRef);
    pushQ({
      topic: f.topic || trimWords(f.name, 26),
      focusArea: ref,
      question: featurePrompts[i](f),
      expected: `Should trace how ${f.detail || f.name} works in ${repoLabel} across UI trigger, processing, and error handling.`,
    });
  }

  // 5–6. Distinctive Technical Capabilities Built Inside This Repo (PDF, Workflow Graph, Capture, LLM, 3D, etc.)
  for (const cap of ctx.capabilities || []) {
    if (qs.length >= 6) break;
    if (seenTopics.has(cap.label.toLowerCase())) continue;
    pushQ(buildCapabilityQuestion(cap, ctx));
  }

  // 7. Actual Domain Data / Tables / Pipelines (uses real tables or file formats)
  if (ctx.domainEntities && ctx.domainEntities.length >= 2) {
    const entityList = ctx.domainEntities.slice(0, 4).map((e) => `\`${e}\``).join(", ");
    const dbRef = findMatchingRefForText(ctx.domainEntities.join(" "), ctx.chunks, fallbackRef);
    pushQ({
      topic: "Data Model",
      focusArea: dbRef,
      question: `${repoLabel} persists data across entities like ${entityList}—how are these records linked together, and what happens if one update fails midway?`,
      expected: "Should explain entity relationships, validation before write, and failure recovery on partial writes.",
    });
  } else if (ctx.endpoints && ctx.endpoints.length > 0) {
    const epSample = ctx.endpoints.slice(0, 3).map((e) => `\`${e.sig}\``).join(", ");
    pushQ({
      topic: "API Endpoints",
      focusArea: ctx.endpoints[0].file || fallbackRef,
      question: `Looking at your backend routes (${epSample}), how does a frontend action trigger the right API endpoint, validate its payload, and update the screen cleanly?`,
      expected: "Should walk through request payload shape, validation rules, error status codes, and UI state updates.",
    });
  }

  // 8. Multi-Layer / Stack Architecture Trade-off (tailored to actual languages/tools)
  if (ctx.languages.length >= 2 || (ctx.domains.hasWebBackend && ctx.stack.length >= 2)) {
    const langList = ctx.languages.slice(0, 3).join(", ");
    const backendLang = ctx.languages.find((l) => /\b(?:python|go|rust|ruby|php)\b|c\+\+|java\s*\(/i.test(l) && !/javascript/i.test(l)) || "the backend/processing layer";
    const uiLang = ctx.languages.find((l) => /\b(?:typescript|javascript|html)\b/i.test(l)) || "the frontend";
    if (backendLang !== uiLang) {
      pushQ({
        topic: "Architecture Split",
        focusArea: langList || ctx.stack.slice(0, 3).join(", "),
        question: `${repoLabel} splits work between ${uiLang} and ${backendLang} (${ctx.stack.slice(0, 4).join(", ")}). Why wasn't one unified layer enough here, and what integration trade-offs did that introduce?`,
        expected: "Should justify concrete constraints (such as Python libraries vs browser interactivity) and boundary/latency trade-offs.",
      });
    }
  }

  // 9. Concrete Failure / Audit Risk From This Repo (swallowed catches, large file, etc.)
  for (const spot of ctx.auditSpots || []) {
    if (qs.length >= 8) break;
    pushQ({
      topic: spot.label,
      focusArea: spot.focusArea,
      question: spot.question,
      expected: spot.expected,
    });
  }

  // 10. Specific Testing Gap Naming Real Features of THIS Repo
  const featureNames = [
    ...(featList.slice(0, 2).map((f) => (f.titled ? f.name : f.detail))),
    ...((ctx.capabilities || []).slice(0, 2).map((c) => c.label)),
  ].filter(Boolean);
  const featureTargets = [...new Set(featureNames)].slice(0, 2).map((s) => trimWords(s, 45)).join(" and ") || "core user flows";
  const scaleTarget = ctx.domains.hasNetworkSockets
    ? "heavy live traffic"
    : ctx.domains.hasWebBackend
      ? "concurrent requests or large uploads"
      : "large inputs";
  pushQ({
    topic: "Testing & Scale",
    focusArea: ctx.testFrameworks.join(", ") || `${ctx.testFiles} test file(s)`,
    question: ctx.testFiles > 0
      ? `${repoLabel} has ${ctx.testFiles} test file(s)${ctx.testFrameworks.length ? ` (${ctx.testFrameworks.join(", ")})` : ""}. Which critical paths like ${featureTargets} lack automated error-path tests, and what slows down first under ${scaleTarget}?`
      : `No automated tests were found across ${ctx.sourceFiles} source files—how did you verify ${featureTargets} before submission, and what fails first under ${scaleTarget}?`,
    expected: "Should identify concrete untested edge cases, how to test them without manual clicking, and real bottlenecks.",
  });

  // Ownership / Architecture Evolution (fork, template, large module, or contributor imbalance)
  if (ctx.isFork) {
    const shareText = ctx.postFork && ctx.postFork.available ? `${ctx.postFork.codeSharePercent}% post-fork code share` : "forked history";
    pushQ({
      topic: "Ownership",
      focusArea: ctx.forkParent || "Upstream fork",
      question: `This repo was forked from ${ctx.forkParent || "an upstream project"} (${shareText}). Which exact features and modules did you build after forking vs inheriting upstream?`,
      expected: "Student must separate custom post-fork capabilities cleanly from inherited base code.",
    });
  } else if (ctx.singleDump || ctx.authorGap) {
    pushQ({
      topic: "Team Ownership",
      focusArea: `${ctx.contributors.length} contributor(s)`,
      question: ctx.singleDump
        ? `Almost all code for ${repoLabel} was pushed in one commit—walk through the real order you built and tested features (${featureTargets}).`
        : `${ctx.topAuthor.name} authored ${ctx.topAuthor.percent}% of committed lines—which concrete features did each team member build and debug independently?`,
      expected: "Each student should clearly defend an independent part of the system.",
    });
  } else if (ctx.templates.length) {
    pushQ({
      topic: "Custom vs Starter",
      focusArea: ctx.templates.map((t) => t.name).join(", "),
      question: `Beyond starter scaffolding (${ctx.templates.map((t) => t.name).join(", ")}), which custom features and business rules did your team write yourself?`,
      expected: "Should distinguish generated boilerplate from student-authored features clearly.",
    });
  }

  // Backfill cleanly up to 10 across DISTINCT files with varied non-repetitive stems
  for (const cap of ctx.capabilities || []) {
    if (qs.length >= 10) break;
    pushQ(buildCapabilityQuestion(cap, ctx));
  }
  for (const f of featList.slice(3)) {
    if (qs.length >= 10) break;
    const ref = findMatchingRefForText(`${f.name} ${f.detail}`, ctx.chunks, fallbackRef);
    const featPhrase = f.titled && f.detail && f.detail.toLowerCase() !== f.name.toLowerCase()
      ? `**${f.name}** (${f.detail})`
      : f.titled
        ? `**${f.name}**`
        : `"${f.detail || f.name}"`;
    pushQ({
      topic: f.topic || trimWords(f.name, 26),
      focusArea: ref,
      question: `How does ${featPhrase} handle repeated actions, invalid input, or partial failures cleanly?`,
      expected: "Should walk through edge validation, error messages, and clean state resets.",
    });
  }
  const seenBackfillFiles = new Set();
  const backfillStems = [
    (area) => `What data or user state does ${area} in ${repoLabel} read and produce, and how does another module depend on it?`,
    (area) => `If ${area} encounters bad inputs or a slow dependency, how does ${repoLabel} prevent corrupted state?`,
    (area) => `How would you extend or debug ${area} in ${repoLabel} without breaking connected screens or endpoints?`,
  ];
  let bfIdx = 0;
  for (const pass of [1, 2]) {
    for (const c of (ctx.chunks || [])) {
      if (qs.length >= 10) break;
      if (!c.file || c.kind === "docs" || isDecorativeChunk(c) || isGeneratedPath(c.file)) continue;
      if (pass === 1 && seenBackfillFiles.has(c.file)) continue;
      if (/^(?:assert_|truncate_|test_)/i.test(c.symbol || "")) continue;
      const area = humanizeChunkConcept(c);
      const areaKey = area.replace(/^the\s+/i, "").toLowerCase();
      if (seenTopics.has(areaKey)) continue;
      seenBackfillFiles.add(c.file);
      const capArea = areaKey.charAt(0).toUpperCase() + areaKey.slice(1);
      pushQ({
        topic: trimWords(capArea, 26),
        focusArea: `${c.file}:${c.startLine}-${c.endLine}`,
        question: backfillStems[bfIdx % backfillStems.length](area),
        expected: "Should describe real inputs, processing responsibility, downstream consumers, and error recovery.",
      });
      bfIdx++;
    }
    if (qs.length >= 10) break;
  }

  return qs.slice(0, 10);
}

// ---------------------------------------------------------------------------
// On-Demand Focused Viva Generator (MiniLM + Scan Facts, optional Ollama AI)
// ---------------------------------------------------------------------------
const DECORATIVE_CHUNK_RE = /(?:^|\/)(?:about|marketing|examples?|demos?|samples?|locales?|i18n|translations?|icons?|logos?|animations?|badges?)(?:\/|$)|particle[-_]|spinner|favicon|(?:^|\/)types?\.(?:ts|tsx|py|d\.ts)$|\.(?:css|scss|less|svg)$/i;

function isDecorativeChunk(chunk) {
  return DECORATIVE_CHUNK_RE.test(String((chunk && chunk.file) || ""));
}

const GENERIC_SEGMENTS = new Set([
  "src", "app", "lib", "components", "component", "pages", "page", "index", "routes", "routers",
  "views", "utils", "helpers", "services", "api", "backend", "frontend", "server", "client", "core",
]);

function splitWordsClean(raw) {
  return String(raw || "")
    .replace(/\[([^\]]+)\]/g, "")
    .replace(/\.[^.]+$/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b(?:handle|page|client|component|view|section)\b/gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function dedupeWords(words) {
  const seen = new Set();
  const out = [];
  for (const w of words) {
    if (!w || seen.has(w.toLowerCase())) continue;
    seen.add(w.toLowerCase());
    out.push(w);
  }
  return out;
}

function formatAcronyms(phrase) {
  return phrase
    .replace(/\bpdf\b/gi, "PDF")
    .replace(/\bui\b/gi, "UI")
    .replace(/\bdb\b/gi, "database")
    .replace(/\bai\b/gi, "AI")
    .replace(/\bapi\b/gi, "API")
    .replace(/\bsupabase\b/gi, "Supabase")
    .replace(/\bauth\b/gi, "authentication");
}

function humanizeChunkConcept(chunk) {
  const file = String((chunk && chunk.file) || "");
  const parts = file.split("/").filter(Boolean);
  const baseWords = [];
  for (const p of parts) {
    const clean = splitWordsClean(p);
    if (!clean || GENERIC_SEGMENTS.has(clean) || clean.length < 2) continue;
    baseWords.push(...clean.split(" "));
  }

  let pickedBase = dedupeWords(baseWords).slice(-3);
  if (!pickedBase.length || (pickedBase.length === 1 && /^(?:endpoints?|routes?|api|main|run|init|server|app)$/.test(pickedBase[0]))) {
    const joined = pickedBase.join(" ");
    if (/^(?:main|run|init|app)$/.test(joined) || /\/(?:run|main)\.py$/i.test(file)) {
      return "application startup and server setup";
    }
    return "the backend API layer";
  }

  const sym = String((chunk && chunk.symbol) || "").trim();
  const symClean = sym && !/^[(<]/.test(sym) ? splitWordsClean(sym) : "";
  const symWords = symClean ? dedupeWords(symClean.split(" ")) : [];

  // Prepend verb/action from symbol only when it adds new meaning not already in file name.
  const baseSet = new Set(pickedBase.map((w) => w.toLowerCase()));
  const extraSym = symWords.filter((w) => !baseSet.has(w.toLowerCase()));
  let phrase = pickedBase.join(" ");
  if (extraSym.length >= 2 && symWords.length <= 4) {
    phrase = dedupeWords([...symWords, ...pickedBase]).slice(0, 5).join(" ");
  }

  phrase = formatAcronyms(phrase);
  if (/^(?:doctors|calls|sources|users|patients|records|workflows|appointments)$/i.test(phrase)) {
    return `the ${phrase.toLowerCase()} flow`;
  }
  if (/^(?:the|updating|creating|parsing|normalizing|sending|handling)/i.test(phrase)) {
    return phrase;
  }
  return `the ${phrase}`;
}

function extractConceptClaims(readmeText, onboarding) {
  const concepts = [];
  const seen = new Set();
  const push = (txt) => {
    const clean = String(txt || "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_#]/g, "")
      .replace(/^[\W_]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length < 4 || clean.length > 80) return;
    if (/^(?:table of contents|installation|setup|getting started|license|contributing|prerequisites|tech stack)$/i.test(clean)) return;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      concepts.push(clean);
    }
  };
  for (const flow of (onboarding && onboarding.keyFlows) || []) push(flow);
  const hl = extractReadmeHighlights(readmeText);
  for (const b of hl.bullets) push(b.split(/[:\-—]/)[0]);
  for (const h of hl.headings) push(h);
  return concepts.slice(0, 6);
}

const FOCUS_ANGLES = {
  risks: [
    {
      topic: "Input Validation",
      question: ({ area }) =>
        `During a live demo of ${area}, what happens if a user enters empty, malformed, or unexpected values—where does the system validate or reject them?`,
      expected: "Should describe real input checks, validation boundaries, and what feedback the user gets on invalid data.",
    },
    {
      topic: ({ hasErrorHandling }) => (hasErrorHandling ? "Failure Recovery" : "Unhandled Failures"),
      question: ({ area, isAsyncIo }) =>
        `If ${isAsyncIo ? "the database, external API, or file step fails or times out" : "something breaks mid-action"} while using ${area}, what does the user see on screen and could anything fail silently?`,
      expected: "Should walk through user-facing error handling, fallback UI states, and whether errors are surfaced instead of ignored.",
    },
    {
      topic: "Concurrent Use",
      question: ({ area }) =>
        `If two users or actions trigger ${area} at the same time on shared data, how does your project avoid stale UI state or overwriting updates?`,
      expected: "Should explain how updates stay consistent across UI state, API calls, and database writes.",
    },
    {
      topic: ({ isUiComponent }) => (isUiComponent ? "Access & Safety" : "Security & Limits"),
      question: ({ area }) =>
        `What prevents unauthorized access, oversized uploads, or bad payloads from breaking ${area} in real use?`,
      expected: "Should identify auth checks, sanitization, size/rate limits, or current security gaps that still need hardening.",
    },
  ],
  testing: [
    {
      topic: "Feature Verification",
      question: ({ area }) =>
        `How did you verify that ${area} works reliably end-to-end, and how could you test it quickly without manual clicking before a demo?`,
      expected: "Should explain concrete checks or automated tests covering normal operation and dependencies.",
    },
    {
      topic: "Negative Scenarios",
      question: ({ area }) =>
        `What invalid inputs or failed server responses should make ${area} show an error or block an action rather than pretending it succeeded?`,
      expected: "Should list specific failure test cases and expected error behavior.",
    },
    {
      topic: "Integration Impact",
      question: ({ area }) =>
        `If you changed the data format or response structure used by ${area}, which other parts of the project would break unless tested together?`,
      expected: "Should trace the contract between frontend, API, and storage for this feature.",
    },
    {
      topic: "Edge Cases",
      question: ({ area }) =>
        `What real-world edge scenario in ${area} (empty data, duplicate actions, slow network, or canceled requests) is easiest to miss in manual testing?`,
      expected: "Should name concrete corner cases and how the system should behave when they happen.",
    },
  ],
  domain: [
    {
      topic: "Feature Implementation",
      question: ({ area }) =>
        `How is ${area} actually implemented behind the scenes—what inputs does it take, what processing happens, and what result is produced?`,
      expected: "Should explain the real logic, data transformation, and output clearly without guessing.",
    },
    {
      topic: "Design Choice",
      question: ({ area }) =>
        `Why did you implement ${area} with this architecture or tool choice instead of a simpler built-in approach?`,
      expected: "Should justify practical trade-offs (flexibility, speed, accuracy, or team familiarity) honestly.",
    },
    {
      topic: "Data & Scaling",
      question: ({ area }) =>
        `If data volume or concurrent traffic hitting ${area} grew 100x, which part of how it works today would slow down or break first?`,
      expected: "Should pinpoint real database, file-parsing, rendering, or API bottlenecks and how to scale them.",
    },
    {
      topic: "System Dependencies",
      question: ({ area }) =>
        `What assumptions does ${area} make about user state, external APIs, or stored data to work properly?`,
      expected: "Should explain preconditions, configuration dependencies, and what happens if one assumption fails.",
    },
  ],
  workflow: [
    {
      topic: "End-to-End Flow",
      question: ({ area }) =>
        `Walk me through how ${area} works from the user's first action on screen to the final saved or displayed result.`,
      expected: "Should trace user trigger -> frontend action -> backend/data step -> updated UI clearly.",
    },
    {
      topic: "Client-Server Handoff",
      question: ({ area }) =>
        `How do the frontend and backend (or storage layer) communicate to make ${area} work, and what state changes along the way?`,
      expected: "Should explain API/client-server communication, payloads, and persistence cleanly.",
    },
    {
      topic: "Feature Connections",
      question: ({ area }) =>
        `What triggers ${area} in the overall workflow, and which downstream screen, service, or report consumes its output?`,
      expected: "Should connect this feature clearly to upstream triggers and downstream consumers.",
    },
    {
      topic: "Alternate Paths",
      question: ({ area }) =>
        `Besides the normal happy path in ${area}, what happens if the user cancels, leaves fields blank, or gets an empty result?`,
      expected: "Should explain fallback states, conditional branches, and user guidance.",
    },
  ],
};

function makeChunkQuestion({ chunk, focus, topic, index = 0 }) {
  const code = String(chunk.code || "");
  const area = humanizeChunkConcept(chunk);

  const ctx = {
    area,
    isAsyncIo: /\b(async|await|fetch|axios|requests\.|supabase|prisma|sqlite|select|insert|update|delete|execute|open\(|read_file|write|pdf)\b/i.test(code),
    hasErrorHandling: /\b(try|catch|except|finally|throw|raise|HTTPException|status\s*\(\s*[45]\d\d)\b/i.test(code),
    isUiComponent: /\.(tsx|jsx)$/.test(chunk.file || "") || /\b(useState|useEffect|onClick|onSubmit|className=)\b/.test(code),
  };

  const bank = FOCUS_ANGLES[focus] || FOCUS_ANGLES.workflow;
  const spec = bank[index % bank.length];
  const resolvedTopic = topic || (typeof spec.topic === "function" ? spec.topic(ctx) : spec.topic);

  return {
    topic: resolvedTopic,
    focusArea: `${chunk.file}:${chunk.startLine}-${chunk.endLine}`,
    source: "MiniLM + EmbeddingGemma-2",
    question: spec.question(ctx),
    expected: spec.expected,
  };
}

function buildProjectContextFromSaved(result, chunks) {
  const onboarding = result.onboarding || {};
  const arch = result.architecture || {};
  const deps = result.dependencies || {};
  return buildProjectContext({
    repoName: (result.repo && result.repo.fullName) || (result.repo && result.repo.name) || "this project",
    description: (result.repo && result.repo.description) || "",
    languages: (result.languages && result.languages.computed) || [],
    dependencies: deps,
    testing: result.testing || {},
    authorship: result.authorship || {},
    provenance: result.provenance || {},
    originality: result.originality || {},
    onboarding,
    architecture: arch,
    robustness: result.robustness || {},
    vulnerabilities: result.vulnerabilities || deps.vulnerabilities || {},
    chunks: chunks || [],
    referenceFiles: [],
  });
}

function refreshProjectViva(result, chunks, force = false) {
  if (!result || !result.viva) return result && result.viva ? result.viva : null;
  const hasCorruptText = (result.viva.projectQuestions || []).some((q) => {
    const text = (q && q.question) || "";
    return (
      /[\u0000\uFFFD]/.test(text) ||
      /\$(?:[^$\n]{1,100}?[\\^_=<>]|[^$\n]{1,100}?\d\s*[+\-*/]\s*\d)[^$\n]*\$/.test(text) ||
      /\\(?:times|cdot|le|ge|rightarrow)\b/.test(text) ||
      /\b(?:in|of|for|with|and|or|to|using)\s*\)/.test(text)
    );
  });
  if (!force && result.viva.version === VIVA_SHEET_VERSION && !hasCorruptText) return result.viva;
  const ctx = buildProjectContextFromSaved(result, chunks);
  const projectQuestions = buildDeterministicProjectQuestions(ctx);
  return {
    ...result.viva,
    version: VIVA_SHEET_VERSION,
    available: projectQuestions.length > 0,
    mode: "repo-specific-10",
    projectQuestions,
    scenarios: projectQuestions,
    componentCount: Math.max(1, ctx.folders.length || ctx.layers.length),
    totalQuestions: projectQuestions.length,
  };
}

function selectDistinctRagChunks(ragMatched, maxCount = 5) {
  const distinct = [];
  const seen = new Set();
  for (const c of ragMatched || []) {
    if (!c.file || c.kind === "docs" || isDecorativeChunk(c) || isGeneratedPath(c.file) || seen.has(c.file)) continue;
    seen.add(c.file);
    distinct.push(c);
    if (distinct.length >= maxCount) break;
  }
  return distinct;
}

/**
 * Assemble raw, template-free repository facts for streamed Viva generation so the LLM writes repo-original questions.
 */
function buildVivaFactDigest(ctx, result, onboarding, ragDistinct) {
  const repoLabel = (result.repo && result.repo.fullName) || ctx.repoName || "student repo";
  const shortName = repoLabel.includes("/") ? repoLabel.split("/")[1] : repoLabel;
  const purpose = trimWords(ctx.purpose || repairGarbledUtf16String(onboarding.purpose || "") || shortName, 170);

  const lines = [`Project: ${shortName} — ${purpose}`];
  const stackLine = [ctx.languages.slice(0, 3).join(", "), ctx.stack.slice(0, 5).join(", ")].filter(Boolean).join(" | ");
  if (stackLine) lines.push(`Stack: ${stackLine}`);

  if (ctx.detailedFeatures && ctx.detailedFeatures.length) {
    lines.push("Features:");
    for (const f of ctx.detailedFeatures.slice(0, 5)) {
      const desc = f.detail && f.detail.toLowerCase() !== f.name.toLowerCase() ? ` (${trimWords(f.detail, 75)})` : "";
      lines.push(`- ${f.name}${desc}`);
    }
  }

  if (ctx.capabilities && ctx.capabilities.length) {
    lines.push(`Capabilities: ${ctx.capabilities.slice(0, 4).map((c) => c.label).join(", ")}`);
  }

  const dataParts = [];
  if (ctx.domainEntities && ctx.domainEntities.length) {
    dataParts.push(`Entities: ${ctx.domainEntities.slice(0, 6).join(", ")}`);
  }
  if (ctx.endpoints && ctx.endpoints.length) {
    dataParts.push(`Routes: ${ctx.endpoints.slice(0, 4).map((e) => e.sig).join(", ")}`);
  }
  if (dataParts.length) lines.push(dataParts.join(" | "));

  const testNote = `Tests: ${ctx.testFiles || 0} files (${ctx.testRatio || 0}% ratio)${ctx.testFrameworks && ctx.testFrameworks.length ? ` via ${ctx.testFrameworks.slice(0, 3).join(", ")}` : ""}`;
  const auditNote = ctx.auditSpots && ctx.auditSpots.length
    ? `Audit highlights: ${ctx.auditSpots.slice(0, 3).map((s) => `${s.label} (${s.focusArea})`).join(", ")}`
    : "";
  lines.push([testNote, auditNote].filter(Boolean).join(" | "));

  if (ragDistinct.length) {
    lines.push("Key behavior snippets:");
    for (const c of ragDistinct) {
      const concept = humanizeChunkConcept(c);
      const snippet = String(c.code || "").replace(/\s+/g, " ").trim().slice(0, 155);
      lines.push(`- ${concept}: ${snippet}`);
    }
  }

  return lines.join("\n");
}

function cleanAiQuestionText(raw) {
  let q = String(raw || "").trim().replace(/^["'`]+|["'`]+$/g, "");
  q = q
    .replace(/\b(?:according to|based on|in|from)\s+(?:the\s+|your\s+)?readme[,\s]*/gi, "")
    .replace(/\(\s*[\w./-]+\.(?:py|tsx|jsx|ts|js|mjs)(?::\d+(?:-\d+)?)?\s*\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!q || q.length < 28 || /\.\.\./.test(q)) return "";
  if (/^(?:here are|below are|sure,|certainly|note:|output\s+\d)/i.test(q)) return "";
  if ((q.match(/`/g) || []).length % 2 !== 0) return "";
  if ((q.match(/\(/g) || []).length !== (q.match(/\)/g) || []).length) return "";
  if (q.endsWith(".") && !/^(?:what|how|why|when|where|which|who|if|in\s+your|walk|suppose)\b/i.test(q)) return "";
  if (!q.endsWith("?")) q = `${q.replace(/[.!]+$/, "")}?`;
  return q.charAt(0).toUpperCase() + q.slice(1);
}

/**
 * Parse one streamed numbered viva line into a structured question item, or null if non-question prose.
 */
function parseStreamedVivaLine(rawLine, { chunks, fallbackRef, ragDistinct, selectedModel, indexHint }) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed || /^```/.test(trimmed)) return null;

  const prefixMatch = trimmed.match(/^(?:(?:question\s*)?q?\d{1,2}[).:\-]\s*|[-*]\s+)(.+)$/i);
  const startsWithTag = /^\[[^\]]{2,36}\]\s+/.test(trimmed);
  if (!prefixMatch && !startsWithTag) return null;

  const body = (prefixMatch ? prefixMatch[1] : trimmed).trim();
  const splitMatch =
    body.match(/^(.*?)\s*(?:\||—|\-\-)\s*(?:look(?:ing)?\s*for|expected|hint|answer)\s*:\s*(.+)$/i) ||
    body.match(/^(.*?)\s*\|\s*(.+)$/);

  const left = (splitMatch ? splitMatch[1] : body).trim();
  const rawExpected = splitMatch
    ? splitMatch[2].trim().replace(/^(?:look(?:ing)?\s*for|expected|hint|answer)\s*:\s*/i, "")
    : "";

  let topic = "";
  let qRaw = left;
  const tagMatch =
    left.match(/^\[([^\]]{2,38})\]\s*[:-]?\s*(.+)$/) ||
    left.match(/^\*\*([^*]{2,38})\*\*\s*[:-]?\s*(.+)$/);
  if (tagMatch) {
    topic = tagMatch[1].trim();
    qRaw = tagMatch[2].trim();
  }

  const question = cleanAiQuestionText(qRaw);
  if (!question) return null;

  const ragHint = ragDistinct.length ? ragDistinct[indexHint % ragDistinct.length] : null;
  const fallback = ragHint ? `${ragHint.file}:${ragHint.startLine}-${ragHint.endLine}` : fallbackRef;
  const focusArea = findMatchingRefForText(`${topic} ${question}`, chunks, fallback);
  const resolvedTopic = topic || (ragHint ? humanizeChunkConcept(ragHint) : "Project Flow");

  return {
    item: {
      topic: trimWords(resolvedTopic.charAt(0).toUpperCase() + resolvedTopic.slice(1), 28),
      focusArea,
      source: selectedModel,
      question,
      expected: rawExpected || "Should explain concrete behavior, data flow, edge-case guards, and trade-offs cleanly.",
    },
    hasExpected: Boolean(rawExpected),
  };
}

/**
 * Stream 10 fact-anchored project viva questions using local embeddings and Ollama without template paraphrasing.
 */
async function streamFocusedVivaAi({ result, chunks, signal, onMeta, onQuestion } = {}) {
  const { retrieveRelevantChunks } = require("./rag");
  const llmStatus = await checkOllamaStatus();
  if (!llmStatus.available) {
    const err = new Error(llmStatus.reason);
    err.status = 503;
    throw err;
  }

  const ctx = buildProjectContextFromSaved(result, chunks);
  const onboarding = result.onboarding || {};
  const fallbackRef = (ctx.coreFiles[0] && ctx.coreFiles[0].file) || ctx.entryPoints[0] || ctx.repoName;
  const ragQuery = [
    ...ctx.detailedFeatures.slice(0, 3).map((f) => f.name),
    ...ctx.capabilities.slice(0, 3).map((c) => c.label),
    ...ctx.domainEntities.slice(0, 3),
    ...ctx.endpoints.slice(0, 2).map((e) => e.sig),
  ].filter(Boolean).join(" ") || "core workflow api database";

  const { items: ragMatched, mode: ragMode } = await retrieveRelevantChunks(chunks || [], ragQuery, 10);
  const ragDistinct = selectDistinctRagChunks(ragMatched, 5);
  const sourceLabel = /EmbeddingGemma-2/i.test(ragMode || "")
    ? `MiniLM + Gemma 2 + ${llmStatus.selectedModel}`
    : `MiniLM + ${llmStatus.selectedModel}`;

  if (typeof onMeta === "function") onMeta({ focus: "ai", sourceLabel });

  const factDigest = buildVivaFactDigest(ctx, result, onboarding, ragDistinct);
  const systemPrompt = [
    "You are an oral project viva examiner interviewing the student who built this software project.",
    "Write 10 distinct, conversational questions specifically about THIS project's real features, design trade-offs, data flow, and edge cases.",
    "Format EVERY line strictly as:",
    "N. [Short Topic] Concrete question ending with '?' | Look for: Brief 1-sentence answer hint.",
    "Rules:",
    "- Ground every question in the named features, data entities, endpoints, test state, or behavior snippets below.",
    "- NEVER mention file paths, extensions (.py/.tsx/.js), line numbers, or README.",
    "- NEVER use generic starter templates like \"What concrete problem was X built to solve\", \"Why wasn't one unified layer enough\", \"What is the purpose of\", or \"Walk me through\". Vary how you open each question.",
    "- Example: BAD \"What concrete problem was it built to solve?\" -> GOOD \"1. [Slot Locking] How do you prevent two patients from confirming the same doctor availability window at the exact same moment? | Look for: Atomic check or unique constraint plus rollback handling and UI refresh.\"",
  ].join("\n");

  const questions = [];
  const seenQuestions = new Set();
  let pending = null;

  const emitItem = (item) => {
    if (!item || questions.length >= 10) return;
    const qKey = item.question.toLowerCase().replace(/\W+/g, " ").trim().slice(0, 70);
    if (seenQuestions.has(qKey)) return;
    seenQuestions.add(qKey);
    questions.push(item);
    if (typeof onQuestion === "function") onQuestion(item, questions.length - 1);
  };

  const flushPending = () => {
    if (!pending) return;
    emitItem(pending);
    pending = null;
  };

  const consumeLine = (rawLine) => {
    if (questions.length >= 10) return;
    const trimmed = String(rawLine || "").trim();
    if (!trimmed) return;

    const hintOnly = trimmed.match(/^(?:look(?:ing)?\s*for|expected|hint|answer)\s*:\s*(.+)$/i);
    if (pending && hintOnly) {
      pending.expected = hintOnly[1].trim();
      flushPending();
      return;
    }

    const parsed = parseStreamedVivaLine(trimmed, {
      chunks,
      fallbackRef,
      ragDistinct,
      selectedModel: llmStatus.selectedModel,
      indexHint: questions.length + (pending ? 1 : 0),
    });
    if (!parsed) return;

    flushPending();
    if (parsed.hasExpected) {
      emitItem(parsed.item);
    } else {
      pending = parsed.item;
    }
  };

  let lineBuf = "";
  await streamChatWithOllama(
    [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content: `${factDigest}\n\nGenerate 10 numbered project viva lines (1. through 10.), one distinct aspect per line:`,
      },
    ],
    {
      model: llmStatus.selectedModel,
      timeoutMs: 90000,
      numPredict: 680,
      numCtx: 1536,
      temperature: 0.55,
      repeatPenalty: 1.18,
      topP: 0.9,
      signal,
    },
    (delta) => {
      lineBuf += delta;
      let nl;
      while ((nl = lineBuf.indexOf("\n")) !== -1) {
        consumeLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
      }
    }
  );

  if (lineBuf.trim()) consumeLine(lineBuf);
  flushPending();

  if (questions.length < 10) {
    const fallbackSeeds = buildDeterministicProjectQuestions(ctx);
    for (const seed of fallbackSeeds) {
      if (questions.length >= 10) break;
      emitItem(seed);
    }
  }

  return { focus: "ai", sourceLabel, questions };
}

async function generateFocusedViva({ result, chunks, focus }) {
  const { retrieveRelevantChunks } = require("./rag");
  const baseViva = refreshProjectViva(result, chunks) || result.viva || {};
  const onboarding = result.onboarding || {};
  const cleanFocus = String(focus || "default").toLowerCase();

  if (cleanFocus === "default") {
    return {
      focus: "default",
      sourceLabel: baseViva.aiModel || "Repo-specific analysis",
      questions: baseViva.projectQuestions || baseViva.scenarios || [],
    };
  }

  if (cleanFocus === "ai") {
    return streamFocusedVivaAi({ result, chunks });
  }

  const docChunk = (chunks || []).find((c) => c.kind === "docs" || /^readme/i.test(c.file || ""));
  const repoConcepts = extractConceptClaims(docChunk ? docChunk.code : "", onboarding).slice(0, 3).join(" ");
  const queryByFocus = {
    workflow: `${repoConcepts} user action request workflow controller endpoint api flow`.trim(),
    domain: `${repoConcepts} core feature service data storage processing logic`.trim(),
    risks: "error handling exception catch fallback validation timeout boundary invalid input",
    testing: "unit integration test assert mock verification fixture edge case",
  };
  const qText = queryByFocus[cleanFocus] || queryByFocus.workflow;
  const { items: matched, mode } = await retrieveRelevantChunks(chunks || [], qText, 16);

  // De-duplicate by file so 4 distinct core-logic subsystems get questioned (skip decorative UI files first)
  const distinct = [];
  const seenFiles = new Set();
  for (const pass of [false, true]) {
    for (const c of matched) {
      if (c.kind === "docs") continue;
      if (Boolean(isDecorativeChunk(c)) !== pass) continue;
      if (!seenFiles.has(c.file)) {
        seenFiles.add(c.file);
        distinct.push(c);
      }
      if (distinct.length >= 4) break;
    }
    if (distinct.length >= 4) break;
  }

  const questions = distinct.map((chunk, index) => makeChunkQuestion({ chunk, focus: cleanFocus, index }));
  if (cleanFocus === "risks" && baseViva.projectQuestions) {
    const existingAudit = baseViva.projectQuestions
      .filter((q) => /silent|boundary|cycle|portability|security|reliability|edge/i.test(q.topic || ""))
      .map((q) => ({
        ...q,
        question: String(q.question || "").replace(/\s*\(such as `[^`]+`\)/g, ""),
      }));
    questions.unshift(...existingAudit.slice(0, 1));
  }

  return {
    focus: cleanFocus,
    sourceLabel: mode || "MiniLM search",
    questions: questions.slice(0, 5),
  };
}

// ---------------------------------------------------------------------------
// Project-comprehension MCQs (folders, stack, entry points, architecture)
// ---------------------------------------------------------------------------
function buildProjectMcqs(ctx, allFilePaths) {
  const mcqs = [];

  // 1. Folder responsibility MCQ
  const nonRootFolders = (ctx.folderRoles || []).filter((f) => f.name && f.name !== "(root)" && f.files >= 2);
  if (nonRootFolders.length >= 3) {
    const target = nonRootFolders[0];
    const roleHint = target.role && target.role !== "Application modules"
      ? target.role
      : `the largest code module (${target.files} source files)`;
    const q = makeMcq(
      `In ${ctx.repoName}'s folder layout, which directory houses ${roleHint}?`,
      `${target.name}/`,
      nonRootFolders.slice(1, 5).map((f) => `${f.name}/`),
      `${target.name}/ contains ${target.files} file(s) and serves as ${target.role || "a primary module"}.`,
      `folder-${ctx.repoName}-${target.name}`
    );
    if (q) mcqs.push({ ...q, topic: "Project structure", about: `${target.name}/` });
  }

  // 2. Entry point MCQ
  if (ctx.entryPoints.length >= 1) {
    const entry = ctx.entryPoints[0];
    const nonEntries = [...new Set(allFilePaths)]
      .filter((p) => p !== entry && !ctx.entryPoints.includes(p) && !isGeneratedPath(p))
      .slice(0, 12);
    if (nonEntries.length >= 2) {
      const q = makeMcq(
        `Which file serves as an application entry point for running ${ctx.repoName}?`,
        entry,
        shuffleDeterministic(nonEntries, hash(`entry-${entry}`)).slice(0, 3),
        `\`${entry}\` initializes or exposes the runnable entry point of this project.`,
        `entrypoint-${entry}`
      );
      if (q) mcqs.push({ ...q, topic: "Runtime entry", about: entry });
    }
  }

  // 3. Tech stack role MCQ
  const matchedTech = [];
  for (const pkg of [...new Set([...ctx.stack, ...ctx.topExternal])]) {
    const hit = TECH_ROLES.find((r) => r.re.test(pkg));
    if (hit && !matchedTech.some((m) => m.role === hit.role)) {
      matchedTech.push({ pkg, role: hit.role });
    }
  }
  for (const item of matchedTech.slice(0, 2)) {
    const distractorRoles = [
      "DNS domain registration and SSL issuance",
      "Static documentation spell-checking only",
      "Operating system kernel driver compilation",
      ...TECH_ROLES.map((r) => r.role).filter((r) => r !== item.role),
    ];
    const q = makeMcq(
      `What architectural role does \`${item.pkg}\` perform in ${ctx.repoName}?`,
      item.role,
      shuffleDeterministic([...new Set(distractorRoles)].filter((r) => r !== item.role), hash(`role-${item.pkg}`)).slice(0, 3),
      `\`${item.pkg}\` is part of the project stack supporting: ${item.role.toLowerCase()}.`,
      `tech-${item.pkg}`
    );
    if (q) mcqs.push({ ...q, topic: "Tech stack", about: item.pkg });
  }

  // 4. Primary language distribution MCQ
  if (ctx.languages.length >= 2) {
    const mainLang = ctx.languages[0];
    const q = makeMcq(
      `Which language makes up the largest share of code bytes in ${ctx.repoName}?`,
      mainLang,
      ctx.languages.slice(1, 4),
      `Repository composition puts ${mainLang} as the dominant language.`,
      `lang-${ctx.repoName}`
    );
    if (q) mcqs.push({ ...q, topic: "Tech stack", about: "Languages" });
  }

  // 5. Testing configuration MCQ
  const testCorrect = ctx.testFiles > 0
    ? `${ctx.testFiles} test file(s) exist${ctx.testFrameworks.length ? ` (${ctx.testFrameworks.join(", ")})` : ""}`
    : "No automated test files were detected in the repository";
  const testDistractors = ctx.testFiles > 0
    ? [
        "Zero automated test files exist in the repository",
        "Tests are only stored as screenshots inside README",
        "Tests require manual editing of binary files before running",
      ]
    : [
        "Over 20 integration test suites run automatically on push",
        "Pytest and Jest suites cover 100% of modules",
        "End-to-end Cypress browser tests are configured in tests/",
      ];
  const tq = makeMcq(
    `What is the state of automated testing in ${ctx.repoName}?`,
    testCorrect,
    testDistractors,
    ctx.testFiles > 0 ? `Static scan detected ${ctx.testFiles} test file(s).` : "No test files or test folders matched.",
    `testing-${ctx.repoName}`
  );
  if (tq) mcqs.push({ ...tq, topic: "Testing", about: "tests" });

  // 6. Central connected module MCQ
  const hubModules = (ctx.topModules || []).filter((m) => /in:[1-9]|out:[2-9]/.test(m));
  if (hubModules.length >= 1) {
    const hubPath = hubModules[0].split(" (")[0];
    const otherFiles = [...new Set(allFilePaths)]
      .filter((p) => p !== hubPath && !isGeneratedPath(p))
      .slice(0, 10);
    if (otherFiles.length >= 2) {
      const hq = makeMcq(
        `Which source file is a central connected module linking multiple parts of ${ctx.repoName}?`,
        hubPath,
        shuffleDeterministic(otherFiles, hash(`hub-${hubPath}`)).slice(0, 3),
        `\`${hubPath}\` connects multiple imports/dependents across the module dependency graph.`,
        `hub-${hubPath}`
      );
      if (hq) mcqs.push({ ...hq, topic: "Architecture", about: hubPath });
    }
  }

  return mcqs.slice(0, MAX_MCQ);
}

// ---------------------------------------------------------------------------
// Secondary optional code-authorship drill-down (collapsed in UI)
// ---------------------------------------------------------------------------
function openCodeQuestions(fn, graph) {
  const q = [];
  const where = `${fn.file}:${fn.line}`;
  const callees = graph.internalCalls(fn);
  const callers = [...(graph.callers.get(fn.name) || [])].filter((n) => n !== fn.name);

  if (callers.length) {
    q.push({
      kind: "design",
      question: `\`${fn.name}\` (${where}) is used by ${callers.slice(0, 3).map((c) => `\`${c}\``).join(", ")}. What role does it play in the module?`,
      expected: `Should explain why this logic was separated and how those callers depend on it.`,
    });
  }
  if (callees.length >= 2) {
    q.push({
      kind: "design",
      question: `\`${fn.name}\` coordinates ${callees.slice(0, 3).map((c) => `\`${c}\``).join(", ")}. What data flows through those steps?`,
      expected: `Should walk through the sequence and data passed cleanly.`,
    });
  }
  q.push({
    kind: "robustness",
    question: `If bad input or an external failure reaches \`${fn.name}\` (${where}), how does it behave?`,
    expected: `Should trace real error handling vs unhandled exceptions.`,
  });
  return q;
}

// ---------------------------------------------------------------------------
async function buildVivaSheet(git, functions, opts = {}) {
  const { hasHistory, rootDir, chunks } = opts;
  const ctx = buildProjectContext(opts);

  // Build fast domain-adaptive Project Questions (zero blocking LLM wait during clone/analyze;
  // faculty can also trigger AI or MiniLM focus slices on demand right from the Viva card).
  const projectQuestions = buildDeterministicProjectQuestions(ctx);

  const allChunkFiles = (chunks || []).map((c) => c.file).filter(Boolean);
  const cleanFunctions = (functions || []).filter((f) => f.file && !isGeneratedPath(f.file) && f.name && !/^</.test(f.name));
  const mcqs = buildProjectMcqs(ctx, [...allChunkFiles, ...cleanFunctions.map((f) => f.file)]);

  // Secondary optional git-blame code drill-down (excludes generated files)
  const graph = buildCallGraph(cleanFunctions);
  const candidates = [...cleanFunctions]
    .filter((f) => f.complexity >= 4 || f.length >= 30 || graph.internalCalls(f).length >= 2)
    .sort((a, b) => {
      const score = (f) => f.complexity * 2 + f.length / 10 + graph.internalCalls(f).length * 3 + (graph.callers.get(f.name) || new Set()).size * 2;
      return score(b) - score(a);
    })
    .slice(0, MAX_FUNCTIONS);

  const items = [];
  for (const fn of candidates) {
    const blame = hasHistory && !fn.virtual
      ? await blameRange(git, fn.file, fn.line, fn.endLine || fn.line + Math.max(0, fn.length - 1))
      : null;
    const snippet = fn.virtual ? null : readSnippet(rootDir, fn.file, fn.line, fn.endLine);
    items.push({
      function: fn.name,
      file: fn.file,
      line: fn.line,
      length: fn.length,
      complexity: fn.complexity,
      nesting: fn.nesting,
      params: fn.params,
      callsInternal: graph.internalCalls(fn).slice(0, 8),
      calledBy: [...(graph.callers.get(fn.name) || [])].filter((n) => n !== fn.name).slice(0, 8),
      documented: Boolean(fn.summary),
      blame,
      snippet,
      questions: openCodeQuestions(fn, graph),
    });
  }

  const authorCounts = new Map();
  for (const item of items) {
    if (item.blame) authorCounts.set(item.blame.primaryAuthor, (authorCounts.get(item.blame.primaryAuthor) || 0) + 1);
  }

  return {
    version: VIVA_SHEET_VERSION,
    available: projectQuestions.length > 0,
    mode: "repo-specific-10",
    projectQuestions,
    scenarios: projectQuestions,
    aiModel: null,
    items,
    mcqs,
    componentCount: Math.max(1, ctx.folders.length || ctx.layers.length),
    totalQuestions: projectQuestions.length,
    totalMcqs: mcqs.length,
    defendants: [...authorCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, functions]) => ({ name, functions })),
  };
}

module.exports = { buildVivaSheet, generateFocusedViva, refreshProjectViva, streamFocusedVivaAi, buildProjectContextFromSaved };
