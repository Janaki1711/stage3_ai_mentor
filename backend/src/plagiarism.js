// Multi-factor, JPlag-inspired plagiarism and structural similarity engine.
//
// Combines JPlag's Running Karp-Rabin Greedy String Tiling (RKR-GST) on
// normalized AST token streams with 17 structural, semantic, architectural,
// database, API, CFG, data-flow, call-graph, git-history, config, and UI
// dimensions. Runs natively in Node.js with zero external runtime required.

const fs = require("fs");
const path = require("path");
const { readTextFileSync } = require("./paths");

const JSHINT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|vue|svelte|html?)$/i;
const UI_RE = /\.(?:jsx|tsx|vue|svelte|html?)$/i;
const SQL_RE = /\.(?:sql|prisma)$/i;

// ---------------------------------------------------------------------------
// Fast deterministic hashing & set math
// ---------------------------------------------------------------------------
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function jaccard(arrA, arrB) {
  if (!arrA.length || !arrB.length) return 0;
  const setA = new Set(arrA);
  const setB = new Set(arrB);
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  const union = setA.size + setB.size - inter;
  return union ? inter / union : 0;
}

function peakContainment(arrA, arrB) {
  if (!arrA.length || !arrB.length) return { inter: 0, jaccard: 0, covA: 0, covB: 0, peak: 0 };
  const setA = new Set(arrA);
  const setB = new Set(arrB);
  let inter = 0;
  for (const x of setA) if (setB.has(x)) inter++;
  return {
    inter,
    jaccard: setA.size + setB.size - inter ? inter / (setA.size + setB.size - inter) : 0,
    covA: inter / setA.size,
    covB: inter / setB.size,
    peak: Math.max(inter / setA.size, inter / setB.size),
  };
}

function commonItems(arrA, arrB, cap = 10) {
  if (!arrA || !arrB || !arrA.length || !arrB.length) return [];
  const setB = new Set(arrB);
  const out = [];
  const seen = new Set();
  for (const x of arrA) {
    if (setB.has(x) && !seen.has(x)) {
      seen.add(x);
      out.push(x);
      if (out.length >= cap) break;
    }
  }
  return out;
}

function cosineMap(mapA, mapB) {
  const keysA = Object.keys(mapA || {});
  const keysB = Object.keys(mapB || {});
  if (!keysA.length || !keysB.length) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const k of keysA) {
    const v = mapA[k] || 0;
    magA += v * v;
    if (mapB[k]) dot += v * mapB[k];
  }
  for (const k of keysB) {
    const v = mapB[k] || 0;
    magB += v * v;
  }
  return magA && magB ? dot / (Math.sqrt(magA) * Math.sqrt(magB)) : 0;
}

function shingles(items, k = 4, cap = 600) {
  const out = new Set();
  for (let i = 0; i + k <= items.length; i++) {
    out.add(hash32(items.slice(i, i + k).join("|")));
    if (out.size >= cap) break;
  }
  return [...out];
}

// Schleimer et al. Winnowing algorithm: selects minimum hash per sliding window
// with rightmost tie-breaking for deterministic fingerprint compaction.
function winnow(hashes, windowSize = 4, cap = 2500) {
  if (!hashes.length) return [];
  if (hashes.length <= windowSize) return [Math.min(...hashes)];
  const selected = [];
  let minIdx = -1;
  for (let i = 0; i <= hashes.length - windowSize; i++) {
    if (minIdx < i) {
      minIdx = i;
      for (let j = i + 1; j < i + windowSize; j++) {
        if (hashes[j] <= hashes[minIdx]) minIdx = j;
      }
      selected.push(hashes[minIdx]);
    } else {
      const right = i + windowSize - 1;
      if (hashes[right] <= hashes[minIdx]) {
        minIdx = right;
        selected.push(hashes[minIdx]);
      }
    }
    if (selected.length >= cap) break;
  }
  return [...new Set(selected)];
}

// ---------------------------------------------------------------------------
// JPlag Running Karp-Rabin Greedy String Tiling (RKR-GST)
// ---------------------------------------------------------------------------
const BASE = 131;
const MOD = 1000000007;

function rkrGst(strA, strB, minMatchLen = 12) {
  const lenA = strA.length;
  const lenB = strB.length;
  if (lenA < minMatchLen || lenB < minMatchLen) {
    return { matchedTokens: 0, tileCount: 0, similarity: 0, covA: 0, covB: 0 };
  }

  const markedA = new Uint8Array(lenA);
  const markedB = new Uint8Array(lenB);
  const tiles = [];

  let searchLen = Math.min(48, Math.floor(Math.min(lenA, lenB) / 2));
  if (searchLen < minMatchLen) searchLen = minMatchLen;

  while (searchLen >= minMatchLen) {
    // 1. Hash unmarked substrings of length searchLen in B
    const mapB = new Map();
    let pow = 1;
    for (let i = 0; i < searchLen - 1; i++) pow = (pow * BASE) % MOD;

    let h = 0;
    let unmarkedRun = 0;
    for (let i = 0; i < lenB; i++) {
      if (markedB[i]) {
        h = 0;
        unmarkedRun = 0;
        continue;
      }
      const code = strB.charCodeAt(i);
      if (unmarkedRun < searchLen) {
        h = (h * BASE + code) % MOD;
        unmarkedRun++;
        if (unmarkedRun === searchLen) {
          const start = i - searchLen + 1;
          const bucket = mapB.get(h);
          if (bucket) bucket.push(start);
          else mapB.set(h, [start]);
        }
      } else {
        const outCode = strB.charCodeAt(i - searchLen);
        h = ((h - ((outCode * pow) % MOD) + MOD) * BASE + code) % MOD;
        const start = i - searchLen + 1;
        const bucket = mapB.get(h);
        if (bucket) bucket.push(start);
        else mapB.set(h, [start]);
      }
    }

    // 2. Scan unmarked substrings of length searchLen in A and extend matches
    const candidates = [];
    if (mapB.size > 0) {
      h = 0;
      unmarkedRun = 0;
      for (let i = 0; i < lenA; i++) {
        if (markedA[i]) {
          h = 0;
          unmarkedRun = 0;
          continue;
        }
        const code = strA.charCodeAt(i);
        if (unmarkedRun < searchLen) {
          h = (h * BASE + code) % MOD;
          unmarkedRun++;
        } else {
          const outCode = strA.charCodeAt(i - searchLen);
          h = ((h - ((outCode * pow) % MOD) + MOD) * BASE + code) % MOD;
        }
        if (unmarkedRun !== searchLen) continue;
        const startA = i - searchLen + 1;
        const hitsB = mapB.get(h);
        if (!hitsB) continue;

        for (let hi = 0; hi < hitsB.length && hi < 8; hi++) {
          const startB = hitsB[hi];
          if (markedB[startB]) continue;
          // Verify exact match and extend maximally
          let k = 0;
          while (
            startA + k < lenA &&
            startB + k < lenB &&
            !markedA[startA + k] &&
            !markedB[startB + k] &&
            strA.charCodeAt(startA + k) === strB.charCodeAt(startB + k)
          ) {
            k++;
          }
          if (k >= searchLen) {
            candidates.push({ startA, startB, len: k });
          }
        }
      }
    }

    // 3. Greedily mark longest non-overlapping tiles
    candidates.sort((x, y) => y.len - x.len);
    for (const c of candidates) {
      let overlap = false;
      for (let k = 0; k < c.len; k++) {
        if (markedA[c.startA + k] || markedB[c.startB + k]) {
          overlap = true;
          break;
        }
      }
      if (overlap) continue;
      for (let k = 0; k < c.len; k++) {
        markedA[c.startA + k] = 1;
        markedB[c.startB + k] = 1;
      }
      tiles.push(c);
    }

    if (searchLen === minMatchLen) break;
    searchLen = Math.max(minMatchLen, Math.floor(searchLen / 2));
  }

  let matchedTokens = 0;
  for (const t of tiles) matchedTokens += t.len;
  const similarity = (2 * matchedTokens) / (lenA + lenB);
  return {
    matchedTokens,
    tileCount: tiles.length,
    similarity,
    covA: matchedTokens / lenA,
    covB: matchedTokens / lenB,
    tiles: tiles.slice(0, 30),
  };
}

