const fs = require("fs");
const { readTextFileSync } = require("./paths");

// ---------------------------------------------------------------------------
// Test file classification
// ---------------------------------------------------------------------------
const TEST_PATH = [
  /(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|testing)\//i,
  /\.(?:test|spec)\.[cm]?[jt]sx?$/i,
  /_test\.(?:py|go|rb|c|cc|cpp)$/i,
  /(?:^|\/)test_[^/]+\.py$/i,
  /(?:Test|Tests|IT)\.(?:java|kt|cs|swift)$/,
  /(?:^|\/)conftest\.py$/,
];

function isTestFile(relPath) {
  return TEST_PATH.some((re) => re.test(relPath));
}

// ---------------------------------------------------------------------------
// TODO / FIXME / HACK / XXX markers (comments only)
// ---------------------------------------------------------------------------
const MARKER = /\b(TODO|FIXME|HACK|XXX)\b/;

function extractTodos(relPath, lines) {
  const items = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].comment;
    if (!c) continue;
    const m = c.match(MARKER);
    if (m) items.push({ file: relPath, line: i + 1, marker: m[1], text: c.replace(/^[\s/*#]+/, "").trim().slice(0, 120) });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Exports / top-level definitions (for unused-code heuristic)
// ---------------------------------------------------------------------------
const EXPORT_DECL = /\bexport\s+(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/;
const EXPORT_PROP = /\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/;
const EXPORT_LIST = /\bexport\s*\{([^}]*)\}/;
const PY_DEF = /^def\s+([A-Za-z][\w]*)\s*\(/;
const IGNORED_EXPORTS = new Set(["default", "main", "handler", "setup", "teardown", "config", "constructor"]);
const PY_SKIP_FILES = /(?:^|\/)(?:__init__|setup|conftest|manage|wsgi|asgi|__main__)\.py$/;

function collectExports(relPath, lines, language) {
  const found = [];
  if (language === "Python") {
    if (PY_SKIP_FILES.test(relPath)) return found;
    let prevCode = "";
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].kind !== "code") continue;
      const code = lines[i].code;
      const m = code.match(PY_DEF);
      if (m && !m[1].startsWith("test") && !IGNORED_EXPORTS.has(m[1]) && !prevCode.trim().startsWith("@")) {
        found.push({ file: relPath, name: m[1], line: i + 1, language, kind: "function" });
      }
      prevCode = code;
    }
    return found;
  }
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "code") continue;
    const code = lines[i].code;
    let m = code.match(EXPORT_DECL);
    if (m) {
      found.push({ file: relPath, name: m[1], line: i + 1, language, kind: "export" });
      continue;
    }
    m = code.match(EXPORT_PROP);
    if (m) {
      found.push({ file: relPath, name: m[1], line: i + 1, language, kind: "export" });
      continue;
    }
    m = code.match(EXPORT_LIST);
    if (m) {
      for (const part of m[1].split(",")) {
        const tokens = part.trim().split(/\s+as\s+/);
        const name = tokens[tokens.length - 1].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) found.push({ file: relPath, name, line: i + 1, language, kind: "export" });
      }
    }
  }
  return found.filter((e) => !IGNORED_EXPORTS.has(e.name));
}

function findUnusedExports(exportsList, sourceFiles, entryFiles) {
  const candidates = exportsList.filter((e) => !entryFiles.has(e.file) && !isTestFile(e.file));
  const wanted = new Set(candidates.map((e) => e.name));
  const usage = new Map();

  for (const f of sourceFiles) {
    let text;
    try {
      text = readTextFileSync(f.abs);
    } catch {
      continue;
    }
    const tokenRe = /[A-Za-z_$][\w$]*/g;
    let m;
    while ((m = tokenRe.exec(text))) {
      const t = m[0];
      if (!wanted.has(t)) continue;
      let per = usage.get(t);
      if (!per) {
        per = new Map();
        usage.set(t, per);
      }
      per.set(f.path, (per.get(f.path) || 0) + 1);
    }
  }

  const unused = candidates.filter((e) => {
    const per = usage.get(e.name);
    if (!per) return true;
    for (const file of per.keys()) if (file !== e.file) return false;
    if (e.language === "Python") return (per.get(e.file) || 0) <= 1;
    return true;
  });

  return { candidates: candidates.length, unused };
}

// ---------------------------------------------------------------------------
// Unused imports: a strong signal that a large template was pasted in wholesale
// ---------------------------------------------------------------------------
const JS_NAMED = /\bimport\s+(?:type\s+)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/;
const JS_DEFAULT = /\bimport\s+(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,\s*\{([^}]*)\})?\s*from\s*["']([^"']+)["']/;
const JS_NAMESPACE = /\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*["']([^"']+)["']/;
const JS_REQUIRE = /\b(?:const|let|var)\s+(?:\{([^}]*)\}|([A-Za-z_$][\w$]*))\s*=\s*require\s*\(\s*["']([^"']+)["']\s*\)/;
const PY_FROM = /^\s*from\s+([\w.]+)\s+import\s+(.+)$/;
const PY_IMPORT = /^\s*import\s+(.+)$/;

