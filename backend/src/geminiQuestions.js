// Code-grounded viva question generation with Gemini.
//
// Builds one prompt from the analyzed repository: verified static-analysis
// facts (counts of files, functions, endpoints, packages...), the source tree,
// the README and the code itself (chunks stored at analysis time). The same
// prompt can be sent to Gemini with the user's key, or copied into Google AI
// Studio by hand and the JSON reply pasted back (importQuestions).

const crypto = require("crypto");
const { isGeneratedPath, repairGarbledUtf16String } = require("./paths");
const { extractCodeFactsFromChunks } = require("./codeFacts");
const { buildProjectContextFromSaved } = require("./viva");
const { detectArchitectureStyle, architectureText } = require("./architectureStyle");

const PROMPT_VERSION = 5; // bump: cached sets from older prompts are not reused

// Question areas. Each one is answerable by a student who built the project WITHOUT opening the code:
// what is where, what it is for, which parts work together — never how a function works inside.
const AREAS = {
  structure: {
    label: "Repository structure",
    asks: "where a part of the project lives: which folder holds the frontend / backend / database files, or which file starts the application",
    pattern: "Which folder holds <part>? / Which file starts the application?",
  },
  key_file: {
    label: "Key file",
    asks: "what one important file of the project is for (its role, not how it works inside)",
    pattern: "What is the role of <file> in your project?",
  },
  database: {
    label: "Database",
    asks: "which table stores which data",
    pattern: "Which table stores <data>?",
    noDb: "where the project saves a kind of data (file, in-memory structure, class)",
    noDbPattern: "Where does the project save <data>?",
  },
  requirements: {
    label: "Feature → code",
    asks: "which page, route, function and table/storage are involved when a user uses one feature of the project (names the parts, no step-by-step logic)",
    pattern: "Which page, route, function and table are involved when a user <does feature>?",
  },
  key_function: {
    label: "Key function",
    asks: "which function does a given task",
    pattern: "Which function <does task>?",
  },
  data_model: {
    label: "Data & tables",
    asks: "what main data the project keeps and how two of its tables are connected",
    pattern: "What are the main tables, and how are <table A> and <table B> connected?",
    noDb: "how and where the project stores its data and which files read and write it",
    noDbPattern: "How and where does your project store its data, and which files read and write it?",
  },
  // Requirements, design and architecture mapped to the code.
  requirement_location: {
    label: "Requirement → file",
    asks: "which file mainly implements one stated requirement or feature (quote the requirement from the README, or describe a feature the routes/pages show); the 4 options are real files of this repository",
    pattern: "The requirement \"<requirement>\" is implemented mainly in which file?",
  },
  design_to_code: {
    label: "Design → code",
    asks: "how one design element (an entity of the data design, a main class, a use case or a screen) appears in the code: which table, model, class or page implements it and what it is linked to",
    pattern: "Your design has <entity / class / screen>. Which <table / model / class / page> implements it, and what is it linked to?",
    noDb: "how one design element (a main class, a module or a screen) appears in the code: which class, file or page implements it and which other part uses it",
    noDbPattern: "Your design has <class / module / screen>. Which class or file implements it, and which part uses it?",
  },
  architecture_style: {
    label: "Architecture style",
    asks: "which architecture style the project follows; the 4 options are exactly the four style choices given under ARCHITECTURE, and the correct one is the detected style",
    pattern: "Looking at <folders / services>, which architecture does your project follow?",
  },
  architecture_to_code: {
    label: "Architecture → code",
    asks: "how the project's parts (frontend, backend, services or modules) are split into folders, what each part's entry file is, and how the parts communicate (REST, queue, database, function calls)",
    pattern: "How is your project split into <parts>, and how do they communicate?",
  },
  // Optional, deeper areas.
  logic: { label: "Core logic", asks: "what a specific algorithm or function does, in plain words", pattern: "What does <function> do and why is it needed?" },
  security: { label: "Security", asks: "how login, access or secrets are handled, by naming the files involved", pattern: "Which file checks <access rule>?" },
  testing: { label: "Testing", asks: "which parts are tested and where the tests are", pattern: "Where are the tests for <part>?" },
};
// Backwards-compatible name used by the server's status route.
const CATEGORIES = Object.fromEntries(Object.entries(AREAS).map(([id, a]) => [id, `${a.label}: ${a.asks}`]));

// Default set: 10 questions, MCQ and descriptive alternating, one per area.
const DEFAULT_PLAN = [
  { type: "mcq", area: "structure" },
  { type: "descriptive", area: "key_file" },
  { type: "mcq", area: "database" },
  { type: "descriptive", area: "requirements" },
  { type: "mcq", area: "key_function" },
  { type: "descriptive", area: "data_model" },
  { type: "mcq", area: "requirement_location" },
  { type: "descriptive", area: "design_to_code" },
  { type: "mcq", area: "architecture_style" },
  { type: "descriptive", area: "architecture_to_code" },
];

// "overview" sends no code at all (names and facts only) so questions stay at project level.
const DEPTH_BUDGET = { overview: 0, focused: 12000, standard: 30000 };

const DIFFICULTY_TEXT = {
  mixed: "Mix difficulties: some easy, most medium, at most one hard.",
  easy: "All questions easy: the student answers them immediately.",
  medium: "All questions medium.",
  hard: "Harder questions, but still about files, functions, tables and features — never about lines of code.",
};

function normalizePlan(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const plan = list
    .map((s) => ({ type: s && s.type === "mcq" ? "mcq" : "descriptive", area: s && (s.area || s.category) }))
    .filter((s) => AREAS[s.area])
    .slice(0, 15);
  return plan.length ? plan : DEFAULT_PLAN.map((s) => ({ ...s }));
}

