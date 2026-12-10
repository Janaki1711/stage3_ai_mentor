// Module graph (coupling, circular imports), folder structure, README quality
// and project completeness checks.

const fs = require("fs");
const path = require("path");
const { isStdlib } = require("./stdlib");
const { readTextFileSync } = require("./paths");

const JS_EXT = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue"];
const IMPORT_PATTERNS = [
  /\bimport\s+[^;'"]*?from\s*["']([^"']+)["']/,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/,
  /\bimport\s+["']([^"']+)["']/,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/,
  /\bexport\s+[^;]*?\bfrom\s*["']([^"']+)["']/,
];
const PY_IMPORT = /^\s*(?:from\s+([.\w]+)\s+import\b|import\s+([\w.]+))/;

function extractImports(rawLines, lines, language) {
  const specs = [];
  const isPython = language === "Python";
  for (let i = 0; i < rawLines.length; i++) {
    if (lines[i].kind !== "code") continue;
    const line = rawLines[i];
    if (isPython) {
      const m = line.match(PY_IMPORT);
      if (m) specs.push(m[1] || m[2]);
      continue;
    }
    for (const re of IMPORT_PATTERNS) {
      const m = line.match(re);
      if (m) {
        specs.push(m[1]);
        break;
      }
    }
  }
  return specs;
}

function resolveJs(fromFile, spec, fileSet) {
  if (!spec.startsWith(".")) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  const candidates = [base, ...JS_EXT.map((e) => base + e), ...JS_EXT.map((e) => path.posix.join(base, "index" + e))];
  return candidates.find((c) => fileSet.has(c)) || null;
}

function resolvePython(fromFile, spec, fileSet) {
  const dir = path.posix.dirname(fromFile);
  let target = spec;
  let baseDir = "";
  if (spec.startsWith(".")) {
    const up = spec.match(/^\.+/)[0].length;
    target = spec.slice(up);
    baseDir = dir;
    for (let i = 1; i < up; i++) baseDir = path.posix.dirname(baseDir);
  }
  const rel = target.split(".").filter(Boolean).join("/");
  const roots = baseDir ? [baseDir] : ["", "src", "app", path.posix.dirname(fromFile)];
  for (const root of roots) {
    const base = path.posix.normalize(path.posix.join(root, rel)).replace(/^\.\//, "");
    for (const c of [base + ".py", path.posix.join(base, "__init__.py")]) {
      if (fileSet.has(c)) return c;
    }
  }
  return null;
}

function findCycles(graph) {
  const WHITE = 0;
  const GREY = 1;
  const BLACK = 2;
  const color = new Map();
  const cycles = [];
  const stack = [];

  function visit(node) {
    if (cycles.length >= 10) return;
    color.set(node, GREY);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      const c = color.get(next) || WHITE;
      if (c === GREY) {
        const start = stack.indexOf(next);
        if (start !== -1) cycles.push([...stack.slice(start), next]);
      } else if (c === WHITE) {
        visit(next);
      }
      if (cycles.length >= 10) break;
    }
    stack.pop();
    color.set(node, BLACK);
  }

  for (const node of graph.keys()) {
    if ((color.get(node) || WHITE) === WHITE) visit(node);
  }
  return cycles;
}

const DB_PACKAGES = /^(sqlite3|mysql|mysql2|mysqlclient|pymysql|psycopg2?|psycopg|pg|pg-promise|mongodb|mongoose|pymongo|sequelize|typeorm|prisma|@prisma\/client|knex|better-sqlite3|sqlalchemy|peewee|django|tortoise|redis|ioredis|motor|asyncpg|aiosqlite|databases|cx_oracle|pyodbc|firebase|firebase-admin)$/i;
const WEB_PACKAGES = /^(flask|django|fastapi|express|koa|hapi|@hapi\/hapi|restify|@nestjs\/core|aiohttp|tornado|bottle|falcon|sanic|starlette|pyramid)$/i;

function topPackage(spec) {
  const clean = spec.replace(/^node:/, "");
  return clean.startsWith("@") ? clean.split("/").slice(0, 2).join("/") : clean.split(/[/.]/)[0];
}

function classifyLayer(filePath, specs = []) {
  const p = String(filePath || "").toLowerCase();
  if (/(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\./.test(p) || /test_[^/]+\.py$/.test(p)) return "Tests";
  if (/\.(?:jsx|tsx|vue|svelte|css|scss|html)$/.test(p) || /(?:^|\/)(?:frontend|client|components|pages|views|ui)\//.test(p)) return "UI / Frontend";
  if (/(?:^|\/)(?:routes?|controllers?|endpoints?|api|server|app|main)\b/.test(p) || specs.some((s) => WEB_PACKAGES.test(topPackage(s)))) return "API / Entry";
  if (/(?:^|\/)(?:db|database|models?|schema|store|repositories|migrations)\b/.test(p) || specs.some((s) => DB_PACKAGES.test(topPackage(s)))) return "Data / DB";
  if (/(?:^|\/)(?:utils?|helpers?|common|shared|lib|config|glossary|paths|languages|stdlib)\b/.test(p)) return "Utils / Shared";
  return "Core Logic";
}

function buildVisualArchitecture(graph, importsByFile, fanIn, cycles) {
  if (!graph.size) return { nodes: [], edges: [], layers: [] };
  const cycleEdges = new Set();
  for (const c of cycles) {
    for (let i = 0; i < c.length - 1; i++) cycleEdges.add(`${c[i]}->${c[i + 1]}`);
  }

  const ranked = [...graph.keys()]
    .map((file) => {
      const t = graph.get(file) || new Set();
      const info = importsByFile.get(file) || { specs: [] };
      const fi = fanIn.get(file) || 0;
      const fo = t.size;
      return {
        id: file,
        label: file.split("/").pop(),
        layer: classifyLayer(file, info.specs),
        fanIn: fi,
        fanOut: fo,
        score: fi + fo,
      };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, 22);

  const included = new Set(ranked.map((n) => n.id));
  const edges = [];
  for (const node of ranked) {
    for (const target of graph.get(node.id) || []) {
      if (!included.has(target)) continue;
      edges.push({
        from: node.id,
        to: target,
        circular: cycleEdges.has(`${node.id}->${target}`),
      });
    }
  }

  const layerOrder = ["UI / Frontend", "API / Entry", "Core Logic", "Data / DB", "Utils / Shared", "Tests"];
  const layers = layerOrder
    .map((name) => ({ name, nodes: ranked.filter((n) => n.layer === name) }))
    .filter((l) => l.nodes.length > 0);

  return { nodes: ranked, edges: edges.slice(0, 60), layers };
}

function buildModuleGraph(importsByFile, fileSet) {
  const graph = new Map();
  const fanIn = new Map();
  const external = new Map();
  const stdlibUsed = new Map();

  for (const [file, info] of importsByFile) {
    const targets = new Set();
    const isPy = info.language === "Python";
    for (const spec of info.specs) {
      const resolved = isPy ? resolvePython(file, spec, fileSet) : resolveJs(file, spec, fileSet);
      if (resolved && resolved !== file) {
        targets.add(resolved);
        fanIn.set(resolved, (fanIn.get(resolved) || 0) + 1);
        continue;
      }
      if (resolved || spec.startsWith(".")) continue;
      const pkg = topPackage(spec);
      if (!pkg) continue;
      if (isStdlib(info.language, spec)) stdlibUsed.set(pkg, (stdlibUsed.get(pkg) || 0) + 1);
      else external.set(pkg, (external.get(pkg) || 0) + 1);
    }
    graph.set(file, targets);
  }

  // A top-level package or module that lives in the repository is internal.
  const localRoots = new Set();
  for (const f of fileSet) {
    const parts = f.split("/");
    localRoots.add(parts[0].replace(/\.[jt]sx?$|\.py$/, ""));
    if ((parts[0] === "src" || parts[0] === "lib") && parts[1]) localRoots.add(parts[1].replace(/\.[jt]sx?$|\.py$/, ""));
  }
  for (const name of [...external.keys()]) if (localRoots.has(name)) external.delete(name);

  const fanOuts = [...graph.entries()].map(([file, t]) => ({ file, fanOut: t.size, fanIn: fanIn.get(file) || 0 }));
  const cycles = findCycles(graph);
  const totalEdges = fanOuts.reduce((s, f) => s + f.fanOut, 0);
  const allPackages = [...external.keys(), ...stdlibUsed.keys()];

  const visual = buildVisualArchitecture(graph, importsByFile, fanIn, cycles);

  return {
    modules: graph.size,
    internalEdges: totalEdges,
    avgImportsPerFile: graph.size ? Math.round((totalEdges / graph.size) * 100) / 100 : 0,
    externalPackages: external.size,
    standardLibraryModules: stdlibUsed.size,
    usesDatabase: allPackages.some((p) => DB_PACKAGES.test(p)),
    usesWebFramework: allPackages.some((p) => WEB_PACKAGES.test(p)),
    topExternal: [...external.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count })),
    mostDepended: fanOuts.filter((f) => f.fanIn > 0).sort((a, b) => b.fanIn - a.fanIn).slice(0, 8),
    mostCoupled: fanOuts.filter((f) => f.fanOut > 0).sort((a, b) => b.fanOut - a.fanOut).slice(0, 8),
    circularCount: cycles.length,
    circular: cycles.slice(0, 6).map((c) => c.map((f) => f.split("/").pop()).join(" -> ")),
    circularFull: cycles.slice(0, 6),
    visual,
  };
}

function analyzeFolders(sourceFiles) {
  const folders = new Map();
  let maxDepth = 0;
  for (const f of sourceFiles) {
    const dir = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ".";
    folders.set(dir, (folders.get(dir) || 0) + 1);
    maxDepth = Math.max(maxDepth, dir === "." ? 0 : dir.split("/").length);
  }
  const rootFiles = folders.get(".") || 0;
  const topLevel = new Map();
  for (const f of sourceFiles) {
    const top = f.includes("/") ? f.split("/")[0] : "(root)";
    topLevel.set(top, (topLevel.get(top) || 0) + 1);
  }
  return {
    folderCount: folders.size,
    maxDepth,
    avgFilesPerFolder: folders.size ? Math.round((sourceFiles.length / folders.size) * 10) / 10 : 0,
    rootFileCount: rootFiles,
    flatLayout: sourceFiles.length >= 8 && rootFiles / sourceFiles.length > 0.7,
    topLevelDirs: [...topLevel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, files]) => ({ name, files })),
  };
}

const README_SECTIONS = [
  { key: "setup", label: "Installation / setup", re: /^#{1,6}.*\b(install\w*|setup|set up|getting started|prerequisites?|requirements?|quick ?start|build|dependencies)\b/im, text: /\b(pip3? install|npm (?:install|i)\b|yarn (?:add|install)|apt(?:-get)? install|brew install|docker (?:build|compose)|git clone)\b/i },
  { key: "usage", label: "Usage / how to run", re: /^#{1,6}.*\b(usage|how to (?:use|run)|running|run(?:ning)? (?:the|with|locally)|quick ?start|examples?|cli|commands?|getting started)\b/im, text: /\b(python3? \S+\.py|node \S+\.js|npm (?:run|start)|flask run|uvicorn)\b/i },
  { key: "features", label: "Features", re: /^#{1,6}.*\b(features?|functionalit\w+|what (?:it|this) does|capabilit\w+|highlights|overview|about|introduction|description|how it works)\b/im },
  { key: "stack", label: "Tech stack / structure", re: /^#{1,6}.*\b(tech\w*|stack|built with|technolog\w+|architecture|project structure|structure|folder|directory|layout|dependencies|libraries)\b/im },
  { key: "media", label: "Screenshots / demo", re: /!\[[^\]]*\]\(|<img\s|^#{1,6}.*\b(screenshots?|demo|preview|gallery)\b/im },
  { key: "author", label: "Authors / team", re: /^#{1,6}.*\b(authors?|team|contributors?|credits?|developed by|acknowledg\w+|license|licence)\b/im },
];

function analyzeReadme(rootDir, allRel) {
  const file = allRel.find((p) => /^readme(?:\.(?:md|rst|txt))?$/i.test(p)) || allRel.find((p) => /^readme\./i.test(p));
  if (!file) return { present: false, score: 0, sections: README_SECTIONS.map((s) => ({ key: s.key, label: s.label, found: false })) };

  let text = "";
  try {
    text = readTextFileSync(path.join(rootDir, file));
  } catch {
    return { present: false, score: 0, sections: [] };
  }

  const words = (text.match(/\b[\w'-]+\b/g) || []).length;
  const headings = (text.match(/^#{1,6}\s+\S/gm) || []).length;
  const codeBlocks = (text.match(/```/g) || []).length >> 1;
  const images = (text.match(/!\[[^\]]*\]\(|<img\s/gi) || []).length;
  const links = (text.match(/\[[^\]]+\]\(https?:/g) || []).length;
  const sections = README_SECTIONS.map((s) => ({ key: s.key, label: s.label, found: s.re.test(text) || Boolean(s.text && s.text.test(text)) }));
  const foundCount = sections.filter((s) => s.found).length;

  const lengthScore = Math.min(30, (words / 400) * 30);
  const sectionScore = (foundCount / README_SECTIONS.length) * 40;
  const commandScore = Math.min(20, codeBlocks * 7);
  const mediaScore = images > 0 ? 10 : 0;

  return {
    present: true,
    file,
    words,
    headings,
    codeBlocks,
    images,
    links,
    sections,
    score: Math.round(lengthScore + sectionScore + commandScore + mediaScore),
  };
}

function analyzeCompleteness(rootDir, allRel, { hasTests, envUsage, hasCI, hasLicense, graph }) {
  const has = (re) => allRel.some((p) => re.test(p));
  let runnable = has(/^(?:Makefile|Dockerfile|docker-compose\.ya?ml|run[\w.-]*\.(?:bat|sh|cmd|ps1)|start[\w.-]*\.(?:bat|sh|cmd)|manage\.py|__main__\.py|main\.py|app\.py|gui\.py)$/i);
  if (!runnable) {
    try {
      const pkg = JSON.parse(readTextFileSync(path.join(rootDir, "package.json")));
      runnable = Boolean(pkg.scripts && Object.keys(pkg.scripts).length);
    } catch {
      runnable = false;
    }
  }

  // A manifest is only needed when the code imports something that is not
  // part of the language itself; a standard-library-only project needs none.
  const needsManifest = graph.externalPackages > 0;
  const hasManifest = has(/(?:^|\/)(?:package\.json|requirements[\w.-]*\.txt|Pipfile|pyproject\.toml|setup\.py|environment\.ya?ml)$/i);

  const checks = [
    {
      key: "manifest", label: "Dependency manifest", ok: hasManifest, na: !needsManifest && !hasManifest,
      note: !needsManifest && !hasManifest ? "Only the standard library is used, so none is needed." : undefined,
    },
    { key: "runnable", label: "Build or run script", ok: runnable },
    { key: "tests", label: "Automated tests", ok: hasTests },
    { key: "ci", label: "CI pipeline", ok: hasCI },
    { key: "gitignore", label: ".gitignore", ok: allRel.includes(".gitignore") },
    { key: "license", label: "License", ok: hasLicense },
    { key: "envExample", label: "Example environment file", ok: !envUsage || has(/(?:^|\/)\.env\.(?:example|sample|template)$|(?:^|\/)env\.example$/i), na: !envUsage },
    {
      key: "schema", label: "Database schema or migrations",
      ok: has(/(?:^|\/)(?:migrations?|schema|prisma|alembic)\//i) || has(/\.(?:sql|prisma)$/i),
      na: !graph.usesDatabase, note: !graph.usesDatabase ? "No database library is used." : undefined,
    },
    {
      key: "apidocs", label: "API documentation",
      ok: has(/(?:openapi|swagger)[\w.-]*\.(?:ya?ml|json)$/i) || has(/(?:^|\/)docs?\//i),
      na: !graph.usesWebFramework, note: !graph.usesWebFramework ? "No web framework is used." : undefined,
    },
  ];

  const applicable = checks.filter((c) => !c.na);
  return {
    checks,
    satisfied: applicable.filter((c) => c.ok).length,
    applicable: applicable.length,
    percent: applicable.length ? Math.round((applicable.filter((c) => c.ok).length / applicable.length) * 100) : 0,
  };
}

function analyzeArchitecture(rootDir, { allRel, importsByFile, sourceFiles, envUsage, hasTests, hasCI, hasLicense, godFiles }) {
  const fileSet = new Set(sourceFiles);
  const graph = buildModuleGraph(importsByFile, fileSet);
  const folders = analyzeFolders(sourceFiles);
  const readme = analyzeReadme(rootDir, allRel);
  const completeness = analyzeCompleteness(rootDir, allRel, { hasTests, envUsage, hasCI, hasLicense, graph });

  return { graph, folders, readme, completeness, godFiles };
}

module.exports = { analyzeArchitecture, extractImports };