const ALWAYS_USED = new Set(["React", "h", "Fragment", "jsx", "annotations", "__future__"]);

function parseImportNames(rawLine, language) {
  const names = [];
  const add = (name, source) => {
    const clean = String(name).trim().split(/\s+as\s+/).pop().trim();
    if (clean && /^[A-Za-z_$][\w$]*$/.test(clean)) names.push({ name: clean, source });
  };

  if (language === "Python") {
    const from = rawLine.match(PY_FROM);
    if (from) {
      if (from[2].trim() === "*") return [];
      for (const part of from[2].replace(/[()]/g, "").split(",")) add(part, from[1]);
      return names;
    }
    const plain = rawLine.match(PY_IMPORT);
    if (plain && !/^\s*import\s+\*/.test(rawLine)) {
      for (const part of plain[1].split(",")) {
        const piece = part.trim();
        if (/\s+as\s+/.test(piece)) add(piece, piece.split(/\s+as\s+/)[0].trim());
        else add(piece.split(".")[0], piece);
      }
    }
    return names;
  }

  let m = rawLine.match(JS_NAMESPACE);
  if (m) {
    add(m[1], m[2]);
    return names;
  }
  m = rawLine.match(JS_NAMED);
  if (m) {
    for (const part of m[1].split(",")) add(part, m[2]);
    return names;
  }
  m = rawLine.match(JS_DEFAULT);
  if (m) {
    add(m[1], m[3]);
    if (m[2]) for (const part of m[2].split(",")) add(part, m[3]);
    return names;
  }
  m = rawLine.match(JS_REQUIRE);
  if (m) {
    if (m[1]) for (const part of m[1].split(",")) add(part, m[3]);
    else if (m[2]) add(m[2], m[3]);
  }
  return names;
}

// Modules whose job is to re-export: their imports are deliberately "unused".
const REEXPORT_FILE = /(?:^|\/)(?:__init__\.py|compat\.py|_compat\.py|index\.[cm]?[jt]sx?|types?\.[jt]s|exports?\.[jt]s)$/i;

function isReexportModule(relPath, rawLines, language) {
  if (REEXPORT_FILE.test(relPath)) return true;
  const text = rawLines.join("\n");
  if (language === "Python") return /^\s*__all__\s*=/m.test(text);
  return /\bexport\s+(?:\*|\{[^}]*\})\s*from\s*["']/.test(text);
}

const IMPORT_AWARE = new Set(["JavaScript", "TypeScript", "Python"]);

// Counts identifier occurrences outside the import lines themselves.
function findUnusedImports(relPath, rawLines, lines, language) {
  if (!IMPORT_AWARE.has(language)) return [];
  if (isReexportModule(relPath, rawLines, language)) return [];
  const imports = [];
  const importLineIdx = new Set();
  for (let i = 0; i < rawLines.length; i++) {
    if (lines[i].kind !== "code") continue;
    const found = parseImportNames(rawLines[i], language);
    if (found.length) {
      importLineIdx.add(i);
      for (const f of found) imports.push({ ...f, line: i + 1 });
    }
  }
  if (!imports.length) return [];

  const counts = new Map();
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "code" || importLineIdx.has(i)) continue;
    const tokens = lines[i].code.match(/[A-Za-z_$][\w$]*/g);
    if (!tokens) continue;
    for (const t of tokens) counts.set(t, (counts.get(t) || 0) + 1);
  }

  return imports
    .filter((imp) => !ALWAYS_USED.has(imp.name) && !counts.has(imp.name))
    .map((imp) => ({ file: relPath, name: imp.name, source: imp.source, line: imp.line, language }));
}