function normalizeOptions(raw = {}) {
  const difficulty = ["mixed", "easy", "medium", "hard"].includes(raw.difficulty) ? raw.difficulty : "mixed";
  const depth = raw.depth in DEPTH_BUDGET ? raw.depth : "overview";
  const plan = normalizePlan(raw.plan);
  return {
    count: plan.length,
    difficulty,
    depth,
    plan,
    categories: [...new Set(plan.map((s) => s.area))],
  };
}

function optionsKey(opts) {
  const h = crypto.createHash("sha1").update(JSON.stringify(opts)).digest("hex").slice(0, 12);
  return `gemini:v${PROMPT_VERSION}:${h}`;
}

/** The question plan: one slot (type + area) per question, in order. */
function buildPlan(opts) {
  return opts.plan.map((s) => ({ type: s.type, category: s.area }));
}

function areaText(area, hasDb) {
  const a = AREAS[area];
  const asks = !hasDb && a.noDb ? a.noDb : a.asks;
  const pattern = !hasDb && a.noDbPattern ? a.noDbPattern : a.pattern;
  return { label: !hasDb && a.noDb ? `${a.label} (no database: data storage)` : a.label, asks, pattern };
}

function planText(slots, hasDb) {
  return slots
    .map((s, i) => {
      const t = areaText(s.category, hasDb);
      return `${i + 1}. ${s.type === "mcq" ? "MCQ" : "Descriptive"} — category "${s.category}" (${t.label}): asks ${t.asks}. Pattern: "${t.pattern}"`;
    })
    .join("\n");
}

/** Architecture style: stored at analysis time; older reports are detected from the indexed files. */
function architectureFor(result, chunks) {
  if (result.architecture && result.architecture.style && result.architecture.style.style) return result.architecture.style;
  const manifests = ((result.dependencies && result.dependencies.manifests) || []).map((m) => m.path || m.file).filter(Boolean);
  const files = [...new Set(chunks.map((c) => c.file).concat(manifests))];
  return detectArchitectureStyle({ files, chunks, entryPoints: (result.onboarding && result.onboarding.entryPoints) || [] });
}

/** Database facts; older reports lack them in codeFacts, so fall back to the stored chunks. */
function databaseFacts(result, chunks) {
  const cf = result.codeFacts;
  if (cf && Array.isArray(cf.tables)) return cf;
  return extractCodeFactsFromChunks(chunks);
}

// ---------------------------------------------------------------------------
// Verified facts (all counts come from the static analysis, not from the LLM)
// ---------------------------------------------------------------------------
function buildVerifiedFacts(result, chunks, ctx) {
  const lines = [];
  const s = result.summary || {};
  const testing = result.testing || {};
  const arch = (result.architecture && result.architecture.graph) || {};
  const deps = result.dependencies || {};
  const fns = result.functions || {};
  const authorship = result.authorship || {};
  const onboarding = result.onboarding || {};

  const langs = (result.languageBreakdown || []).filter((l) => !l.type || l.type === "programming");
  if (langs.length) {
    lines.push(`Languages (${langs.length}): ${langs.map((l) => `${l.language} (${l.files} files, ${l.codeLines} code lines, ${l.functionCount || 0} functions)`).join("; ")}`);
  }
  lines.push(`Source files analyzed: ${testing.sourceFiles ?? s.analyzedFiles ?? "n/a"}; source code lines: ${s.sourceCodeLines ?? s.totalCodeLines ?? "n/a"}; functions/methods detected: ${fns.analyzed ?? s.totalFunctions ?? "n/a"}`);
  if (fns.mostComplex && fns.mostComplex.length) {
    lines.push(`Most complex functions: ${fns.mostComplex.slice(0, 5).map((f) => `${f.name} in ${f.file} (cyclomatic ${f.complexity}, ${f.length} lines)`).join("; ")}`);
  }
  if (fns.longest && fns.longest.length) {
    lines.push(`Longest function: ${fns.longest[0].name} in ${fns.longest[0].file} (${fns.longest[0].length} lines)`);
  }

  // Exact counts from the full files when the report has them; reports analyzed earlier fall back to
  // the stored (clipped) chunks, so those numbers are a lower bound and the prompt says so.
  const cf = result.codeFacts && Array.isArray(result.codeFacts.endpoints) ? result.codeFacts : extractCodeFactsFromChunks(chunks);
  const qual = cf.exact ? "" : "at least ";
  if (cf.classCount) {
    const kinds = Object.entries(cf.classKinds || {}).map(([k, n]) => `${n} ${k}`).join(", ");
    const names = [...new Set(cf.classes.map((c) => c.name))];
    lines.push(`Types defined: ${qual}${cf.classCount} (${kinds}): ${names.slice(0, 30).join(", ")}${names.length > 30 ? ", ..." : ""}`);
  }
  if (cf.endpointCount) {
    const list = cf.endpoints.slice(0, 40).map((e) => `${e.method} ${e.route} [${e.file}${e.line ? `:${e.line}` : ""}]`).join("; ");
    lines.push(`HTTP endpoints/routes: ${qual}${cf.endpointCount} — ${list}`);
  } else {
    lines.push(`HTTP endpoints/routes detected: ${cf.exact ? "none" : "none in the indexed code"}`);
  }
  const db = databaseFacts(result, chunks);
  const dbQual = db.exact ? "" : "at least ";
  if (db.tableCount) {
    const list = db.tables.slice(0, 40).map((t) => `${t.name} (${t.via}, ${t.file}${t.line ? `:${t.line}` : ""})`).join("; ");
    lines.push(`Database tables / models / collections: ${dbQual}${db.tableCount} — ${list}`);
  }
  if (db.queryCount) {
    const byTable = new Map();
    for (const q of db.queries) {
      if (!byTable.has(q.table)) byTable.set(q.table, { verbs: {}, files: new Set() });
      const e = byTable.get(q.table);
      e.verbs[q.verb] = (e.verbs[q.verb] || 0) + 1;
      e.files.add(q.file);
    }
    const list = [...byTable.entries()]
      .slice(0, 30)
      .map(([t, e]) => `${t}: ${Object.entries(e.verbs).map(([v, n]) => `${v}×${n}`).join(" ")} in ${[...e.files].slice(0, 3).join(", ")}`)
      .join("; ");
    lines.push(`Database queries found in code: ${dbQual}${db.queryCount} — ${list}`);
  }
  if (!db.tableCount && !db.queryCount) lines.push("Database: none detected (no tables, models or SQL queries found).");
  if (!cf.exact) lines.push('Note: counts marked "at least" come from partial code excerpts; do not ask for their exact value.');

  if (arch.externalPackages !== undefined) {
    const top = (arch.topExternal || []).map((p) => `${p.name} (imported in ${p.count} files)`).join(", ");
    lines.push(`External packages imported in code: ${arch.externalPackages}${top ? ` — most used: ${top}` : ""}`);
  }
  if (arch.modules !== undefined) lines.push(`Internal modules in import graph: ${arch.modules}; internal import edges: ${arch.internalEdges ?? "n/a"}; circular imports: ${arch.circularCount ?? 0}`);
  if (deps.totalDirect) {
    lines.push(`Declared dependencies: ${deps.totalDirect} direct (${deps.prodCount || 0} runtime, ${deps.devCount || 0} dev) in ${(deps.manifests || []).map((m) => m.file || m.path || m).join(", ") || "manifests"}`);
  }
  if (onboarding.techStack && onboarding.techStack.length) lines.push(`Tech stack: ${onboarding.techStack.join(", ")}`);
  if (ctx.entryPoints && ctx.entryPoints.length) lines.push(`Entry points: ${ctx.entryPoints.slice(0, 5).join(", ")}`);
  lines.push(`Test files: ${testing.testFiles || 0}${testing.frameworks && testing.frameworks.length ? ` using ${testing.frameworks.join(", ")}` : ""}; CI configured: ${testing.hasCI ? "yes" : "no"}`);
  if (authorship.available) {
    lines.push(`Git history: ${authorship.totalCommits ?? authorship.commitsAnalyzed} commits by ${authorship.contributorCount} contributor(s)`);
  }
  return {
    text: lines.map((l) => `- ${l}`).join("\n"),
    endpointCount: cf.endpointCount,
    classCount: cf.classCount,
    tableCount: db.tableCount || 0,
    queryCount: db.queryCount || 0,
    hasDb: Boolean(db.tableCount || db.queryCount),
    factsExact: Boolean(cf.exact),
  };
}