// ---------------------------------------------------------------------------
// Factor 1, 2, 11, 12: JPlag AST Tokenization + Semantic Normalization
// ---------------------------------------------------------------------------
const TOKEN_MAP = {
  class: "C", struct: "C", interface: "C", enum: "C", trait: "C",
  function: "F", def: "F", fn: "F", func: "F", fun: "F",
  for: "L", foreach: "L",
  while: "W", do: "W",
  if: "I",
  elif: "G",
  else: "S",
  switch: "H", match: "H",
  case: "K", default: "K",
  try: "T", begin: "T",
  catch: "Z", except: "Z", rescue: "Z",
  finally: "Y", ensure: "Y",
  throw: "X", raise: "X",
  return: "R",
  break: "J", continue: "J", yield: "J", await: "J",
  new: "N",
  import: "M", from: "M", require: "M", include: "M", using: "M",
  const: "D", let: "D", var: "D", int: "D", long: "D", float: "D", double: "D", boolean: "D", bool: "D", string: "D", void: "D",
  true: "0", false: "0", null: "0", none: "0", nil: "0", undefined: "0",
  and: "U", or: "U", not: "U",
};

const SEMANTIC_MAP = {
  L: "O", W: "O", // for and while are semantically equivalent loops
  G: "I", H: "I", K: "B", // switch/case/elif map to branch primitives
};

const HIGHER_ORDER_LOOPS = new Set(["map", "forEach", "filter", "reduce", "flatMap", "some", "every", "find"]);

function tokenizeFile(lines, language) {
  let ast = "";
  let semantic = "";
  const isIndent = language === "Python" || language === "Ruby";
  const indentStack = [0];

  ast += "B";
  semantic += "B";

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "code") continue;
    const raw = lines[i].code;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (isIndent) {
      const ind = raw.length - raw.trimStart().length;
      while (indentStack.length > 1 && ind < indentStack[indentStack.length - 1]) {
        indentStack.pop();
        ast += "}";
        semantic += "}";
      }
      if (ind > indentStack[indentStack.length - 1]) {
        indentStack.push(ind);
        ast += "{";
        semantic += "{";
      }
    }

    const parts = trimmed.match(/""|===|!==|==|!=|<=|>=|=>|&&|\|\||\+\+|--|\+=|-=|\*=|\/=|[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[{}()[\].,:;+\-*/%<>!&|^~?=]/g);
    if (!parts) continue;

    for (let pi = 0; pi < parts.length; pi++) {
      const t = parts[pi];
      let ch = "";
      if (t === '""') ch = '"';
      else if (/^\d/.test(t)) ch = "0";
      else if (t === "{" || t === "}") ch = t;
      else if (t === "(" || t === ")") ch = t;
      else if (t === "[" || t === "]") ch = t;
      else if (t === "=>" || t === "->") ch = "F";
      else if (t === "==" || t === "===" || t === "!=" || t === "!==" || t === "<" || t === ">" || t === "<=" || t === ">=") ch = "Q";
      else if (t === "&&" || t === "||" || t === "!") ch = "U";
      else if (t === "=" || t === "+=" || t === "-=" || t === "*=" || t === "/=") ch = "A";
      else if (t === "+" || t === "-" || t === "*" || t === "/" || t === "%" || t === "++" || t === "--") ch = "+";
      else if (t === "?" || t === ":") ch = t === "?" ? "I" : "";
      else if (/^[A-Za-z_$]/.test(t)) {
        const low = t.toLowerCase();
        if (TOKEN_MAP[low]) {
          ch = TOKEN_MAP[low];
        } else if (parts[pi + 1] === "(") {
          ch = HIGHER_ORDER_LOOPS.has(t) ? "L" : "P"; // P = procedure/function call
        } else {
          ch = "V";
        }
      }
      if (!ch) continue;
      ast += ch;
      semantic += SEMANTIC_MAP[ch] || ch;
    }
  }

  while (isIndent && indentStack.length > 1) {
    indentStack.pop();
    ast += "}";
    semantic += "}";
  }

  ast += "E";
  semantic += "E";
  return { ast, semantic };
}

// ---------------------------------------------------------------------------
// Factor 3: Modules & Architecture
// ---------------------------------------------------------------------------
const LAYER_RE = /\b(controller|controllers|service|services|route|routes|router|model|models|schema|schemas|middleware|middlewares|component|components|page|pages|view|views|hook|hooks|util|utils|helper|helpers|repo|repository|repositories|dao|api|store|context|config)\b/i;

function extractArchitectureSignature(allRel, importsByFile) {
  const dirs = new Set();
  const layers = new Set();
  for (const rel of allRel) {
    const segs = rel.split("/").slice(0, -1);
    for (const s of segs) {
      const clean = s.toLowerCase();
      if (clean && clean !== "src" && clean !== "app" && clean !== "lib") dirs.add(clean);
      const lm = clean.match(LAYER_RE);
      if (lm) layers.add(lm[1].toLowerCase().replace(/s$/, ""));
    }
  }
  const layerEdges = new Set();
  const roleOf = (p) => {
    const m = p.match(LAYER_RE);
    return m ? m[1].toLowerCase().replace(/s$/, "") : "module";
  };
  for (const [file, info] of importsByFile) {
    const fromRole = roleOf(file);
    for (const spec of info.specs || []) {
      if (!spec.startsWith(".")) continue;
      const m = spec.match(LAYER_RE);
      const toRole = m ? m[1].toLowerCase().replace(/s$/, "") : "module";
      layerEdges.add(`${fromRole}->${toRole}`);
    }
  }
  return {
    dirs: [...dirs].slice(0, 80),
    layers: [...layers],
    layerEdges: [...layerEdges].slice(0, 80),
  };
}