// ---------------------------------------------------------------------------
// Test case counting: evidence that tests actually assert something
// ---------------------------------------------------------------------------
const TEST_CASE = [
  /\b(?:it|test)\s*(?:\.\w+)?\s*\(\s*["'`]/g,
  /\bdef\s+test_\w+\s*\(/g,
  /@Test\b/g,
  /\bfunc\s+Test\w+\s*\(/g,
  /\[(?:Test|TestMethod|Fact)\]/g,
];
const ASSERTION = /\b(?:expect|assert|should|assertEquals|assertTrue|assertThat|assertRaises|XCTAssert)\b|\bt\.(?:Error|Fatal)f?\b/g;
const SUITE = /\b(?:describe|context|suite)\s*\(\s*["'`]|\bclass\s+\w*Test\w*\b/g;

function countTestEvidence(lines) {
  let cases = 0;
  let assertions = 0;
  let suites = 0;
  for (const l of lines) {
    if (l.kind !== "code") continue;
    for (const re of TEST_CASE) {
      const m = l.code.match(re);
      if (m) cases += m.length;
    }
    const a = l.code.match(ASSERTION);
    if (a) assertions += a.length;
    const s = l.code.match(SUITE);
    if (s) suites += s.length;
  }
  return { cases, assertions, suites };
}

// ---------------------------------------------------------------------------
// Never-referenced functions, for every language
// ---------------------------------------------------------------------------
// Names a runtime, framework or OS calls by convention rather than by code in
// the repository, so they are never "unused".
const CONVENTIONAL_NAMES = new Set([
  "main", "WinMain", "wmain", "init", "setup", "loop", "run", "call", "handle", "handler", "execute", "start", "stop",
  "constructor", "toString", "equals", "hashCode", "compareTo", "clone", "finalize", "close", "dispose", "Dispose",
  "onCreate", "onStart", "onResume", "onPause", "onStop", "onDestroy", "onClick", "onBind", "onReceive", "render",
  "componentDidMount", "componentWillUnmount", "ngOnInit", "ngOnDestroy", "setUp", "tearDown", "setUpClass", "tearDownClass",
  "ServeHTTP", "String", "Error", "Len", "Less", "Swap", "Read", "Write", "MarshalJSON", "UnmarshalJSON", "Drop", "fmt", "new",
  "default", "from", "into", "deref", "build", "configure", "get", "post", "put", "delete", "patch", "index", "show",
]);

function isConventional(def) {
  const n = def.name;
  if (!n || /^</.test(n) || n.includes(".") || n.length < 3) return true;
  if (CONVENTIONAL_NAMES.has(n)) return true;
  if (/^__\w+__$/.test(n)) return true; // Python dunder methods
  if (/^(test|Test)/.test(n)) return true;
  return false;
}

function findUnusedFunctions(defs, files) {
  const candidates = defs.filter((d) => !isTestFile(d.file) && !d.annotated && !d.override && !isConventional(d));
  if (!candidates.length) return { candidates: 0, unused: [] };

  const wanted = new Set(candidates.map((d) => d.name));
  const occurrences = new Map();
  for (const f of files) {
    const re = /[A-Za-z_$][\w$]*/g;
    let m;
    while ((m = re.exec(f.text))) {
      if (wanted.has(m[0])) occurrences.set(m[0], (occurrences.get(m[0]) || 0) + 1);
    }
  }

  // Each definition of a name accounts for one occurrence; anything beyond
  // that is a reference (a call, a callback registration, a decorator use).
  const definitions = new Map();
  for (const d of defs) definitions.set(d.name, (definitions.get(d.name) || 0) + 1);

  const unused = candidates.filter((d) => (occurrences.get(d.name) || 0) - (definitions.get(d.name) || 0) <= 0);
  return { candidates: candidates.length, unused };
}

module.exports = {
  isTestFile, extractTodos, collectExports, findUnusedExports, findUnusedImports, findUnusedFunctions, countTestEvidence,
};