// ---------------------------------------------------------------------------
// Code selection: spread the budget across files instead of exhausting one
// ---------------------------------------------------------------------------
function selectCodeChunks(chunks, budgetChars) {
  const usable = chunks.filter((c) => c.code && c.kind !== "docs" && !isGeneratedPath(c.file || "") && !/(^|\/)(dist|build|vendor|node_modules)\//i.test(c.file || ""));
  const byFile = new Map();
  for (const c of usable) {
    if (!byFile.has(c.file)) byFile.set(c.file, []);
    byFile.get(c.file).push(c);
  }
  // Files with more named functions first; tests last.
  const files = [...byFile.keys()].sort((a, b) => {
    const ta = /test|spec/i.test(a) ? 1 : 0;
    const tb = /test|spec/i.test(b) ? 1 : 0;
    if (ta !== tb) return ta - tb;
    const fa = byFile.get(a).filter((c) => c.symbol).length;
    const fb = byFile.get(b).filter((c) => c.symbol).length;
    return fb - fa;
  });
  for (const f of files) byFile.get(f).sort((x, y) => (x.startLine || 0) - (y.startLine || 0));

  const picked = [];
  let used = 0;
  for (let round = 0; used < budgetChars; round++) {
    let added = false;
    for (const f of files) {
      const c = byFile.get(f)[round];
      if (!c) continue;
      const cost = c.code.length + 80;
      if (used + cost > budgetChars) continue;
      picked.push(c);
      used += cost;
      added = true;
    }
    if (!added) break;
  }
  picked.sort((a, b) => (a.file === b.file ? (a.startLine || 0) - (b.startLine || 0) : a.file.localeCompare(b.file)));
  return { picked, usedChars: used, filesTotal: files.length, filesIncluded: new Set(picked.map((c) => c.file)).size };
}

// ---------------------------------------------------------------------------
// Repository vocabulary: the names a repo-specific question has to use
// ---------------------------------------------------------------------------
// Names too common to prove a question is about this repository.
const GENERIC_NAMES = new Set(
  ("main init index test tests data util utils helper helpers config settings setup handler handlers value values result results item items list " +
    "error errors start stop server client file files user users self this name type types string number object array model models view views " +
    "page pages component components service services route routes router controller app application module modules script scripts run build " +
    "temp tmp node nodes count total input output response request req res next props state context default export import return true false null " +
    "none void const function class struct interface enum public private static async await print printf scanf cout cin endl std vector map size " +
    "push_back length append update create delete remove insert select from where readme license").split(/\s+/)
);

function isDistinctiveIdentifier(tok) {
  if (tok.length < 4 || GENERIC_NAMES.has(tok.toLowerCase())) return false;
  return /[a-z][A-Z]/.test(tok) || /[A-Za-z]_[A-Za-z]/.test(tok) || /^[A-Z][a-z]+[A-Z]/.test(tok) || /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(tok);
}

/** Names that exist in this repository: functions, types, routes, files, and distinctive identifiers in its code. */
function buildRepoVocabulary(result, chunks) {
  const defined = new Map(); // lowercased -> name as written (functions, types, routes, files)
  const used = new Map(); // distinctive identifiers that appear anywhere in the code
  const addDefined = (name) => {
    const n = String(name || "").trim();
    if (n.length < 3 || /^[(<]/.test(n) || GENERIC_NAMES.has(n.toLowerCase())) return;
    defined.set(n.toLowerCase(), n);
  };
  for (const c of chunks) {
    if (c.kind === "docs") continue;
    if (c.symbol) addDefined(String(c.symbol).replace(/\s*\(.*$/, ""));
    const base = String(c.file || "").split("/").pop();
    if (base) {
      addDefined(base);
      addDefined(base.replace(/\.[^.]+$/, ""));
    }
    if (used.size < 8000) {
      for (const tok of String(c.code || "").match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || []) {
        if (isDistinctiveIdentifier(tok)) used.set(tok.toLowerCase(), tok);
      }
    }
  }
  const cf = result.codeFacts && Array.isArray(result.codeFacts.endpoints) ? result.codeFacts : extractCodeFactsFromChunks(chunks);
  for (const k of cf.classes || []) addDefined(k.name);
  for (const e of cf.endpoints || []) if (e.route && e.route.length >= 4) defined.set(e.route.toLowerCase(), e.route);
  for (const f of (result.functions && result.functions.mostComplex) || []) addDefined(f.name);
  const db = databaseFacts(result, chunks);
  for (const t of db.tables || []) addDefined(t.name);
  for (const q of db.queries || []) addDefined(q.table);
  // Full paths and folders (structure questions name them, e.g. "backend/src/db.js", "backend/migrations").
  for (const file of new Set(chunks.map((c) => c.file).concat((db.tables || []).map((t) => t.file)))) {
    if (!file) continue;
    defined.set(file.toLowerCase(), file);
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (i > 1 || !GENERIC_NAMES.has(dir.toLowerCase())) defined.set(dir.toLowerCase(), dir);
    }
  }
  return { defined, used };
}

/** Repository names mentioned in a question (and its options); empty means the question could be about any project. */
function findRepoReferences(text, vocab) {
  const refs = new Map();
  const s = String(text || "");
  for (const tok of s.match(/[A-Za-z_][A-Za-z0-9_.]*[A-Za-z0-9_]|[A-Za-z_]/g) || []) {
    for (const cand of [tok, tok.replace(/\.[^.]+$/, "")]) {
      const l = cand.toLowerCase();
      if (vocab.defined.has(l)) refs.set(l, vocab.defined.get(l));
      else if (vocab.used.has(l)) refs.set(l, vocab.used.get(l));
    }
  }
  for (const route of s.match(/\/[A-Za-z0-9_{}:<>\-/.]+/g) || []) {
    const l = route.toLowerCase().replace(/[.,;:)]+$/, "");
    if (vocab.defined.has(l)) refs.set(l, vocab.defined.get(l));
  }
  // Paths such as backend/src/db.js or frontend/src/components/
  for (const p of s.match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\/?/g) || []) {
    const l = p.toLowerCase().replace(/[.,;:)]+$/, "").replace(/\/$/, "");
    if (vocab.defined.has(l)) refs.set(l, vocab.defined.get(l));
  }
  return [...refs.values()];
}

