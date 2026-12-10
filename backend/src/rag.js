// Offline Hybrid RAG + Cross-Encoder Reranker combining lexical/symbol
// matching, all-MiniLM-L6-v2 semantic vectors, and ms-marco-MiniLM-L-6-v2 reranking.

const fs = require("fs");
const path = require("path");
const { splitCamelAndSnake } = require("./chunker");

const STOPWORDS = new Set([
  "the", "is", "are", "what", "where", "how", "why", "who", "when", "does", "do", "did", "can", "could",
  "this", "that", "these", "those", "with", "from", "into", "about", "in", "on", "of", "for", "to", "a", "an",
  "and", "or", "file", "code", "function", "explain", "show", "tell", "me", "student", "project", "repo",
]);

let hfPipelinePromise = null;
let hfUnavailable = false;
let gemmaPipelinePromise = null;
let gemmaUnavailable = false;
let rerankerPromise = null;
let rerankerUnavailable = false;
const gemmaDocCache = new Map();
const MAX_GEMMA_CACHE = 500;

function resolveOllamaUrl() {
  return (process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
}

function resolveCacheDir() {
  return process.env.HF_CACHE_DIR || (fs.existsSync("D:\\") ? "D:\\hf_cache" : undefined);
}

// Plain-language words in a question mapped to the words code uses for the same idea,
// so "cheapest route" can find getTopKPaths (cost, shortest path) without an exact name match.
const SYNONYMS = {
  cheapest: ["cost", "min", "minimum", "shortest", "price", "lowest"],
  shortest: ["dist", "distance", "min", "path", "cost"],
  fastest: ["time", "duration", "shortest", "min"],
  route: ["path", "paths", "routes"],
  routes: ["route", "endpoint", "path"],
  path: ["route", "paths"],
  save: ["insert", "write", "store", "persist", "push", "add", "create"],
  saved: ["insert", "write", "store", "persist", "save"],
  store: ["save", "insert", "write", "db", "database"],
  stored: ["save", "insert", "write", "db", "database"],
  database: ["db", "table", "sql", "query", "collection", "json"],
  delete: ["remove", "erase", "drop", "destroy"],
  update: ["edit", "modify", "set", "patch", "put"],
  login: ["auth", "signin", "password", "token", "session", "authenticate"],
  signup: ["register", "auth", "create", "user"],
  register: ["signup", "create"],
  user: ["users", "account", "profile"],
  search: ["find", "query", "filter", "lookup"],
  find: ["search", "get", "lookup"],
  book: ["booking", "reserve", "reservation"],
  booking: ["book", "reserve", "reservation", "bookings"],
  bookings: ["booking", "book", "reservation"],
  validate: ["validation", "check", "verify", "sanitize"],
  validated: ["validation", "check", "verify", "validate"],
  error: ["exception", "catch", "throw", "fail", "err"],
  errors: ["exception", "catch", "throw", "error"],
  api: ["endpoint", "route", "handler"],
  endpoint: ["route", "api", "handler"],
  start: ["main", "entry", "init", "run", "listen"],
  starts: ["main", "entry", "init", "run"],
  entry: ["main", "start", "index"],
  config: ["settings", "env", "configuration"],
  test: ["tests", "spec", "assert"],
  upload: ["file", "multer", "multipart"],
  send: ["post", "emit", "notify"],
  email: ["mail", "smtp"],
  payment: ["pay", "checkout", "stripe", "razorpay"],
};

function tokenizeQuery(text) {
  const expanded = `${text} ${splitCamelAndSnake(text)}`.toLowerCase();
  const raw = expanded.match(/[a-z0-9_]{2,}/g) || [];
  return [...new Set(raw.filter((w) => !STOPWORDS.has(w)))];
}

/** Query tokens plus synonyms (synonyms count less in the lexical score). */
function expandQueryTokens(tokens) {
  const extra = [];
  for (const t of tokens) for (const s of SYNONYMS[t] || []) if (!tokens.includes(s) && !extra.includes(s)) extra.push(s);
  return extra;
}

// A chunk that is mostly #include / import lines says little about behaviour.
function isImportOnlyChunk(chunk) {
  const lines = String(chunk.code || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(?:\/\/|#(?!include|import)|\/\*|\*)/.test(l));
  if (lines.length < 3) return false;
  const imports = lines.filter((l) => /^(?:#include|#import|import\b|from\s+\S+\s+import|using\s+(?:namespace|static)?|require\(|const\s+\w+\s*=\s*require\(|package\b)/.test(l)).length;
  return imports / lines.length >= 0.4;
}

function lexicalScore(queryTokens, rawQuery, chunk, synonymTokens = []) {
  if (!queryTokens.length) return 0;
  const hayFile = (chunk.file || "").toLowerCase();
  const haySym = (chunk.symbol || "").toLowerCase();
  const haySum = (chunk.summary || "").toLowerCase();
  const hayCode = `${chunk.code || ""} ${splitCamelAndSnake(chunk.code || "")}`.toLowerCase();
  const rawLower = rawQuery.toLowerCase();

  let score = 0;
  for (const tok of queryTokens) {
    if (haySym && haySym.includes(tok)) score += haySym === tok ? 6 : 3.5;
    if (hayFile.includes(tok)) score += 3;
    if (haySum.includes(tok)) score += 2;
    if (hayCode.includes(tok)) {
      const hits = hayCode.split(tok).length - 1;
      score += Math.min(3, 1 + Math.log2(hits));
    }
  }
  if (haySym && rawLower.includes(haySym)) score += 5;
  if (hayFile && rawLower.includes(path.posix.basename(hayFile))) score += 4;
  // Synonyms: weaker evidence than the student's own words.
  for (const tok of synonymTokens) {
    if (haySym && haySym.includes(tok)) score += 1.5;
    if (hayFile.includes(tok)) score += 1;
    if (haySum.includes(tok) || hayCode.includes(tok)) score += 0.6;
  }
  return score;
}

function floatArrayToBuffer(arr) {
  const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function bufferToFloatArray(buf) {
  if (!buf || buf.byteLength < 16) return null;
  const copy = new Uint8Array(buf).buffer;
  return new Float32Array(copy);
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom ? dot / denom : 0;
}

async function getHfExtractor() {
  if (hfUnavailable) return null;
  if (!hfPipelinePromise) {
    hfPipelinePromise = (async () => {
      try {
        const mod = await import("@huggingface/transformers");
        const cacheDir = resolveCacheDir();
        if (cacheDir && mod.env) mod.env.cacheDir = cacheDir;
        const modelId = process.env.EMBEDDING_MODEL || "Xenova/all-MiniLM-L6-v2";
        return await mod.pipeline("feature-extraction", modelId);
      } catch {
        hfUnavailable = true;
        return null;
      }
    })();
  }
  return hfPipelinePromise;
}

async function getGemma2Extractor() {
  if (gemmaUnavailable || process.env.DISABLE_GEMMA2 === "1") return null;
  if (!gemmaPipelinePromise) {
    gemmaPipelinePromise = (async () => {
      try {
        const mod = await import("@huggingface/transformers");
        const cacheDir = resolveCacheDir();
        if (cacheDir && mod.env) mod.env.cacheDir = cacheDir;
        const modelId = process.env.GEMMA2_MODEL || "onnx-community/embeddinggemma-2-ONNX";
        return await mod.pipeline("feature-extraction", modelId, { dtype: "q4" });
      } catch {
        gemmaUnavailable = true;
        return null;
      }
    })();
  }
  return gemmaPipelinePromise;
}

function normalizeTruncate(arr, dim = 256) {
  const n = Math.min(dim, arr.length);
  const sub = Float32Array.from(arr.slice(0, n));
  let norm = 0;
  for (let i = 0; i < n; i++) norm += sub[i] * sub[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < n; i++) sub[i] /= norm;
  return sub;
}

async function getReranker() {
  if (rerankerUnavailable || process.env.DISABLE_RERANKER === "1") return null;
  if (!rerankerPromise) {
    rerankerPromise = (async () => {
      try {
        const mod = await import("@huggingface/transformers");
        const cacheDir = resolveCacheDir();
        if (cacheDir && mod.env) mod.env.cacheDir = cacheDir;
        const modelId = process.env.RERANKER_MODEL || "Xenova/ms-marco-MiniLM-L-6-v2";
        const [tokenizer, model] = await Promise.all([
          mod.AutoTokenizer.from_pretrained(modelId),
          mod.AutoModelForSequenceClassification.from_pretrained(modelId),
        ]);
        return { tokenizer, model };
      } catch {
        rerankerUnavailable = true;
        return null;
      }
    })();
  }
  return rerankerPromise;
}

async function embedWithOllama(texts) {
  const model = process.env.OLLAMA_EMBED_MODEL || "nomic-embed-text";
  const res = await fetch(`${resolveOllamaUrl()}/api/embed`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, input: texts }),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) return null;
  const body = await res.json();
  return Array.isArray(body.embeddings) ? body.embeddings : null;
}

async function embedTexts(texts) {
  if (!texts || !texts.length) return [];
  const truncated = texts.map((t) => String(t || "").slice(0, 1000));

  const extractor = await getHfExtractor();
  if (extractor) {
    try {
      const vectors = [];
      for (let i = 0; i < truncated.length; i += 16) {
        const batch = truncated.slice(i, i + 16);
        const out = await extractor(batch, { pooling: "mean", normalize: true });
        const dim = out.dims[out.dims.length - 1];
        for (let r = 0; r < batch.length; r++) {
          vectors.push(Float32Array.from(out.data.slice(r * dim, (r + 1) * dim)));
        }
      }
      return { provider: "all-MiniLM-L6-v2", vectors };
    } catch {
      hfUnavailable = true;
    }
  }

  try {
    const vectors = [];
    for (let i = 0; i < truncated.length; i += 24) {
      const embs = await embedWithOllama(truncated.slice(i, i + 24));
      if (!embs) return null;
      for (const e of embs) vectors.push(Float32Array.from(e));
    }
    return { provider: process.env.OLLAMA_EMBED_MODEL || "nomic-embed-text", vectors };
  } catch {
    return null;
  }
}

async function indexChunkEmbeddings(chunks) {
  if (!chunks.length || process.env.DISABLE_EMBEDDINGS === "1") return chunks;
  const embedded = await embedTexts(chunks.map((c) => c.searchText));
  if (!embedded || embedded.vectors.length !== chunks.length) return chunks;
  return chunks.map((c, i) => ({ ...c, embedding: floatArrayToBuffer(embedded.vectors[i]) }));
}

/**
 * Stage 2 precision scoring: uses cached EmbeddingGemma 2 (q4 ONNX, MRL 256-dim)
 * on the top 6 MiniLM candidates for deep source-code relevance, caching vectors
 * per chunk in RAM so follow-up questions finish much faster. Falls back to
 * ms-marco cross-encoder only if EmbeddingGemma 2 is unavailable.
 */
async function rerankCandidates(query, candidates) {
  if (!candidates || candidates.length <= 1) return { items: candidates, reranked: false, provider: null };

  const gemma = await getGemma2Extractor();
  if (gemma) {
    try {
      const qOut = await gemma([`task: search result | query: ${String(query)}`], { pooling: "mean", normalize: true });
      const qFullDim = qOut.dims[qOut.dims.length - 1];
      const qVec = normalizeTruncate(qOut.data.slice(0, qFullDim), 256);

      const missing = [];
      const docVecs = new Array(candidates.length);
      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        const cacheKey = `${c.file}:${c.startLine}-${c.endLine}:${String(c.code || "").length}`;
        if (gemmaDocCache.has(cacheKey)) {
          docVecs[i] = gemmaDocCache.get(cacheKey);
        } else {
          missing.push({ idx: i, cacheKey, doc: `title: ${c.file}${c.symbol ? ` (${c.symbol})` : ""} | text: ${String(c.code || "").slice(0, 750)}` });
        }
      }

      if (missing.length) {
        const out = await gemma(missing.map((m) => m.doc), { pooling: "mean", normalize: true });
        const dFullDim = out.dims[out.dims.length - 1];
        for (let r = 0; r < missing.length; r++) {
          const vec = normalizeTruncate(out.data.slice(r * dFullDim, (r + 1) * dFullDim), 256);
          docVecs[missing[r].idx] = vec;
          if (gemmaDocCache.size >= MAX_GEMMA_CACHE) {
            const oldestKey = gemmaDocCache.keys().next().value;
            gemmaDocCache.delete(oldestKey);
          }
          gemmaDocCache.set(missing[r].cacheKey, vec);
        }
      }

      const rescored = candidates.map((c, i) => {
        const gSim = Math.max(0, cosineSimilarity(qVec, docVecs[i]));
        return { ...c, gemmaScore: gSim, score: 0.7 * gSim + 0.3 * c.score };
      });
      rescored.sort((a, b) => b.score - a.score);
      return { items: rescored, reranked: true, provider: "EmbeddingGemma-2" };
    } catch {
      gemmaUnavailable = true;
    }
  }

  const rr = await getReranker();
  if (!rr) return { items: candidates, reranked: false, provider: null };

  try {
    const queries = candidates.map(() => String(query));
    const docs = candidates.map((c) =>
      `${c.file}${c.symbol ? ` (${c.symbol})` : ""}: ${String(c.code || "").slice(0, 240)}`
    );
    const inputs = rr.tokenizer(queries, { text_pair: docs, padding: true, truncation: true });
    const out = await rr.model(inputs);
    const logits = Array.from(out.logits.data || []);
    if (logits.length !== candidates.length) return { items: candidates, reranked: false, provider: null };

    const minL = Math.min(...logits);
    const maxL = Math.max(...logits);
    const span = maxL - minL || 1;

    const rescored = candidates.map((c, i) => {
      const ceNorm = (logits[i] - minL) / span;
      return {
        ...c,
        rerankLogit: logits[i],
        score: 0.65 * ceNorm + 0.35 * c.score,
      };
    });
    rescored.sort((a, b) => b.score - a.score);
    return { items: rescored, reranked: true, provider: "ms-marco" };
  } catch {
    return { items: candidates, reranked: false, provider: null };
  }
}

const SKIP_RETRIEVAL_RE = /(?:^|\/)(?:onnxruntime_[\w.]+\.h|vendor\/|third_party\/|node_modules\/)/i;
const SETUP_SCRIPT_RE = /(?:^|\/)scripts?\/|\.(?:sh|bash|ps1|bat|cmd)$/i;
const MARKETING_UI_RE = /(?:^|\/)(?:marketing|landing|hero|about|pricing|locales?|i18n|translations?|examples?|demos?)(?:\/|$)|(?:^|\/)app\/(?:features|about|pricing)\/page\.|features-section/i;

async function retrieveRelevantChunks(chunks, query, topK = 6) {
  if (!chunks || !chunks.length) return { items: [], mode: "none" };
  const usable = chunks.filter((c) => !SKIP_RETRIEVAL_RE.test(c.file || ""));
  const activeChunks = usable.length ? usable : chunks;
  const queryTokens = tokenizeQuery(query);
  const wantsScripts = /\b(?:setup|install|script|scripts|bash|shell|powershell|batch|deploy|firewall|routing)\b/i.test(query);
  const wantsMarketing = /\b(?:landing|marketing|hero|pricing|about page|copy|locale|translation)\b/i.test(query);

  let queryVec = null;
  let vectorProvider = null;
  const hasStoredVectors = activeChunks.some((c) => c.embedding && c.embedding.byteLength >= 16);
  if (hasStoredVectors) {
    const emb = await embedTexts([query]);
    if (emb && emb.vectors.length) {
      queryVec = emb.vectors[0];
      vectorProvider = emb.provider;
    }
  }

  const synonymTokens = expandQueryTokens(queryTokens);
  const wantsImports = /\b(?:imports?|includes?|librar\w*|dependenc\w*|packages?|modules? used|setup|config\w*)\b/i.test(query);
  const rawLex = activeChunks.map((c) => lexicalScore(queryTokens, query, c, synonymTokens));
  const maxLex = Math.max(1, ...rawLex);

  const scored = activeChunks.map((c, idx) => {
    const lexNorm = rawLex[idx] / maxLex;
    const vec = queryVec && c.embedding ? Math.max(0, cosineSimilarity(queryVec, bufferToFloatArray(c.embedding))) : 0;
    let combined = queryVec ? 0.55 * vec + 0.45 * lexNorm : lexNorm;
    if (!wantsScripts && SETUP_SCRIPT_RE.test(c.file || "")) {
      combined *= 0.55;
    }
    if (!wantsMarketing && MARKETING_UI_RE.test(c.file || "")) {
      combined *= 0.45;
    }
    if (!wantsImports && isImportOnlyChunk(c)) combined *= 0.5;
    return { ...c, score: combined, lexScore: rawLex[idx], vecScore: vec };
  });

  scored.sort((a, b) => b.score - a.score || (b.kind === "function") - (a.kind === "function"));
  const poolLimit = Math.min(8, Math.max(6, topK), scored.length);
  const picked = [];
  const perFileCount = new Map();
  for (const pass of [1, 2]) {
    for (const item of scored) {
      if (picked.includes(item)) continue;
      const count = perFileCount.get(item.file) || 0;
      if (pass === 1 && count >= 2) continue;
      perFileCount.set(item.file, count + 1);
      picked.push(item);
      if (picked.length >= poolLimit) break;
    }
    if (picked.length >= poolLimit) break;
  }
  const pool = picked.map(({ embedding, ...rest }) => rest);

  const { items: rerankedRaw, reranked, provider } = queryTokens.length
    ? await rerankCandidates(query, pool)
    : { items: pool, reranked: false, provider: null };

  const rerankedPool = rerankedRaw.map((c) => {
    let s = c.score;
    if (!wantsScripts && SETUP_SCRIPT_RE.test(c.file || "")) s *= 0.55;
    if (!wantsMarketing && MARKETING_UI_RE.test(c.file || "")) s *= 0.45;
    if (!wantsImports && isImportOnlyChunk(c)) s *= 0.6;
    return { ...c, score: s };
  });
  rerankedPool.sort((a, b) => b.score - a.score);

  const baseMode = queryVec ? `hybrid (${vectorProvider})` : "lexical-symbol";
  const mode = reranked ? `${baseMode} + ${provider}` : baseMode;

  return {
    items: rerankedPool.slice(0, topK),
    mode,
  };
}

function warmRagModels() {
  if (process.env.DISABLE_EMBEDDINGS === "1") return;
  getHfExtractor().catch(() => {});
  getGemma2Extractor().catch(() => {});
}

module.exports = {
  indexChunkEmbeddings,
  retrieveRelevantChunks,
  embedTexts,
  resolveOllamaUrl,
  warmRagModels,
};