// ---------------------------------------------------------------------------
// Factor 5, 8, 9, 10: Algorithm, CFG, Data Flow, Call Graph
// ---------------------------------------------------------------------------
const ALGO_PATTERNS = [
  { name: "sort", re: /\bsort\b|\bmerge\b|\bpartition\b|\bquicksort\b|\bpivot\b/i },
  { name: "search", re: /\bbinary_?search\b|\blow\b.*\bhigh\b|\bmid\b|\bbisect\b/i },
  { name: "graph", re: /\bvisited\b|\badj\b|\bbfs\b|\bdfs\b|\bqueue\b|\bstack\b|\bdijkstra\b/i },
  { name: "dp", re: /\bmemo\b|\bdp\[|\bcache\b|\btabulation\b/i },
  { name: "ml", re: /\bfit\b|\bpredict\b|\btrain\b|\bepoch\b|\bloss\b|\bgradient\b|\btensor\b|\bmodel\./i },
  { name: "crypto", re: /\bhash\b|\bhmac\b|\bcipher\b|\bencrypt\b|\bdecrypt\b|\bbcrypt\b|\bjwt\b/i },
  { name: "paginate", re: /\blimit\b.*\boffset\b|\bpage\b.*\bper_page\b|\bskip\b.*\btake\b/i },
];

function extractFunctionGraphs(fnStats, sourceFilesMap) {
  const algoSigs = new Set();
  const algoLabels = {};
  const cfgNgrams = new Set();
  const cfgLabels = {};
  const dataFlowEdges = new Set();

  // Call graph structures
  const fnNames = new Set(fnStats.map((f) => f.name));
  const outDeg = new Map();
  const inDeg = new Map();
  const rawEdges = [];

  for (const f of fnStats) {
    const internal = (f.calls || []).filter((c) => fnNames.has(c) && c !== f.name);
    outDeg.set(f.name, (outDeg.get(f.name) || 0) + internal.length);
    for (const c of internal) {
      inDeg.set(c, (inDeg.get(c) || 0) + 1);
      rawEdges.push([f.name, c]);
    }
  }

  const callEdgesNamed = new Set();
  const callEdgeMotifs = new Set();
  for (const [u, v] of rawEdges) {
    callEdgesNamed.add(`${u}->${v}`);
    callEdgeMotifs.add(`${Math.min(inDeg.get(u) || 0, 5)}:${Math.min(outDeg.get(u) || 0, 5)}->${Math.min(inDeg.get(v) || 0, 5)}:${Math.min(outDeg.get(v) || 0, 5)}`);
  }

  // Per-function CFG, Algorithm & Data Flow
  for (const f of fnStats.slice(0, 250)) {
    const text = sourceFilesMap.get(f.file);
    if (!text) continue;
    const allLines = text.split(/\r\n|\r|\n/);
    const startIdx = Math.max(0, (f.line || 1) - 1);
    const endIdx = Math.min(allLines.length - 1, (f.endLine || f.line + f.length) - 1);
    const bodyLines = allLines.slice(startIdx, endIdx + 1);
    const body = bodyLines.join("\n");

    // 8. Control Flow Graph node sequence (3-node & 4-node paths avoid noisy 2-node idioms)
    const cfgNodes = ["ENTRY"];
    for (const ln of bodyLines) {
      if (/\b(?:for|foreach)\b/.test(ln)) cfgNodes.push("FOR");
      else if (/\bwhile\b/.test(ln)) cfgNodes.push("WHILE");
      if (/\b(?:else\s+if|elif)\b/.test(ln)) cfgNodes.push("ELIF");
      else if (/\bif\b/.test(ln)) cfgNodes.push("IF");
      else if (/\belse\b/.test(ln)) cfgNodes.push("ELSE");
      if (/\b(?:switch|match)\b/.test(ln)) cfgNodes.push("SWITCH");
      if (/\bcase\b/.test(ln)) cfgNodes.push("CASE");
      if (/\btry\b/.test(ln)) cfgNodes.push("TRY");
      if (/\b(?:catch|except|rescue)\b/.test(ln)) cfgNodes.push("CATCH");
      if (/\b(?:throw|raise)\b/.test(ln)) cfgNodes.push("THROW");
      if (/\breturn\b/.test(ln)) cfgNodes.push("RET");
    }
    cfgNodes.push("EXIT");
    for (let k = 0; k + 3 <= cfgNodes.length; k++) {
      const p3 = cfgNodes.slice(k, k + 3).join("->");
      const h3 = hash32(p3);
      cfgNgrams.add(h3);
      if (!cfgLabels[h3] && Object.keys(cfgLabels).length < 150) cfgLabels[h3] = p3;
      if (k + 4 <= cfgNodes.length) {
        const p4 = cfgNodes.slice(k, k + 4).join("->");
        const h4 = hash32(p4);
        cfgNgrams.add(h4);
        if (!cfgLabels[h4] && Object.keys(cfgLabels).length < 150) cfgLabels[h4] = p4;
      }
    }

    // 5. Algorithm signature (normalized loops/branches + complexity/recursion/domain tags)
    if (f.length >= 6 || f.complexity >= 3) {
      const recursive = (f.calls || []).includes(f.name) ? 1 : 0;
      const tags = ALGO_PATTERNS.filter((p) => p.re.test(body)).map((p) => p.name);
      const normCfg = cfgNodes
        .slice(1, -1)
        .map((n) => (n === "FOR" || n === "WHILE" ? "LOOP" : n === "ELIF" ? "IF" : n))
        .slice(0, 10)
        .join("-");
      const traits = f.traits || {};
      const sig = `R${recursive}:E${traits.handlesErrors ? 1 : 0}:IO${traits.io ? 1 : 0}:CFG[${normCfg}]`;
      const ah = hash32(sig);
      algoSigs.add(ah);
      if (!algoLabels[ah] && Object.keys(algoLabels).length < 150) algoLabels[ah] = `${f.file}:${f.name}`;
      if (tags.length) {
        const th = hash32(`TAGS:${tags.join(",")}:L${Math.min(f.nesting || 0, 3)}`);
        algoSigs.add(th);
        if (!algoLabels[th] && Object.keys(algoLabels).length < 150) algoLabels[th] = `${f.file}:${f.name} (${tags.join(",")})`;
      }
    }

    // 9. Data Flow signature (3-step chains: Param -> Assign -> Call/Mutate -> Return)
    const header = bodyLines[0] || "";
    const paramMatch = header.match(/\(([^()]*)\)\s*(?:=>|:|\{|$)/) || header.match(/\(([^()]*)\)/);
    const params = new Set(
      (paramMatch ? paramMatch[1] : "")
        .split(",")
        .map((p) => p.trim().split(/[\s:=]/)[0].replace(/^[*&]+/, ""))
        .filter((p) => /^[A-Za-z_$][\w$]*$/.test(p) && p.length >= 2)
    );
    const hasAnyIdent = (expr, set) => {
      if (!set.size) return false;
      const idents = expr.match(/[A-Za-z_$][\w$]*/g);
      return idents ? idents.some((id) => set.has(id)) : false;
    };
    const assigned = new Set();
    const dfSeq = [params.size ? "PARAM" : "INIT"];
    for (const ln of bodyLines.slice(1)) {
      const assignM = ln.match(/^\s*(?:const|let|var|val|int|float|double|String)?\s*([A-Za-z_$][\w$]*)\s*[+\-*/]?=\s*(.+)/);
      if (assignM) {
        const lhs = assignM[1];
        const rhs = assignM[2];
        const usesParam = hasAnyIdent(rhs, params);
        const usesAssigned = hasAnyIdent(rhs, assigned);
        const hasCall = /[A-Za-z_$][\w$]*\s*\(/.test(rhs);
        dfSeq.push(`${usesParam ? "PARAM" : usesAssigned ? "VAR" : "LIT"}->${hasCall ? "CALL_ASSIGN" : "OP_ASSIGN"}`);
        assigned.add(lhs);
      }
      if (/\.(?:push|append|set|add|insert|update|splice)\s*\(/.test(ln)) {
        dfSeq.push("MUTATE");
      }
      const retM = ln.match(/\breturn\s+(.+)/);
      if (retM) {
        const expr = retM[1];
        const src = hasAnyIdent(expr, params) ? "PARAM" : hasAnyIdent(expr, assigned) ? "VAR" : "EXPR";
        dfSeq.push(`RET_${src}`);
      }
    }
    for (let k = 0; k + 3 <= dfSeq.length; k++) {
      dataFlowEdges.add(dfSeq.slice(k, k + 3).join("=>"));
    }
  }

  return {
    algoSigs: [...algoSigs].slice(0, 300),
    algoLabels,
    cfgNgrams: [...cfgNgrams].slice(0, 500),
    cfgLabels,
    dataFlowEdges: [...dataFlowEdges].slice(0, 300),
    callEdgesNamed: [...callEdgesNamed].slice(0, 300),
    callEdgeMotifs: [...callEdgeMotifs].slice(0, 300),
  };
}

// ---------------------------------------------------------------------------
// Factor 6: Database Structure (SQL, Prisma, Mongoose, SQLAlchemy, Django)
// ---------------------------------------------------------------------------
function extractDatabaseStructure(allFilesMap) {
  const tables = new Set();
  const columns = new Set();
  const relations = new Set();
  const tableShapes = new Set();

  for (const [rel, text] of allFilesMap) {
    const isSchemaFile = SQL_RE.test(rel) || /(?:models?|schema|entities|migrations?)\b/i.test(rel);
    if (!isSchemaFile && !/\b(?:CREATE\s+TABLE|mongoose\.Schema|models\.Model|Column\(|defineModel|sequelize\.define)\b/i.test(text)) {
      continue;
    }

    // 1. SQL DDL: CREATE TABLE name ( ... )
    const sqlRe = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?(\w+)[`"\]]?\s*\(([\s\S]*?)\);/gi;
    let m;
    while ((m = sqlRe.exec(text))) {
      const tName = m[1].toLowerCase();
      tables.add(tName);
      const body = m[2];
      const colTypes = [];
      for (const line of body.split(/,\s*\n|,/)) {
        const fk = line.match(/FOREIGN\s+KEY\s*\([^)]+\)\s*REFERENCES\s+[`"[]?(\w+)/i) || line.match(/REFERENCES\s+[`"[]?(\w+)/i);
        if (fk) relations.add(`${tName}->${fk[1].toLowerCase()}`);
        if (/^\s*(?:PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT|INDEX|KEY)\b/i.test(line)) continue;
        const col = line.trim().match(/^[`"[]?(\w+)[`"\]]?\s+(\w+)/);
        if (col) {
          const cName = col[1].toLowerCase();
          const cType = col[2].toUpperCase().slice(0, 4);
          columns.add(`${tName}.${cName}:${cType}`);
          colTypes.push(cType);
        }
      }
      if (colTypes.length) tableShapes.add(`${colTypes.length}:${colTypes.sort().join(",")}`);
    }

    // 2. Prisma models
    const prismaRe = /model\s+(\w+)\s*\{([\s\S]*?)\}/g;
    while ((m = prismaRe.exec(text))) {
      const tName = m[1].toLowerCase();
      tables.add(tName);
      const colTypes = [];
      for (const line of m[2].split(/\r?\n/)) {
        const fm = line.trim().match(/^(\w+)\s+(\w+)(\[\])?\??/);
        if (!fm || fm[1].startsWith("@@")) continue;
        columns.add(`${tName}.${fm[1].toLowerCase()}:${fm[2]}`);
        colTypes.push(fm[2]);
        if (/@relation\b/.test(line)) relations.add(`${tName}->${fm[2].toLowerCase()}`);
      }
      if (colTypes.length) tableShapes.add(`${colTypes.length}:${colTypes.sort().join(",")}`);
    }

    // 3. Mongoose / Sequelize / SQLAlchemy / Django
    const ormRe = /(?:new\s+(?:mongoose\.)?Schema|sequelize\.define)\s*\(\s*(?:["'`](\w+)["'`]\s*,\s*)?\{([\s\S]*?)\n\s*\}/g;
    while ((m = ormRe.exec(text))) {
      const tName = (m[1] || path.posix.basename(rel, path.posix.extname(rel))).toLowerCase();
      tables.add(tName);
      const fields = [...m[2].matchAll(/^\s*(\w+)\s*:/gm)].map((x) => x[1].toLowerCase());
      for (const f of fields) columns.add(`${tName}.${f}`);
      if (fields.length) tableShapes.add(`orm:${fields.length}`);
      for (const ref of m[2].matchAll(/ref\s*:\s*["'`](\w+)["'`]/g)) {
        relations.add(`${tName}->${ref[1].toLowerCase()}`);
      }
    }

    // Python Django/SQLAlchemy class Model
    const pyModelRe = /class\s+(\w+)\s*\([^)]*(?:Model|Base|db\.Model)[^)]*\)\s*:([\s\S]*?)(?=\nclass\s|\n\S|$)/g;
    while ((m = pyModelRe.exec(text))) {
      const tName = m[1].toLowerCase();
      tables.add(tName);
      const fields = [...m[2].matchAll(/^\s+(\w+)\s*=\s*(?:models|db|Column|sa)\./gm)].map((x) => x[1].toLowerCase());
      for (const f of fields) columns.add(`${tName}.${f}`);
      for (const fk of m[2].matchAll(/(?:ForeignKey|relationship)\s*\(\s*["']?(\w+)/g)) {
        relations.add(`${tName}->${fk[1].toLowerCase()}`);
      }
    }
  }

  return {
    tables: [...tables].slice(0, 100),
    columns: [...columns].slice(0, 300),
    relations: [...relations].slice(0, 100),
    tableShapes: [...tableShapes].slice(0, 100),
  };
}

// ---------------------------------------------------------------------------
// Factor 7: API Structure (Express, FastAPI, Flask, Django, Spring, Next)
// ---------------------------------------------------------------------------
function normalizeRoute(raw) {
  return String(raw || "")
    .trim()
    .replace(/\/+/g, "/")
    .replace(/:[\w]+|\{[\w]+\}|<[^>]+>/g, ":param")
    .replace(/\/$/, "") || "/";
}

function extractApiStructure(allFilesMap) {
  const endpoints = new Set();
  const pathSegments = new Set();

  for (const [rel, text] of allFilesMap) {
    // Next.js App/Pages API routes
    const nextPages = rel.match(/(?:^|\/)pages\/api\/(.+)\.[jt]sx?$/);
    if (nextPages) endpoints.add(`ANY:/api/${normalizeRoute(nextPages[1].replace(/\/index$/, ""))}`);
    const nextApp = rel.match(/(?:^|\/)app\/(api\/.+)\/route\.[jt]sx?$/);
    if (nextApp) {
      for (const hm of text.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g)) {
        endpoints.add(`${hm[1]}:/${normalizeRoute(nextApp[1])}`);
      }
    }

    // Express / Fastify / Koa / Hono
    for (const m of text.matchAll(/\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|all)\s*\(\s*["'`]([^"'`]+)["'`]/gi)) {
      const p = normalizeRoute(m[2]);
      endpoints.add(`${m[1].toUpperCase()}:${p}`);
      for (const seg of p.split("/").filter(Boolean)) pathSegments.add(seg.toLowerCase());
    }

    // Flask / FastAPI decorators
    for (const m of text.matchAll(/@(?:app|router|bp|api)\.(get|post|put|patch|delete|route)\s*\(\s*["']([^"']+)["'](?:[^)]*methods\s*=\s*\[([^\]]+)\])?/gi)) {
      const p = normalizeRoute(m[2]);
      const method = m[1].toLowerCase() === "route" ? (m[3] ? m[3].replace(/["'\s]/g, "").toUpperCase() : "GET") : m[1].toUpperCase();
      endpoints.add(`${method}:${p}`);
      for (const seg of p.split("/").filter(Boolean)) pathSegments.add(seg.toLowerCase());
    }

    // Django urls
    for (const m of text.matchAll(/\b(?:re_)?path\s*\(\s*["']([^"']+)["']/g)) {
      const p = normalizeRoute("/" + m[1].replace(/^\^|\$$/g, ""));
      endpoints.add(`ROUTE:${p}`);
      for (const seg of p.split("/").filter(Boolean)) pathSegments.add(seg.toLowerCase());
    }

    // Spring Boot
    for (const m of text.matchAll(/@(Get|Post|Put|Delete|Patch|Request)Mapping\s*\(\s*(?:value\s*=\s*)?["']([^"']+)["']/g)) {
      const p = normalizeRoute(m[2]);
      endpoints.add(`${m[1].toUpperCase()}:${p}`);
      for (const seg of p.split("/").filter(Boolean)) pathSegments.add(seg.toLowerCase());
    }
  }

  return {
    endpoints: [...endpoints].slice(0, 150),
    pathSegments: [...pathSegments].slice(0, 150),
  };
}

// ---------------------------------------------------------------------------
// Factor 13, 14, 16, 17: Naming, Comments/Docs, Config, UI/Components
// ---------------------------------------------------------------------------
const COMMON_IDENTS = new Set([
  "data", "item", "items", "list", "value", "values", "index", "count", "total", "result", "results",
  "error", "err", "req", "res", "next", "props", "state", "args", "kwargs", "self", "this", "name",
  "type", "key", "id", "user", "config", "options", "info", "temp", "tmp", "node", "line", "lines",
  "file", "path", "text", "body", "head", "length", "size", "start", "end", "main", "init", "test",
]);

function extractNamingProfile(sourceFilesMap, namingSummary) {
  const idents = new Set();
  for (const [, text] of sourceFilesMap) {
    for (const m of text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]{3,32})\b/g)) {
      const id = m[1];
      const low = id.toLowerCase();
      if (TOKEN_MAP[low] || COMMON_IDENTS.has(low)) continue;
      idents.add(low);
      if (idents.size >= 400) break;
    }
    if (idents.size >= 400) break;
  }
  const styleVec = namingSummary
    ? {
        camel: namingSummary.camelCase || 0,
        snake: namingSummary.snakeCase || 0,
        pascal: namingSummary.pascalCase || 0,
        constant: namingSummary.constants || 0,
      }
    : {};
  return { idents: [...idents], styleVec };
}

function extractCommentsAndDocs(rootDir, allRel, sourcePreprocessed) {
  const commentWords = [];
  const commentSamples = new Set();
  for (const lines of sourcePreprocessed) {
    for (const l of lines) {
      if (!l.comment) continue;
      const clean = l.comment.replace(/^[\s/*#-]+|\*\/$/g, "").trim().toLowerCase();
      if (clean.length < 18 || /(?:copyright|license|mit|apache|eslint|prettier|@ts-)/i.test(clean)) continue;
      if (commentSamples.size < 80) commentSamples.add(clean.slice(0, 80));
      for (const w of clean.match(/[a-z0-9]{3,}/g) || []) {
        commentWords.push(w);
        if (commentWords.length >= 1200) break;
      }
    }
    if (commentWords.length >= 1200) break;
  }

  const readmeWords = [];
  const readmeHeadings = [];
  const readmeFile = allRel.find((p) => /^readme(?:\.(?:md|rst|txt))?$/i.test(p));
  if (readmeFile) {
    try {
      const md = readTextFileSync(path.join(rootDir, readmeFile));
      for (const hm of md.matchAll(/^#{1,4}\s+(.+)$/gm)) {
        if (readmeHeadings.length < 30) readmeHeadings.push(hm[1].trim().slice(0, 60));
      }
      for (const w of md.toLowerCase().match(/[a-z0-9]{3,}/g) || []) {
        readmeWords.push(w);
        if (readmeWords.length >= 1000) break;
      }
    } catch {
      // ignore
    }
  }

  return {
    commentShingles: shingles(commentWords, 4, 300),
    readmeShingles: shingles(readmeWords, 4, 300),
    commentSamples: [...commentSamples],
    readmeHeadings,
  };
}

function extractConfigProfile(rootDir, allRel) {
  const envKeys = new Set();
  const dockerTokens = new Set();
  const composeServices = new Set();
  const scriptDefs = new Set();

  for (const rel of allRel) {
    const base = path.posix.basename(rel).toLowerCase();
    if (base.startsWith(".env") || base === "dockerfile" || base.startsWith("dockerfile.") || /docker-compose\.ya?ml$/.test(base) || base === "package.json") {
      let text = "";
      try {
        text = readTextFileSync(path.join(rootDir, rel));
      } catch {
        continue;
      }
      if (base.startsWith(".env")) {
        for (const m of text.matchAll(/^([A-Z][A-Z0-9_]{2,})\s*=/gm)) envKeys.add(m[1]);
      } else if (base === "dockerfile" || base.startsWith("dockerfile.")) {
        for (const m of text.matchAll(/^\s*(FROM|EXPOSE|WORKDIR|CMD|ENTRYPOINT)\s+([^\n#]+)/gim)) {
          dockerTokens.add(`${m[1].toUpperCase()}:${m[2].trim().slice(0, 40)}`);
        }
      } else if (/docker-compose\.ya?ml$/.test(base)) {
        for (const m of text.matchAll(/^\s{2}([a-zA-Z0-9_-]+):\s*$/gm)) composeServices.add(m[1]);
        for (const m of text.matchAll(/image:\s*([^\s#]+)/g)) composeServices.add(`img:${m[1]}`);
      } else if (base === "package.json" && !rel.includes("node_modules")) {
        try {
          const pkg = JSON.parse(text);
          for (const [k, v] of Object.entries(pkg.scripts || {})) {
            scriptDefs.add(`${k}:${String(v).slice(0, 40)}`);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    items: [...envKeys, ...dockerTokens, ...composeServices, ...scriptDefs].slice(0, 200),
  };
}

function extractUiStructure(allFilesMap) {
  const components = new Set();
  const hooks = new Set();
  const routes = new Set();
  const jsxSkeletons = new Set();

  for (const [rel, text] of allFilesMap) {
    if (!JSHINT_RE.test(rel)) continue;
    const isUi = UI_RE.test(rel) || /\b(?:React|useState|useEffect|createRoot|defineComponent)\b/.test(text);
    if (!isUi) continue;

    for (const m of text.matchAll(/(?:export\s+(?:default\s+)?)?(?:function|const)\s+([A-Z][A-Za-z0-9_]*)\s*(?:\(|=)/g)) {
      components.add(m[1]);
    }
    for (const m of text.matchAll(/\b(use[A-Z][A-Za-z0-9_]*)\s*\(/g)) {
      hooks.add(m[1]);
    }
    for (const m of text.matchAll(/<Route\b[^>]*\bpath\s*=\s*["']([^"']+)["']/g)) {
      routes.add(normalizeRoute(m[1]));
    }
    // Capture sequences of JSX/HTML tags as structural UI signatures
    const tags = [...text.matchAll(/<([A-Za-z][A-Za-z0-9.]*)[\s>/]/g)].map((m) => m[1]);
    if (tags.length >= 4) {
      for (const h of shingles(tags, 4, 150)) jsxSkeletons.add(h);
    }
  }

  return {
    components: [...components].slice(0, 120),
    hooks: [...hooks].slice(0, 50),
    routes: [...routes].slice(0, 80),
    jsxSkeletons: [...jsxSkeletons].slice(0, 250),
  };
}

// ---------------------------------------------------------------------------
// Factor 15: Git History Fingerprint
// ---------------------------------------------------------------------------
function extractGitSignature(authorship) {
  if (!authorship || !authorship.available) {
    return { available: false, commitHashes: [], authors: [], msgShingles: [], profile: {} };
  }
  const msgWords = [];
  for (const s of authorship.commitSubjects || []) {
    for (const w of String(s).toLowerCase().match(/[a-z0-9]{3,}/g) || []) {
      msgWords.push(w);
      if (msgWords.length >= 600) break;
    }
  }
  return {
    available: true,
    commitHashes: (authorship.commitHashes || []).slice(0, 200),
    authors: (authorship.contributors || []).map((c) => c.email || c.name.toLowerCase()).filter(Boolean).slice(0, 20),
    msgShingles: shingles(msgWords, 3, 200),
    profile: {
      commits: authorship.commitsAnalyzed || 0,
      spanDays: authorship.spanDays || 0,
      deletionPercent: authorship.churn ? authorship.churn.deletionPercent : 0,
      atomicPercent: authorship.granularity ? authorship.granularity.atomicPercent : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Full 17-Factor Profile Extraction for one Repository
// ---------------------------------------------------------------------------
function buildPlagiarismProfile({
  rootDir,
  allRel,
  fileRecords,
  boilerplateSet,
  importsByFile,
  dependencies,
  fnStats,
  naming,
  authorship,
  referenceFiles,
  exactHashes,
  structuralHashes,
}) {
  const sourceSet = new Set(
    fileRecords
      .filter((f) => f.category === "source" && !boilerplateSet.has(f.path))
      .map((f) => f.path)
  );

  const sourceFilesMap = new Map();
  const allFilesMap = new Map();
  const { preprocess } = require("./codeMetrics");
  const sourcePreprocessed = [];

  for (const f of referenceFiles || []) {
    allFilesMap.set(f.path, f.text);
    if (sourceSet.has(f.path)) sourceFilesMap.set(f.path, f.text);
  }

  // Also include SQL/Prisma/JSX/HTML/Config text files not in referenceFiles (which only has deeply analyzable files)
  for (const rel of allRel) {
    if (allFilesMap.has(rel) || boilerplateSet.has(rel)) continue;
    if (!/\.(?:sql|prisma|html?|jsx|tsx|vue|svelte|ya?ml|json)$/i.test(rel) && !/(?:^|\/)(?:Dockerfile|\.env)/i.test(rel)) continue;
    if (rel.includes("node_modules/") || rel.endsWith("package-lock.json")) continue;
    try {
      const abs = path.join(rootDir, rel);
      const stat = fs.statSync(abs);
      if (stat.size <= 512 * 1024) allFilesMap.set(rel, readTextFileSync(abs));
    } catch {
      // skip unreadable
    }
  }

  // Factors 1, 2, 11, 12: Tokenize non-boilerplate source files
  let astStream = "";
  let semanticStream = "";
  const fileAstSlices = [];
  const astNgrams = [];
  const semanticNgrams = [];
  const codeStructureBlocks = new Set();

  for (const f of fileRecords) {
    if (!sourceSet.has(f.path)) continue;
    const text = sourceFilesMap.get(f.path);
    if (!text) continue;
    const lines = preprocess(text, f.language);
    sourcePreprocessed.push(lines);

    const tok = tokenizeFile(lines, f.language);
    if (astStream.length < 12000) {
      const start = astStream.length;
      astStream += tok.ast;
      const end = Math.min(12000, astStream.length);
      if (end > start) fileAstSlices.push({ path: f.path, start, end });
    }
    if (semanticStream.length < 12000) semanticStream += tok.semantic;

    for (let i = 0; i + 6 <= tok.ast.length; i++) {
      astNgrams.push(hash32(tok.ast.slice(i, i + 6)));
    }
    for (let i = 0; i + 6 <= tok.semantic.length; i++) {
      semanticNgrams.push(hash32(tok.semantic.slice(i, i + 6)));
    }
  }

  // Factor 2: Function shape & nesting block descriptors
  for (const fn of fnStats.slice(0, 300)) {
    const lenBucket = Math.floor((fn.length || 1) / 5);
    codeStructureBlocks.add(`${lenBucket}:${fn.complexity}:${fn.nesting}:${fn.params}`);
  }

  const winnowedAst = winnow(astNgrams, 4, 2500);
  const winnowedSem = winnow(semanticNgrams, 4, 2500);

  // Factor 3: Architecture
  const archSig = extractArchitectureSignature(allRel, importsByFile);

  // Factor 4: Dependencies (declared + imported external packages)
  const depNames = new Set();
  if (dependencies && dependencies.packagesList) {
    for (const p of dependencies.packagesList) depNames.add(String(p).toLowerCase());
  }
  for (const [, info] of importsByFile) {
    for (const s of info.specs || []) {
      if (!s.startsWith(".")) {
        const pkg = s.replace(/^node:/, "").split(/[/.]/)[0].toLowerCase();
        if (pkg && pkg.length >= 2) depNames.add(pkg);
      }
    }
  }

  // Factor 5, 8, 9, 10: Algorithm, CFG, Data Flow, Call Graph
  const graphs = extractFunctionGraphs(fnStats.filter((f) => sourceSet.has(f.file)), sourceFilesMap);

  // Factor 6 & 7: Database & API
  const dbSig = extractDatabaseStructure(allFilesMap);
  const apiSig = extractApiStructure(allFilesMap);

  // Factor 13, 14, 15, 16, 17
  const namingProf = extractNamingProfile(sourceFilesMap, naming);
  const commentsDocs = extractCommentsAndDocs(rootDir, allRel, sourcePreprocessed);
  const gitSig = extractGitSignature(authorship);
  const configProf = extractConfigProfile(rootDir, allRel);
  const uiProf = extractUiStructure(allFilesMap);

  return {
    version: 3,
    languages: [...new Set(fileRecords.filter((f) => sourceSet.has(f.path) && f.language).map((f) => f.language))],
    astStream: astStream.slice(0, 12000),
    semanticStream: semanticStream.slice(0, 12000),
    fileAstSlices,
    winnowAst: winnowedAst,
    winnowSem: winnowedSem,
    exactHashes: (exactHashes || []).slice(0, 3000),
    structuralHashes: (structuralHashes || []).slice(0, 3000),
    codeStructure: [...codeStructureBlocks].slice(0, 300),
    architecture: archSig,
    dependencies: [...depNames].slice(0, 150),
    algorithms: graphs.algoSigs,
    algoLabels: graphs.algoLabels,
    database: dbSig,
    api: apiSig,
    cfg: graphs.cfgNgrams,
    cfgLabels: graphs.cfgLabels,
    dataFlow: graphs.dataFlowEdges,
    callGraph: {
      named: graphs.callEdgesNamed,
      motifs: graphs.callEdgeMotifs,
    },
    naming: namingProf,
    comments: commentsDocs,
    git: gitSig,
    config: configProf.items,
    ui: uiProf,
  };
}

// Summarize what this repo contains for the 17 factors (used in UI even before comparison)
function summarizeProfile(p) {
  return {
    astTokens: p.astStream ? p.astStream.length : 0,
    winnowHashes: (p.winnowAst || []).length,
    architectureLayers: (p.architecture && p.architecture.layers) || [],
    dependenciesCount: (p.dependencies || []).length,
    algorithmFunctions: (p.algorithms || []).length,
    dbTables: (p.database && p.database.tables) || [],
    apiEndpoints: (p.api && p.api.endpoints) || [],
    cfgTransitions: (p.cfg || []).length,
    dataFlowEdges: (p.dataFlow || []).length,
    callGraphEdges: (p.callGraph && p.callGraph.named ? p.callGraph.named.length : 0),
    namingIdents: (p.naming && p.naming.idents ? p.naming.idents.length : 0),
    commentShingles: (p.comments && p.comments.commentShingles ? p.comments.commentShingles.length : 0),
    gitCommitsHashed: (p.git && p.git.commitHashes ? p.git.commitHashes.length : 0),
    configItems: (p.config || []).length,
    uiComponents: (p.ui && p.ui.components ? p.ui.components.length : 0),
    uiRoutes: (p.ui && p.ui.routes ? p.ui.routes.length : 0),
  };
}

// ---------------------------------------------------------------------------
// Pairwise 17-Factor Comparison (Repo A vs Repo B)
// ---------------------------------------------------------------------------
const pct100 = (v) => Math.round(Math.max(0, Math.min(1, v)) * 1000) / 10;

function mapTilesToFiles(tiles, slicesA = [], slicesB = []) {
  if (!tiles || !tiles.length || !slicesA.length) return [];
  const findSlice = (slices, pos) => slices.find((s) => pos >= s.start && pos < s.end);
  const pairTokens = new Map();
  for (const t of tiles) {
    const tEndA = t.startA + t.len;
    for (const sA of slicesA) {
      const ovStart = Math.max(t.startA, sA.start);
      const ovEnd = Math.min(tEndA, sA.end);
      if (ovEnd <= ovStart) continue;
      const offsetB = t.startB + (ovStart - t.startA);
      const sB = slicesB.length ? findSlice(slicesB, offsetB) : null;
      const key = sB ? `${sA.path} ↔ ${sB.path}` : sA.path;
      pairTokens.set(key, (pairTokens.get(key) || 0) + (ovEnd - ovStart));
    }
  }
  return [...pairTokens.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 12)
    .map(([pair, tokens]) => `${pair} (${tokens} tok)`);
}

function compareProfiles(a, b) {
  const factors = [];
  const push = (id, key, name, priority, applicable, score, detail, evidence = []) => {
    factors.push({ id, key, name, priority, applicable, score: applicable ? pct100(score) : null, detail, evidence });
  };

  // 1. AST Structure (JPlag RKR-GST on AST tokens + Winnowing)
  const astApplicable = (a.astStream || "").length >= 25 && (b.astStream || "").length >= 25;
  const gstAst = astApplicable ? rkrGst(a.astStream, b.astStream, 12) : { similarity: 0, matchedTokens: 0, tileCount: 0, covA: 0, covB: 0, tiles: [] };
  const astWin = peakContainment(a.winnowAst || [], b.winnowAst || []);
  const astScore = Math.max(gstAst.similarity, gstAst.covA * 0.85, gstAst.covB * 0.85, astWin.jaccard);
  const matchedFilePairs = mapTilesToFiles(gstAst.tiles, a.fileAstSlices, b.fileAstSlices);
  push(1, "ast", "AST structure (JPlag RKR-GST)", 5, astApplicable, astScore,
    astApplicable ? `${gstAst.tileCount} matched AST tiles (${gstAst.matchedTokens} tokens)` : "Not enough AST tokens",
    matchedFilePairs);

  // 2. Code Structure (Structural 6-line overlap + function block shapes)
  const structApplicable = (a.structuralHashes || []).length >= 5 && (b.structuralHashes || []).length >= 5;
  const structOv = peakContainment(a.structuralHashes || [], b.structuralHashes || []);
  const blockOv = peakContainment(a.codeStructure || [], b.codeStructure || []);
  const codeStructScore = structApplicable ? Math.max(structOv.peak, structOv.jaccard * 0.7 + blockOv.jaccard * 0.3) : blockOv.jaccard;
  push(2, "codeStructure", "Code structure", 5, structApplicable || (a.codeStructure || []).length >= 3, codeStructScore,
    `${structOv.inter} structural line blocks, ${blockOv.inter} matching function shapes`,
    matchedFilePairs.slice(0, 6));

  // 3. Modules / Architecture
  const archA = a.architecture || { dirs: [], layers: [], layerEdges: [] };
  const archB = b.architecture || { dirs: [], layers: [], layerEdges: [] };
  const archApp = archA.dirs.length + archA.layers.length > 0 && archB.dirs.length + archB.layers.length > 0;
  const dirJ = jaccard(archA.dirs, archB.dirs);
  const layJ = jaccard(archA.layers, archB.layers);
  const edgeJ = jaccard(archA.layerEdges, archB.layerEdges);
  const archScore = archA.layerEdges.length && archB.layerEdges.length ? dirJ * 0.4 + layJ * 0.3 + edgeJ * 0.3 : dirJ * 0.55 + layJ * 0.45;
  const archEvidence = [
    ...commonItems(archA.layers, archB.layers, 5).map((l) => `layer:${l}`),
    ...commonItems(archA.dirs, archB.dirs, 6).map((d) => `dir:${d}`),
    ...commonItems(archA.layerEdges, archB.layerEdges, 4),
  ];
  push(3, "architecture", "Modules / architecture", 5, archApp, archScore,
    `Dirs ${(dirJ * 100).toFixed(0)}%, layers ${(layJ * 100).toFixed(0)}%`,
    archEvidence);

  // 4. Dependencies
  const depApp = (a.dependencies || []).length >= 2 && (b.dependencies || []).length >= 2;
  const depOv = peakContainment(a.dependencies || [], b.dependencies || []);
  push(4, "dependencies", "Dependencies", 4, depApp, depOv.jaccard,
    `${depOv.inter} shared packages (${(depOv.jaccard * 100).toFixed(0)}% Jaccard)`,
    commonItems(a.dependencies, b.dependencies, 12));

  // 5. Algorithm Similarity
  const algApp = (a.algorithms || []).length >= 2 && (b.algorithms || []).length >= 2;
  const algOv = peakContainment(a.algorithms || [], b.algorithms || []);
  const algScore = algOv.jaccard * 0.65 + Math.min(algOv.covA || 0, algOv.covB || 0) * 0.35;
  const algMatches = commonItems(a.algorithms, b.algorithms, 8).map((h) => {
    const la = a.algoLabels && a.algoLabels[h];
    const lb = b.algoLabels && b.algoLabels[h];
    if (la && lb) return `${la} ↔ ${lb}`;
    return la || lb || String(h);
  });
  push(5, "algorithm", "Algorithm similarity", 5, algApp, algScore,
    algApp ? `${algOv.inter} matching algorithmic function signatures` : "Too few non-trivial functions",
    algMatches);

  // 6. Database Structure
  const dbA = a.database || { tables: [], columns: [], relations: [], tableShapes: [] };
  const dbB = b.database || { tables: [], columns: [], relations: [], tableShapes: [] };
  const dbApp = dbA.tables.length > 0 && dbB.tables.length > 0;
  const dbScore = dbApp
    ? Math.max(jaccard(dbA.columns, dbB.columns), jaccard(dbA.tables, dbB.tables) * 0.5 + jaccard(dbA.tableShapes, dbB.tableShapes) * 0.5)
    : 0;
  const dbEvidence = dbApp
    ? [
        ...commonItems(dbA.tables, dbB.tables, 5).map((t) => `table:${t}`),
        ...commonItems(dbA.columns, dbB.columns, 6),
        ...commonItems(dbA.relations, dbB.relations, 4),
      ]
    : [];
  push(6, "database", "Database structure", 5, dbApp, dbScore,
    dbApp ? `${peakContainment(dbA.tables, dbB.tables).inter} shared tables, ${peakContainment(dbA.columns, dbB.columns).inter} shared columns` : "No DB schemas in both",
    dbEvidence);

  // 7. API Structure
  const apiA = a.api || { endpoints: [], pathSegments: [] };
  const apiB = b.api || { endpoints: [], pathSegments: [] };
  const apiApp = apiA.endpoints.length > 0 && apiB.endpoints.length > 0;
  const epOv = peakContainment(apiA.endpoints, apiB.endpoints);
  const segOv = jaccard(apiA.pathSegments, apiB.pathSegments);
  const apiScore = apiApp ? Math.max(epOv.jaccard, epOv.peak * 0.75 + segOv * 0.25) : 0;
  push(7, "api", "API structure", 5, apiApp, apiScore,
    apiApp ? `${epOv.inter} identical route signatures` : "No API endpoints in both",
    commonItems(apiA.endpoints, apiB.endpoints, 12));

  // 8. Control Flow Graph (CFG)
  const cfgApp = (a.cfg || []).length >= 5 && (b.cfg || []).length >= 5;
  const cfgOv = peakContainment(a.cfg || [], b.cfg || []);
  const cfgScore = cfgOv.jaccard * 0.7 + Math.min(cfgOv.covA || 0, cfgOv.covB || 0) * 0.3;
  const cfgEvidence = commonItems(a.cfg, b.cfg, 8)
    .map((h) => (a.cfgLabels && a.cfgLabels[h]) || (b.cfgLabels && b.cfgLabels[h]))
    .filter(Boolean);
  push(8, "cfg", "Control Flow Graph (CFG)", 5, cfgApp, cfgScore,
    cfgApp ? `${cfgOv.inter} shared CFG execution path transitions` : "Not enough CFG paths",
    cfgEvidence);

  // 9. Data Flow
  const dfApp = (a.dataFlow || []).length >= 3 && (b.dataFlow || []).length >= 3;
  const dfOv = peakContainment(a.dataFlow || [], b.dataFlow || []);
  const dfScore = dfOv.jaccard * 0.7 + Math.min(dfOv.covA || 0, dfOv.covB || 0) * 0.3;
  push(9, "dataFlow", "Data Flow", 4, dfApp, dfScore,
    dfApp ? `${dfOv.inter} matching data-flow patterns` : "Not enough data-flow edges",
    commonItems(a.dataFlow, b.dataFlow, 6));

  // 10. Call Graph
  const cgA = a.callGraph || { named: [], motifs: [] };
  const cgB = b.callGraph || { named: [], motifs: [] };
  const cgApp = (cgA.named.length + cgA.motifs.length) >= 2 && (cgB.named.length + cgB.motifs.length) >= 2;
  const cgNamed = jaccard(cgA.named, cgB.named);
  const cgMotif = jaccard(cgA.motifs, cgB.motifs);
  const cgScore = cgApp ? Math.max(cgNamed, cgNamed * 0.5 + cgMotif * 0.5) : 0;
  push(10, "callGraph", "Call Graph", 5, cgApp, cgScore,
    cgApp ? `Named edges ${(cgNamed * 100).toFixed(0)}%, topology ${(cgMotif * 100).toFixed(0)}%` : "Too few internal calls",
    commonItems(cgA.named, cgB.named, 10));

  // 11. Semantic Similarity (Equivalent loops/branches via RKR-GST + Winnow)
  const semApp = (a.semanticStream || "").length >= 25 && (b.semanticStream || "").length >= 25;
  const gstSem = semApp ? rkrGst(a.semanticStream, b.semanticStream, 12) : { similarity: 0, covA: 0, covB: 0, tiles: [] };
  const semWin = peakContainment(a.winnowSem || [], b.winnowSem || []);
  const semScore = Math.max(gstSem.similarity, semWin.jaccard);
  push(11, "semantic", "Semantic similarity", 4, semApp, semScore,
    semApp ? `Idiom-normalized RKR-GST ${(gstSem.similarity * 100).toFixed(1)}%` : "Not enough code",
    matchedFilePairs.slice(0, 6));

  // 12. Code Fingerprints (Winnowing + Exact 6-line blocks)
  const fpApp = (a.exactHashes || []).length >= 5 && (b.exactHashes || []).length >= 5;
  const exOv = peakContainment(a.exactHashes || [], b.exactHashes || []);
  const fpScore = Math.max(exOv.peak, astWin.jaccard);
  push(12, "fingerprints", "Code fingerprints (Winnowing)", 4, fpApp || astApplicable, fpScore,
    `${exOv.inter} exact code blocks, ${astWin.inter} winnowed token n-grams`,
    matchedFilePairs.slice(0, 6));

  // 13. Naming Patterns
  const namA = a.naming || { idents: [], styleVec: {} };
  const namB = b.naming || { idents: [], styleVec: {} };
  const namApp = namA.idents.length >= 5 && namB.idents.length >= 5;
  const idOv = peakContainment(namA.idents, namB.idents);
  const styleCos = cosineMap(namA.styleVec, namB.styleVec);
  const namScore = namApp ? idOv.jaccard * 0.75 + styleCos * 0.25 : 0;
  push(13, "naming", "Naming patterns", 3, namApp, namScore,
    `${idOv.inter} shared distinctive identifiers`,
    commonItems(namA.idents, namB.idents, 14));

  // 14. Comments / Documentation
  const comA = a.comments || { commentShingles: [], readmeShingles: [], commentSamples: [], readmeHeadings: [] };
  const comB = b.comments || { commentShingles: [], readmeShingles: [], commentSamples: [], readmeHeadings: [] };
  const comApp = (comA.commentShingles.length + comA.readmeShingles.length) >= 4 && (comB.commentShingles.length + comB.readmeShingles.length) >= 4;
  const comOv = Math.max(jaccard(comA.commentShingles, comB.commentShingles), jaccard(comA.readmeShingles, comB.readmeShingles));
  const comEvidence = [
    ...commonItems(comA.readmeHeadings, comB.readmeHeadings, 5).map((h) => `README: ${h}`),
    ...commonItems(comA.commentSamples, comB.commentSamples, 4).map((c) => `"${c}"`),
  ];
  push(14, "comments", "Comments / documentation", 2, comApp, comOv,
    comApp ? `${peakContainment(comA.commentShingles, comB.commentShingles).inter} comment, ${peakContainment(comA.readmeShingles, comB.readmeShingles).inter} README shingles` : "Too few comments/README",
    comEvidence);

  // 15. Git History (Shared commit SHAs, authors, message shingles)
  const gitA = a.git || { available: false };
  const gitB = b.git || { available: false };
  const gitApp = Boolean(gitA.available && gitB.available);
  let gitScore = 0;
  let gitDetail = "Git history unavailable";
  let gitEvidence = [];
  if (gitApp) {
    const shaOv = peakContainment(gitA.commitHashes || [], gitB.commitHashes || []);
    const authOv = jaccard(gitA.authors || [], gitB.authors || []);
    const msgOv = jaccard(gitA.msgShingles || [], gitB.msgShingles || []);
    gitScore = shaOv.inter > 0 ? Math.max(0.75, shaOv.peak) : Math.max(authOv * 0.7 + msgOv * 0.3, msgOv);
    gitDetail = shaOv.inter > 0
      ? `${shaOv.inter} IDENTICAL commit SHA(s) shared!`
      : `${peakContainment(gitA.authors || [], gitB.authors || []).inter} shared author(s), msg overlap ${(msgOv * 100).toFixed(0)}%`;
    gitEvidence = [
      ...commonItems(gitA.authors, gitB.authors, 4).map((au) => `author:${au}`),
      ...commonItems(gitA.commitHashes, gitB.commitHashes, 6).map((s) => `sha:${s.slice(0, 7)}`),
    ];
  }
  push(15, "gitHistory", "Git history", 4, gitApp, gitScore, gitDetail, gitEvidence);

  // 16. Configuration Similarity
  const cfgFilesApp = (a.config || []).length >= 2 && (b.config || []).length >= 2;
  const cfgFileOv = peakContainment(a.config || [], b.config || []);
  push(16, "config", "Configuration similarity", 3, cfgFilesApp, cfgFileOv.jaccard,
    cfgFilesApp ? `${cfgFileOv.inter} matching config/env/Docker/script entries` : "No shared config files",
    commonItems(a.config, b.config, 10));

  // 17. UI / Component Structure
  const uiA = a.ui || { components: [], hooks: [], routes: [], jsxSkeletons: [] };
  const uiB = b.ui || { components: [], hooks: [], routes: [], jsxSkeletons: [] };
  const uiApp = (uiA.components.length + uiA.hooks.length + uiA.routes.length > 0 && uiB.components.length + uiB.hooks.length + uiB.routes.length > 0) ||
    (uiA.jsxSkeletons.length >= 4 && uiB.jsxSkeletons.length >= 4 && uiA.components.length > 0 && uiB.components.length > 0);
  const uiScore = uiApp
    ? jaccard(uiA.jsxSkeletons, uiB.jsxSkeletons) * 0.45 +
      jaccard(uiA.components, uiB.components) * 0.25 +
      jaccard(uiA.hooks, uiB.hooks) * 0.15 +
      jaccard(uiA.routes, uiB.routes) * 0.15
    : 0;
  const uiEvidence = uiApp
    ? [
        ...commonItems(uiA.components, uiB.components, 6),
        ...commonItems(uiA.hooks, uiB.hooks, 4),
        ...commonItems(uiA.routes, uiB.routes, 4),
      ]
    : [];
  push(17, "ui", "UI / component structure", 4, uiApp, uiScore,
    uiApp ? `${peakContainment(uiA.components, uiB.components).inter} components, ${peakContainment(uiA.jsxSkeletons, uiB.jsxSkeletons).inter} JSX tree patterns` : "No UI components in both",
    uiEvidence);

  // Weighted composite plagiarism score across applicable factors
  let wSum = 0;
  let scoreSum = 0;
  for (const f of factors) {
    if (!f.applicable || f.score === null) continue;
    wSum += f.priority;
    scoreSum += f.score * f.priority;
  }
  const weightedScore = wSum ? Math.round((scoreSum / wSum) * 10) / 10 : 0;

  // Peak critical-factor signal (e.g. JPlag AST or shared Git commits)
  const criticalMax = Math.max(
    factors[0].score || 0, // AST
    factors[4].score || 0, // Algorithm
    factors[7].score || 0, // CFG
    factors[10].score || 0, // Semantic
    factors[14].score || 0 // Git history
  );
  let overallPlagiarismScore = Math.round(Math.max(weightedScore, criticalMax * 0.85) * 10) / 10;

  // Prevent false positives across completely unrelated programming languages
  // (e.g. a C++ shell vs a JS web server matching only generic `if/return` CFG paths)
  const langsA = a.languages || [];
  const langsB = b.languages || [];
  const shareLanguage = !langsA.length || !langsB.length || langsA.some((l) => langsB.includes(l));
  const hasRealSignal = gstAst.similarity >= 0.15 || exOv.inter >= 5 || (factors[14].score || 0) >= 50;
  if (!shareLanguage && !hasRealSignal) {
    overallPlagiarismScore = Math.min(overallPlagiarismScore, Math.round(weightedScore * 10) / 10, 10);
  }

  return {
    overallPlagiarismScore,
    weightedScore,
    jplagScore: pct100(gstAst.similarity),
    jplagMatchedTiles: gstAst.tileCount,
    jplagMatchedTokens: gstAst.matchedTokens,
    matchedFilePairs,
    factors,
  };
}

module.exports = {
  buildPlagiarismProfile,
  summarizeProfile,
  compareProfiles,
  rkrGst,
  winnow,
  tokenizeFile,
};