// Openings that fit any project; a question built only on one of these is rejected.
const GENERIC_STEMS = [
  /^what (?:concrete )?problem (?:was|does|did) .{0,60}(?:solve|built)/i,
  /\bwhy wasn'?t one unified layer\b/i,
  /^how did you test (?:your|the) (?:code|project|application)\b/i,
  /^why did you choose (?:this|the) (?:programming )?language\b/i,
  /^how would you scale (?:this|the|your) (?:project|application|system)\b/i,
];

// Line-level questions (the viva is about structure, files, functions and tables).
const TOO_DETAILED = [
  /\bline\s*\d+/i, // "on line 54"
  /[;{}]|==|!=|&&|\|\||\+\+|<=|>=/, // code pasted into the question
  /\bwhat (?:is|would be) the (?:value|output) of\b/i,
  /\btime complexity\b|\bbig[- ]?o\b|\bspace complexity\b/i,
  /\bwhat happens (?:if|when) .{0,60}\b(?:fails?|is (?:null|empty|missing|invalid))\b/i,
  /\b(?:loop|condition|if[- ]statement|else branch)\b.{0,40}\b(?:bound|check|evaluates?)\b/i,
];

const normalizeWs = (s) => String(s || "").replace(/\s+/g, " ").trim();

/** Find the quoted line in the stored code; returns where it really is, or null. */
function locateEvidence(evidence, preferredFile, chunks) {
  const ev = normalizeWs(evidence).replace(/^["'`]+|["'`]+$/g, "");
  if (ev.length < 8) return null;
  const evTight = ev.replace(/\s+/g, "");
  const ordered = preferredFile ? [...chunks.filter((c) => c.file === preferredFile), ...chunks.filter((c) => c.file !== preferredFile)] : chunks;
  for (const c of ordered) {
    if (!c.code || c.kind === "docs") continue;
    const flat = normalizeWs(c.code);
    if (!flat.includes(ev) && !flat.replace(/\s+/g, "").includes(evTight)) continue;
    const firstLine = normalizeWs(ev.split(/(?<=[;{}])\s/)[0]).slice(0, 40);
    const lines = String(c.code).split(/\r?\n/);
    const idx = lines.findIndex((l) => normalizeWs(l).includes(firstLine));
    return { file: c.file, line: idx >= 0 ? (c.startLine || 1) + idx : c.startLine || null, text: ev.slice(0, 220) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------
const SYSTEM_PROMPT = [
  "You are a university examiner conducting an oral viva (project defence) for a student software project.",
  "You get the project's README, folder structure, key files with their functions, routes and tables, and verified static-analysis facts.",
  "Your questions check whether the student knows THEIR project at the level of an overview: what is where, what each part is for, and which parts work together.",
  "",
  "Level: every question must be answerable by a student who built the project WITHOUT opening the code.",
  "- ALLOWED: names of folders, files, functions, routes and tables; what each one is for; which parts talk to each other; features from the README.",
  "- NOT ALLOWED: how a function works inside (algorithms, loops, conditions, complexity), error and edge cases, variable values, single lines, line numbers, code snippets, library internals.",
  "",
  "Hard rules:",
  "1. REPO-SPECIFIC: every question names at least one real folder, file, function, route or table of THIS repository, spelled exactly as given.",
  "2. EVIDENCE: every question has an \"evidence\" field naming what the answer is based on: one file path, function name, table name or route exactly as given.",
  "3. NO GENERIC QUESTIONS: never \"What problem does this project solve?\", \"How did you test your code?\", \"Why this language?\", \"How would you scale it?\".",
  "4. Follow the PLAN exactly: one question per plan line, in that order, with that type, category id and pattern.",
  "5. Never invent a file, function or table; use only names listed in the input.",
  "6. MCQ: exactly 4 short options (names, not sentences) and one correct answer. The 3 wrong options are OTHER real names from this repository of the same kind (other files, other functions, other tables).",
  "7. Descriptive: the model answer is 2-3 sentences that name the parts (files, functions, routes, tables). No step-by-step walkthrough.",
  "8. \"file\" is the main file the question is about, exactly as listed (empty if it is about a folder or the whole project).",
  "9. Requirement questions quote a requirement or feature from the README in the student's words (or describe one shown by the routes and pages), then ask WHERE or HOW it is implemented, by file, function and table.",
  "10. Design questions treat the tables/models as the data design (ER entities) and the main classes as the class design; ask which one implements a design element and what it is linked to.",
  "11. Architecture-style MCQ: the 4 options are exactly the four style choices listed under ARCHITECTURE, and the correct answer is the detected style. Name the folders or services in the question; the answer explains the evidence.",
  "12. Architecture questions name the real parts (folders/services and their entry files) and how they communicate, as given under ARCHITECTURE.",
].join("\n");

function outputFormatText(opts) {
  return [
    "Reply with JSON only, no markdown fences, in exactly this shape:",
    '{"questions":[{"type":"mcq"|"descriptive","category":"<category id from the plan>","difficulty":"easy"|"medium"|"hard","question":"...","options":["A","B","C","D"],"correctIndex":0,"answer":"model answer (descriptive) or why the correct option is right (mcq)","evidence":"file path, function, table or route the answer is based on","file":"path/as/given or empty"}]}',
    `Category ids: ${opts.categories.join(", ")}. For descriptive questions use "options":[] and "correctIndex":-1.`,
  ].join("\n");
}

/** Folder tree with file counts: the repository structure at a glance. */
function folderTreeText(files) {
  const dirs = new Map();
  for (const f of files) {
    const parts = f.split("/");
    const dir = parts.length > 1 ? parts.slice(0, -1).join("/") : "(root)";
    if (!dirs.has(dir)) dirs.set(dir, []);
    dirs.get(dir).push(parts[parts.length - 1]);
  }
  return [...dirs.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(0, 60)
    .map(([d, fs]) => `${d}/ (${fs.length} file${fs.length === 1 ? "" : "s"}): ${fs.slice(0, 12).join(", ")}${fs.length > 12 ? ", ..." : ""}`)
    .join("\n");
}

/** Per file: the functions/classes it defines, its routes and the tables it queries. */
function keyFilesText(result, chunks) {
  const cf = result.codeFacts && Array.isArray(result.codeFacts.endpoints) ? result.codeFacts : extractCodeFactsFromChunks(chunks);
  const db = databaseFacts(result, chunks);
  const files = new Map();
  const get = (f) => {
    if (!files.has(f)) files.set(f, { fns: new Set(), classes: new Set(), routes: [], tables: new Set(), defines: new Set() });
    return files.get(f);
  };
  for (const c of chunks) {
    if (c.kind === "docs" || !c.symbol || /^[(<]/.test(c.symbol)) continue;
    get(c.file).fns.add(String(c.symbol).replace(/\s*\(.*$/, ""));
  }
  for (const k of cf.classes || []) get(k.file).classes.add(k.name);
  for (const e of cf.endpoints || []) get(e.file).routes.push(`${e.method} ${e.route}`);
  for (const q of db.queries || []) get(q.file).tables.add(q.table);
  for (const t of db.tables || []) get(t.file).defines.add(t.name);
  const complex = new Set(((result.functions && result.functions.mostComplex) || []).map((f) => f.file));
  const score = (f, e) => e.fns.size + e.routes.length * 2 + e.tables.size * 2 + e.defines.size * 2 + (complex.has(f) ? 5 : 0) - (/test|spec/i.test(f) ? 50 : 0);
  return [...files.entries()]
    .sort((a, b) => score(b[0], b[1]) - score(a[0], a[1]))
    .slice(0, 45)
    .map(([f, e]) => {
      const bits = [];
      if (e.classes.size) bits.push(`classes: ${[...e.classes].slice(0, 8).join(", ")}`);
      if (e.fns.size) bits.push(`functions: ${[...e.fns].slice(0, 14).join(", ")}${e.fns.size > 14 ? ", ..." : ""}`);
      if (e.routes.length) bits.push(`routes: ${e.routes.slice(0, 8).join(", ")}${e.routes.length > 8 ? ` (+${e.routes.length - 8})` : ""}`);
      if (e.defines.size) bits.push(`defines tables: ${[...e.defines].slice(0, 10).join(", ")}`);
      if (e.tables.size) bits.push(`queries tables: ${[...e.tables].slice(0, 10).join(", ")}`);
      return `- ${f}${bits.length ? ` — ${bits.join("; ")}` : ""}`;
    })
    .join("\n");
}

function taskText(opts, slots, hasDb, n = slots.length) {
  return [
    `Write exactly ${n} viva questions, one per line of this plan, in this order:`,
    planText(slots, hasDb),
    DIFFICULTY_TEXT[opts.difficulty],
    "Use different files, functions and tables across the questions. Feature questions take a feature from the README or the routes.",
  ].join("\n");
}

function buildQuestionPrompt(result, chunks, rawOptions) {
  const opts = normalizeOptions(rawOptions);
  const ctx = buildProjectContextFromSaved(result, chunks);
  const facts = buildVerifiedFacts(result, chunks, ctx);
  const sel = selectCodeChunks(chunks, DEPTH_BUDGET[opts.depth]);
  const repo = result.repo || {};
  const onboarding = result.onboarding || {};

  const allFiles = [...new Set(chunks.filter((c) => c.kind !== "docs").map((c) => c.file))].sort();
  const readmeChunk = chunks.find((c) => c.kind === "docs" && /readme/i.test(c.file || ""));
  const readmeText = readmeChunk ? repairGarbledUtf16String(readmeChunk.code) : "";
  const readme = readmeText.replace(/[^A-Za-z]/g, "").length >= 60 ? readmeText : "";
  const purpose = repairGarbledUtf16String(onboarding.purpose || "").replace(/^[^A-Za-z0-9]+/, "").trim();
  const keyFiles = keyFilesText(result, chunks);
  const slots = buildPlan(opts);
  const schemaFiles = [...new Set((databaseFacts(result, chunks).tables || []).map((t) => t.file))].filter((f) => !allFiles.includes(f));
  const treeFiles = allFiles.concat(schemaFiles);

  const parts = [];
  parts.push(`# PROJECT\nRepository: ${repo.fullName || repo.name || "student project"}${repo.description ? `\nDescription: ${repo.description}` : ""}${purpose.length > 20 ? `\nPurpose: ${purpose.slice(0, 400)}` : ""}`);
  if (readme) parts.push(`# README (the project's description and requirements, as the student wrote them)\n${readme.slice(0, 3000)}`);
  parts.push(`# VERIFIED FACTS (from static analysis; use these for any count or fact)\n${facts.text}`);
  parts.push(`# REPOSITORY STRUCTURE (folders and their files)\n${folderTreeText(treeFiles)}`);
  if (keyFiles) parts.push(`# KEY FILES (what each file defines, its routes and the tables it uses)\n${keyFiles}`);
  const architecture = architectureFor(result, chunks);
  parts.push(`# ARCHITECTURE (detected from the repository's folders, manifests and code; use this for architecture questions)\n${architectureText(architecture)}`);
  if (sel.picked.length) {
    parts.push(
      `# CODE EXCERPTS (${sel.picked.length} excerpts from ${sel.filesIncluded} of ${sel.filesTotal} files; only to understand what each part is for — do not ask about the code itself)\n` +
        sel.picked
          .map((c) => `--- FILE: ${c.file} (lines ${c.startLine}-${c.endLine})${c.symbol ? ` [${c.symbol}]` : ""}\n${c.code}`)
          .join("\n\n")
    );
  }
  const task = ["# TASK", taskText(opts, slots, facts.hasDb), "Every question must name this repository's files, functions or tables (rules 1-3).", outputFormatText(opts)].join("\n");
  const context = parts.join("\n\n");
  const prompt = `${context}\n\n${task}`;
  return {
    options: opts,
    system: SYSTEM_PROMPT,
    context,
    prompt,
    // Single block for pasting into Google AI Studio by hand.
    fullText: `${SYSTEM_PROMPT}\n\n${prompt}`,
    knownFiles: new Set(treeFiles),
    architecture,
    slots,
    hasDb: facts.hasDb,
    stats: {
      tablesCounted: facts.tableCount,
      queriesCounted: facts.queryCount,
      filesTotal: sel.filesTotal,
      filesIncluded: sel.filesIncluded,
      excerpts: sel.picked.length,
      codeChars: sel.usedChars,
      promptChars: SYSTEM_PROMPT.length + prompt.length,
      approxTokens: Math.round((SYSTEM_PROMPT.length + prompt.length) / 3.6),
      endpointsCounted: facts.endpointCount,
      classesCounted: facts.classCount,
      factsExact: facts.factsExact,
    },
  };
}

/** Follow-up prompt asking for replacements when some questions were rejected. */
function buildTopUpPrompt(built, missingSlots, kept, rejected) {
  return [
    built.context,
    "# TASK",
    "You already wrote the questions listed under ALREADY ASKED.",
    taskText(built.options, missingSlots, built.hasDb),
    "Do not repeat or rephrase any ALREADY ASKED question.",
    rejected.length
      ? `These were REJECTED because they do not name code from this repository (they would fit any project). Do not write questions like them:\n${rejected.map((q) => `- ${q}`).join("\n")}`
      : "",
    `ALREADY ASKED:\n${kept.map((q) => `- ${q.question}`).join("\n")}`,
    "Every question must name this repository's files, functions or tables (rules 1-3).",
    outputFormatText(built.options),
  ]
    .filter(Boolean)
    .join("\n\n");
}

// Gemini structured-output schema (OpenAPI subset).
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    questions: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          type: { type: "STRING", enum: ["mcq", "descriptive"] },
          category: { type: "STRING" },
          difficulty: { type: "STRING", enum: ["easy", "medium", "hard"] },
          question: { type: "STRING" },
          options: { type: "ARRAY", items: { type: "STRING" } },
          correctIndex: { type: "INTEGER" },
          answer: { type: "STRING" },
          evidence: { type: "STRING" },
          file: { type: "STRING" },
        },
        required: ["type", "category", "difficulty", "question", "answer", "evidence"],
        propertyOrdering: ["type", "category", "difficulty", "question", "options", "correctIndex", "answer", "evidence", "file"],
      },
    },
  },
  required: ["questions"],
};

// ---------------------------------------------------------------------------
// Parsing & validation (also used for replies pasted from AI Studio)
// ---------------------------------------------------------------------------
function extractJson(text) {
  try {
    return JSON.parse(String(text || "").trim()); // structured output is plain JSON
  } catch {
    // pasted replies may be wrapped in prose or code fences
  }
  const clean = String(text || "")
    .trim()
    .replace(/^[^{[]*?```(?:json)?\s*/i, "")
    .replace(/\s*```[\s\S]*$/, "");
  try {
    return JSON.parse(clean);
  } catch {
    const a = clean.indexOf("{");
    const b = clean.lastIndexOf("}");
    if (a !== -1 && b > a) {
      try {
        return JSON.parse(clean.slice(a, b + 1));
      } catch {
        // fall through
      }
    }
    const la = clean.indexOf("[");
    const lb = clean.lastIndexOf("]");
    if (la !== -1 && lb > la) {
      try {
        return { questions: JSON.parse(clean.slice(la, lb + 1)) };
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Keep only questions that are well-formed AND about this repository.
 * Returns kept questions plus what was rejected and why.
 */
// Recognises which of the four style choices an MCQ option means.
const STYLE_OPTION_RE = {
  microservices: /micro\s*-?\s*services?/i,
  serverless: /serverless|backend[- ]as[- ]a[- ]service|\bbaas\b|firebase|supabase only/i,
  "client-server": /client\s*[–-]?\s*server|separate frontend|frontend\s*\+\s*(?:one\s+)?backend|two[- ]tier/i,
  monolith: /monolith/i,
};

function validateQuestions(parsed, { knownFiles, categories, vocab, chunks, architecture, existing = [] }) {
  const list = parsed && Array.isArray(parsed.questions) ? parsed.questions : Array.isArray(parsed) ? parsed : [];
  const out = [];
  const seen = new Set(existing.map((q) => q.question.toLowerCase().replace(/\W+/g, " ").trim().slice(0, 90)));
  const rejected = { generic: [], detailed: [], broken: 0, duplicate: 0 };
  for (const q of list) {
    const question = String((q && q.question) || "").trim();
    const key = question.toLowerCase().replace(/\W+/g, " ").trim().slice(0, 90);
    if (question.length < 12) {
      rejected.broken++;
      continue;
    }
    if (seen.has(key)) {
      rejected.duplicate++;
      continue;
    }
    const type = q.type === "mcq" ? "mcq" : "descriptive";
    let options = Array.isArray(q.options) ? q.options.map((o) => String(o).trim()).filter(Boolean) : [];
    let correctIndex = Number.isInteger(q.correctIndex) ? q.correctIndex : -1;
    if (type === "mcq") {
      const distinct = new Set(options.map((o) => o.toLowerCase()));
      if (options.length < 2 || distinct.size !== options.length || correctIndex < 0 || correctIndex >= options.length) {
        rejected.broken++; // no reliable answer key
        continue;
      }
    } else {
      options = [];
      correctIndex = -1;
    }

    // Architecture-style MCQ: the answer key must be the detected style, not the model's guess.
    const isStyleMcq = type === "mcq" && (q.category === "architecture_style" || options.filter((o) => Object.values(STYLE_OPTION_RE).some((re) => re.test(o))).length >= 3);
    if (isStyleMcq && architecture && architecture.style) {
      const right = options.findIndex((o) => STYLE_OPTION_RE[architecture.style].test(o));
      if (right === -1) {
        rejected.broken++; // detected style is not among the options
        continue;
      }
      correctIndex = right;
    }

    // Repo-specific check: the question (or its options) must name something that exists in this repository.
    // Style questions have generic options, so their answer/evidence may carry the repository names.
    const refText = isStyleMcq ? `${question} ${options.join(" ")} ${q.answer || ""} ${q.evidence || ""}` : `${question} ${options.join(" ")}`;
    const refs = vocab ? findRepoReferences(refText, vocab) : [];
    if (vocab && (!refs.length || GENERIC_STEMS.some((re) => re.test(question)) && refs.length < 2)) {
      rejected.generic.push(question);
      continue;
    }

    // The questions should be about structure, files, functions and tables, not single lines of code.
    if (TOO_DETAILED.some((re) => re.test(question))) {
      rejected.detailed.push(question);
      continue;
    }

    const resolveFile = (f) => {
      const p = String(f || "").trim().replace(/^\.?\//, "");
      if (!p || !knownFiles || !knownFiles.size || knownFiles.has(p)) return p;
      const byTail = [...knownFiles].find((k) => k.endsWith(`/${p}`) || p.endsWith(`/${k}`));
      if (byTail) return byTail;
      // Same file name in a slightly different folder: accept it when the name is unique.
      const base = p.split("/").pop();
      const same = /\.\w+$/.test(base) ? [...knownFiles].filter((k) => k.split("/").pop() === base) : [];
      return same.length === 1 ? same[0] : "";
    };
    let file = resolveFile(q.file);

    // Evidence check: it must name a real file / function / table / route of this repo, or be a line found in the code.
    const ev = normalizeWs(q.evidence).replace(/^["'`]+|["'`]+$/g, "").slice(0, 200);
    let evidence = null;
    let startLine = null;
    if (ev && vocab) {
      const evFile = resolveFile(ev);
      if (evFile && knownFiles && knownFiles.has(evFile)) {
        evidence = evFile;
        if (!file) file = evFile;
      } else if (vocab.defined.has(ev.toLowerCase().replace(/\(\)$/, ""))) {
        evidence = vocab.defined.get(ev.toLowerCase().replace(/\(\)$/, ""));
      } else if (findRepoReferences(ev, { defined: vocab.defined, used: new Map() }).length) {
        evidence = ev;
      }
    }
    if (!evidence && chunks) {
      const found = locateEvidence(ev, file, chunks);
      if (found) {
        evidence = found.text;
        if (!file) file = found.file;
        if (file === found.file) startLine = found.line;
      }
    }

    seen.add(key);
    out.push({
      type,
      category: categories && categories.includes(q.category) ? q.category : String(q.category || "general"),
      difficulty: ["easy", "medium", "hard"].includes(q.difficulty) ? q.difficulty : "medium",
      question,
      options,
      correctIndex,
      answer: String(q.answer || "").trim(),
      refs: refs.slice(0, 5),
      evidence,
      evidenceVerified: Boolean(evidence),
      file: file || null,
      startLine: file ? startLine : null,
      endLine: null,
    });
  }
  return { questions: out, rejected };
}

/** Fill the plan (type + area per question), preferring verified questions; returns the plan slots left empty. */
function pickByPlan(questions, slots) {
  const pool = [...questions.filter((q) => q.evidenceVerified), ...questions.filter((q) => !q.evidenceVerified)];
  const used = new Set();
  const picked = new Array(slots.length).fill(null);
  const take = (i, pred) => {
    const q = pool.find((x) => !used.has(x) && pred(x));
    if (q) {
      used.add(q);
      picked[i] = q;
    }
  };
  slots.forEach((s, i) => take(i, (q) => q.type === s.type && q.category === s.category));
  slots.forEach((s, i) => !picked[i] && take(i, (q) => q.type === s.type));
  const missing = slots.filter((_, i) => !picked[i]);
  return { picked: picked.filter(Boolean), missing };
}

function parseOrThrow(text, finishReason) {
  const parsed = extractJson(text);
  if (!parsed) {
    const err = new Error(`Gemini's reply was not valid JSON${finishReason === "MAX_TOKENS" ? " (it was cut off; ask for fewer questions)" : ""}.`);
    err.status = 502;
    throw err;
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
async function generateQuestions({ result, chunks, options, key, signal }) {
  const { generateWithGemini } = require("./gemini");
  const built = buildQuestionPrompt(result, chunks, options);
  const vocab = buildRepoVocabulary(result, chunks);
  const want = built.options.count;
  const validateOpts = { knownFiles: built.knownFiles, categories: built.options.categories, vocab, chunks, architecture: built.architecture };
  const ask = (prompt, n) =>
    generateWithGemini(key, {
      system: built.system,
      prompt,
      responseSchema: RESPONSE_SCHEMA,
      temperature: 0.55,
      maxOutputTokens: Math.min(32768, 1000 * n + 2000),
      signal,
    });

  const first = await ask(built.prompt, want);
  const firstPass = validateQuestions(parseOrThrow(first.text, first.finishReason), validateOpts);
  let all = firstPass.questions;
  const rejected = { generic: [...firstPass.rejected.generic], detailed: [...firstPass.rejected.detailed], broken: firstPass.rejected.broken, duplicate: firstPass.rejected.duplicate };
  const usage = { ...first.usage };
  let calls = 1;
  let plan = pickByPlan(all, built.slots);

  // One top-up round for the plan slots that are still empty.
  if (plan.missing.length) {
    try {
      const avoid = rejected.generic.concat(rejected.detailed).slice(0, 10);
      const second = await ask(buildTopUpPrompt(built, plan.missing, plan.picked, avoid), plan.missing.length);
      calls++;
      const more = validateQuestions(parseOrThrow(second.text, second.finishReason), { ...validateOpts, existing: all });
      all = all.concat(more.questions);
      rejected.generic.push(...more.rejected.generic);
      rejected.detailed.push(...more.rejected.detailed);
      rejected.broken += more.rejected.broken;
      rejected.duplicate += more.rejected.duplicate;
      for (const k of Object.keys(usage)) usage[k] += second.usage[k] || 0;
      plan = pickByPlan(all, built.slots);
    } catch (err) {
      if (signal && signal.aborted) throw err;
      // keep what the first round produced
    }
  }

  return {
    source: "gemini-api",
    model: first.model,
    usage,
    calls,
    options: built.options,
    stats: built.stats,
    plan: built.slots,
    questions: plan.picked,
    rejected: summarizeRejected(rejected),
    generatedAt: new Date().toISOString(),
  };
}

function summarizeRejected(r) {
  return {
    generic: r.generic.length,
    detailed: r.detailed.length,
    broken: r.broken,
    duplicate: r.duplicate,
    genericExamples: r.generic.slice(0, 5),
    detailedExamples: r.detailed.slice(0, 5),
  };
}

function importQuestions({ result, chunks, options, text }) {
  const built = buildQuestionPrompt(result, chunks, options);
  const parsed = extractJson(text);
  if (!parsed) {
    const err = new Error("Could not find the JSON in the pasted reply. Paste Gemini's whole answer (it starts with {\"questions\":).");
    err.status = 400;
    throw err;
  }
  const vocab = buildRepoVocabulary(result, chunks);
  const { questions: valid, rejected } = validateQuestions(parsed, { knownFiles: built.knownFiles, categories: built.options.categories, vocab, chunks, architecture: built.architecture });
  // Plan order first, then anything extra the reply contained.
  const plan = pickByPlan(valid, built.slots);
  const questions = plan.picked.concat(valid.filter((q) => !plan.picked.includes(q)));
  if (!questions.length) {
    const err = new Error(
      rejected.generic.length || rejected.detailed.length
        ? `None of the pasted questions passed the checks (${rejected.generic.length} not about this repository, ${rejected.detailed.length} about single lines of code). Ask Gemini again with the copied prompt.`
        : "The pasted reply contained no usable questions."
    );
    err.status = 400;
    throw err;
  }
  return {
    source: "ai-studio-paste",
    model: "Google AI Studio (pasted)",
    usage: null,
    options: built.options,
    stats: built.stats,
    plan: built.slots,
    questions,
    rejected: summarizeRejected(rejected),
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  CATEGORIES,
  AREAS,
  DEFAULT_PLAN,
  buildPlan,
  normalizeOptions,
  optionsKey,
  buildQuestionPrompt,
  generateQuestions,
  importQuestions,
  validateQuestions,
  extractJson,
  buildRepoVocabulary,
  findRepoReferences,
  locateEvidence,
};
