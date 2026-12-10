// Exact, countable facts about a repository's code (endpoints, classes),
// read from the full source files at analysis time. Gemini questions such as
// "how many endpoints does the backend expose?" are checked against these, so
// the answer key never depends on the LLM guessing a number.

const path = require("path");
const { readTextFileSync, isGeneratedPath } = require("./paths");

const MAX_FILE_CHARS = 400000;
const MAX_ITEMS = 300;

// Each pattern yields [method, route]; method "ANY" when the framework does not say.
const ENDPOINT_PATTERNS = [
  // Flask / FastAPI / Bottle / Sanic: @app.get("/x"), @router.post("/x"), @app.route("/x")
  // (decorators start a line, which skips route-like text inside strings)
  { re: /^[ \t]*@(?:\w+)\.(get|post|put|patch|delete|route|websocket|api_route)\(\s*["']([^"']*)["']/gim, m: 1, r: 2, only: /\.py$/i },
  // Express / Koa / Hono / Fastify: app.get("/x", ...), router.post('/x')
  // ("api." is left out: frontend HTTP clients are often named api and api.get() is a call, not a route)
  { re: /\b(?:app|router|server|routes?)\.(get|post|put|patch|delete|all)\(\s*["'`]([^"'`]*)["'`]/gi, m: 1, r: 2, only: /\.(m?[jt]sx?|cjs)$/i },
  // Spring: @GetMapping("/x"), @RequestMapping(value = "/x")
  { re: /@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:(?:value|path)\s*=\s*)?\{?\s*["']([^"']*)["']/g, m: 1, r: 2, only: /\.(java|kt)$/i },
  // Django: path("x/", view)
  { re: /\b(?:re_)?path\(\s*r?["']([^"']*)["']\s*,/g, m: 0, r: 1, only: /urls\.py$/i },
  // Crow (C++): CROW_ROUTE(app, "/x")
  { re: /CROW_ROUTE\(\s*\w+\s*,\s*"([^"]*)"\s*\)(?:\s*\.methods\(\s*([^)]*)\))?/g, m: 2, r: 1, crow: true, only: /\.(cc|cpp|cxx|hpp|h)$/i },
  // cpp-httplib: svr.Get("/x", ...)
  { re: /\b\w+\.(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)"/g, m: 1, r: 2, only: /\.(c|cc|cpp|cxx|hpp|h)$/i },
  // Go net/http and gin/echo/chi: http.HandleFunc("/x"), r.GET("/x")
  { re: /\bhttp\.HandleFunc\(\s*"([^"]*)"/g, m: 0, r: 1, only: /\.go$/i },
  { re: /\b\w+\.(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]*)"/g, m: 1, r: 2, only: /\.go$/i },
  // ASP.NET minimal APIs: app.MapGet("/x")
  { re: /\bapp\.Map(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)"/g, m: 1, r: 2, only: /\.cs$/i },
];

const CLASS_RE = /^[ \t]*(?:export\s+)?(?:default\s+)?(?:public\s+|private\s+|protected\s+|abstract\s+|final\s+|static\s+|sealed\s+|data\s+)*(class|interface|struct|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/gm;

function lineOf(text, index) {
  let n = 1;
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function crowMethod(raw) {
  if (!raw) return "GET";
  const ms = String(raw).match(/"(\w+)"_method|HTTPMethod::(\w+)/gi) || [];
  const names = ms.map((x) => x.replace(/"_method|"/g, "").replace(/HTTPMethod::/i, "").toUpperCase());
  return names.length ? names.join("|") : "GET";
}

// ---------------------------------------------------------------------------
// Database: tables / models and the queries that touch them
// ---------------------------------------------------------------------------
const SCHEMA_PATTERNS = [
  // SQL DDL (in .sql files or SQL strings inside code)
  { re: /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?(\w+)[`"\]]?/gi, via: "SQL" },
  // Prisma
  { re: /^model\s+(\w+)\s*\{/gm, via: "Prisma", only: /\.prisma$/i },
  // SQLAlchemy / Django / Peewee / Tortoise models
  { re: /^class\s+(\w+)\s*\(\s*(?:db\.Model|models\.Model|Base|Model|SQLModel)\b/gm, via: "ORM model", only: /\.py$/i },
  { re: /__tablename__\s*=\s*["'](\w+)["']/g, via: "SQLAlchemy", only: /\.py$/i },
  // Mongoose / Sequelize / Knex
  { re: /mongoose\.model\s*(?:<[^>]*>)?\s*\(\s*["'`](\w+)["'`]/g, via: "Mongoose", only: /\.(m?[jt]sx?|cjs)$/i },
  { re: /\bmodel\s*(?:<[^>]*>)?\s*\(\s*["'`](\w+)["'`]\s*,\s*\w*[Ss]chema/g, via: "Mongoose", only: /\.(m?[jt]sx?|cjs)$/i },
  { re: /sequelize\.define\s*\(\s*["'`](\w+)["'`]/g, via: "Sequelize", only: /\.(m?[jt]sx?|cjs)$/i },
  { re: /\.createTable\s*\(\s*["'`](\w+)["'`]/g, via: "Knex", only: /\.(m?[jt]sx?|cjs)$/i },
  // JPA / Hibernate
  { re: /@Table\s*\(\s*name\s*=\s*"(\w+)"/g, via: "JPA", only: /\.(java|kt)$/i },
  { re: /@Entity[\s\S]{0,200}?\bclass\s+(\w+)/g, via: "JPA entity", only: /\.(java|kt)$/i },
  // Firebase / Firestore collections
  { re: /\bcollection\s*\(\s*(?:\w+\s*,\s*)?["'`](\w+)["'`]/g, via: "Collection", only: /\.(m?[jt]sx?|cjs|py)$/i },
];

// .sql files: any case. Inside code: upper-case SQL in a string literal (avoids prose like "update the list").
const QUERY_RE_SQL = /\b(SELECT\b[^;]{1,200}?\bFROM|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"[]?(\w+)[`"\]]?/gi;
const QUERY_RE_CODE = /\b(SELECT\b[^;"'`]{1,200}?\bFROM|INSERT\s+(?:OR\s+[A-Z]+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+[`"[]?(\w+)[`"\]]?/g;
const BUILDER_RE = /\.(?:table|from)\(\s*["'`](\w+)["'`]\s*\)\s*\.\s*(select|insert|upsert|update|delete)\b/gi;
const SQL_KEYWORDS = new Set(["set", "where", "select", "values", "the", "a", "an", "table", "if", "into", "from", "join", "only", "and", "or", "not", "this", "that"]);

function scanDatabase(relPath, text, out, isComment) {
  for (const p of SCHEMA_PATTERNS) {
    if (p.only && !p.only.test(relPath)) continue;
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text)) && out.tables.length < MAX_ITEMS) {
      if (isComment(m.index)) continue;
      const name = m[1];
      const key = name.toLowerCase();
      const entry = { name, via: p.via, file: relPath, line: lineOf(text, m.index) };
      if (out.tableSeen.has(key)) {
        // A real definition (DDL / model) beats a table first seen in a query.
        const i = out.tables.findIndex((t) => t.name.toLowerCase() === key && t.via === "query builder");
        if (i !== -1) out.tables[i] = entry;
        continue;
      }
      out.tableSeen.add(key);
      out.tables.push(entry);
    }
  }
  // SQL queries only in SQL files or inside string literals of code (the verb must follow a quote / SQL file).
  const isSql = /\.sql$/i.test(relPath);
  const QUERY_RE = isSql ? QUERY_RE_SQL : QUERY_RE_CODE;
  QUERY_RE.lastIndex = 0;
  let q;
  while ((q = QUERY_RE.exec(text)) && out.queries.length < MAX_ITEMS) {
    if (isComment(q.index)) continue;
    const verb = q[1].trim().split(/\s+/)[0].toUpperCase();
    const table = q[2];
    if (SQL_KEYWORDS.has(table.toLowerCase()) || /^\d/.test(table)) continue;
    if (!isSql) {
      // Must look like SQL inside a string: an opening quote shortly before the verb on the same line.
      const lineStart = text.lastIndexOf("\n", q.index) + 1;
      const before = text.slice(Math.max(lineStart, q.index - 120), q.index);
      const quotes = (before.match(/["'`]/g) || []).length;
      const inString = quotes % 2 === 1 || /^\s*(?:["'`]|f["']|r["'])?\s*$/.test(text.slice(lineStart, q.index));
      if (!inString) continue;
      if (verb === "UPDATE" && !/\bSET\b/.test(text.slice(q.index, q.index + 300))) continue;
    }
    out.queries.push({ verb, table, file: relPath, line: lineOf(text, q.index) });
  }
  // Query builders: supabase.table("x").select(...), supabase.from("x").insert(...), knex("x").where(...)
  if (/\.(m?[jt]sx?|cjs|py|dart)$/i.test(relPath)) {
    BUILDER_RE.lastIndex = 0;
    let b;
    while ((b = BUILDER_RE.exec(text)) && out.queries.length < MAX_ITEMS) {
      if (isComment(b.index)) continue;
      const table = b[1];
      const verb = { select: "SELECT", insert: "INSERT", upsert: "UPSERT", update: "UPDATE", delete: "DELETE" }[b[2].toLowerCase()];
      out.queries.push({ verb, table, file: relPath, line: lineOf(text, b.index) });
      if (!out.tableSeen.has(table.toLowerCase())) {
        out.tableSeen.add(table.toLowerCase());
        out.tables.push({ name: table, via: "query builder", file: relPath, line: lineOf(text, b.index) });
      }
    }
  }
}

function scanFile(relPath, text, out) {
  const isComment = (idx) => {
    const lineStart = text.lastIndexOf("\n", idx) + 1;
    const prefix = text.slice(lineStart, idx).trim();
    return prefix.startsWith("//") || prefix.startsWith("#") || prefix.startsWith("*") || prefix.startsWith("--");
  };
  if (out.tables) scanDatabase(relPath, text, out, isComment);
  if (/\.(sql|prisma)$/i.test(relPath)) return;
  for (const p of ENDPOINT_PATTERNS) {
    if (p.only && !p.only.test(relPath)) continue;
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(text)) && out.endpoints.length < MAX_ITEMS) {
      if (isComment(m.index)) continue;
      const route = m[p.r] || "/";
      let method = p.crow ? crowMethod(m[p.m]) : p.m ? String(m[p.m]).toUpperCase() : "ANY";
      if (method === "ROUTE" || method === "REQUEST" || method === "API_ROUTE") method = "ANY";
      const key = `${method} ${route} ${relPath}`;
      if (out.seen.has(key)) continue;
      out.seen.add(key);
      out.endpoints.push({ method, route, file: relPath, line: lineOf(text, m.index) });
    }
  }
  CLASS_RE.lastIndex = 0;
  let c;
  while ((c = CLASS_RE.exec(text)) && out.classes.length < MAX_ITEMS) {
    if (isComment(c.index)) continue;
    out.classes.push({ kind: c[1], name: c[2], file: relPath, line: lineOf(text, c.index) });
  }
}

/** Scan every source/script file of a cloned repo. */
function extractCodeFacts(rootDir, fileRecords) {
  const out = { endpoints: [], classes: [], seen: new Set(), tables: [], tableSeen: new Set(), queries: [] };
  let filesScanned = 0;
  for (const f of fileRecords || []) {
    const schemaFile = /\.(sql|prisma)$/i.test(f.path);
    if (!(f.category === "source" || f.category === "scripts" || schemaFile) || f.isTest || (!schemaFile && isGeneratedPath(f.path))) continue;
    let text;
    try {
      text = readTextFileSync(path.join(rootDir, f.path));
    } catch {
      continue;
    }
    if (!text || text.length > MAX_FILE_CHARS) continue;
    filesScanned++;
    scanFile(f.path, text, out);
  }
  return finalize(out, { filesScanned, exact: true });
}

/** Same scan over stored chunks, for reports analyzed before codeFacts existed (a lower bound). */
function extractCodeFactsFromChunks(chunks) {
  const out = { endpoints: [], classes: [], seen: new Set(), tables: [], tableSeen: new Set(), queries: [] };
  const files = new Set();
  for (const c of chunks || []) {
    if (!c.code || c.kind === "docs" || isGeneratedPath(c.file || "")) continue;
    files.add(c.file);
    const before = { e: out.endpoints.length, c: out.classes.length, t: out.tables.length, q: out.queries.length };
    scanFile(c.file, c.code, out);
    // Lines found inside a chunk are relative to it: shift them to file lines.
    const shift = (c.startLine || 1) - 1;
    for (const [list, from] of [[out.endpoints, before.e], [out.classes, before.c], [out.tables, before.t], [out.queries, before.q]]) {
      for (let i = from; i < list.length; i++) list[i].line += shift;
    }
  }
  // Overlapping chunks can repeat a class: keep one per name+file.
  const seenCls = new Set();
  out.classes = out.classes.filter((k) => {
    const key = `${k.name} ${k.file}`;
    if (seenCls.has(key)) return false;
    seenCls.add(key);
    return true;
  });
  return finalize(out, { filesScanned: files.size, exact: false });
}

function finalize(out, meta) {
  const byKind = {};
  for (const c of out.classes) byKind[c.kind] = (byKind[c.kind] || 0) + 1;
  return {
    exact: meta.exact,
    filesScanned: meta.filesScanned,
    endpointCount: out.endpoints.length,
    endpoints: out.endpoints,
    classCount: out.classes.length,
    classKinds: byKind,
    classes: out.classes,
    tableCount: (out.tables || []).length,
    tables: out.tables || [],
    queryCount: (out.queries || []).length,
    queries: out.queries || [],
  };
}

module.exports = { extractCodeFacts, extractCodeFactsFromChunks };
