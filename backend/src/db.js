const path = require("path");
const { compareProfiles } = require("./plagiarism");

/**
 * Opens SQLite using better-sqlite3 when compiled, falling back to Node's
 * built-in node:sqlite (Node 22.5+/24+) so native build gaps never block startup.
 */
function openDatabase(dbPath) {
  try {
    const Database = require("better-sqlite3");
    const db = new Database(dbPath);
    db.pragma("journal_mode = WAL");
    return db;
  } catch {
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL");
    db.pragma = (clause) => db.exec(`PRAGMA ${clause}`);
    db.transaction = (fn) => (...args) => {
      db.exec("BEGIN");
      try {
        const res = fn(...args);
        db.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback errors after a failed transaction
        }
        throw err;
      }
    };
    return db;
  }
}

const dbPath = process.env.DB_PATH || path.join(__dirname, "..", "data.sqlite");
const db = openDatabase(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS analyses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_url TEXT NOT NULL,
    repo_name TEXT,
    owner TEXT,
    default_branch TEXT,
    stars INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    result_json TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS fingerprints (
    repo_url TEXT NOT NULL,
    hash INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_fingerprints_hash ON fingerprints(hash);
  CREATE INDEX IF NOT EXISTS idx_fingerprints_repo ON fingerprints(repo_url);

  CREATE TABLE IF NOT EXISTS rubrics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    weights_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS batches (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    rubric_name TEXT,
    weights_json TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    total INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS batch_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    batch_id INTEGER NOT NULL,
    student TEXT,
    identifier TEXT,
    repo_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    analysis_id INTEGER,
    score INTEGER,
    grade TEXT,
    summary_json TEXT,
    error TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_batch_items_batch ON batch_items(batch_id);

  CREATE TABLE IF NOT EXISTS http_cache (
    cache_key TEXT PRIMARY KEY,
    etag TEXT,
    body_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS code_chunks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analysis_id INTEGER NOT NULL,
    file TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    symbol TEXT,
    language TEXT,
    kind TEXT,
    summary TEXT,
    code TEXT NOT NULL,
    embedding BLOB
  );

  CREATE INDEX IF NOT EXISTS idx_code_chunks_analysis ON code_chunks(analysis_id);

  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    analysis_id INTEGER NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    citations_json TEXT,
    ai_explanation TEXT,
    ai_model TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_chat_analysis ON chat_messages(analysis_id);

  CREATE TABLE IF NOT EXISTS viva_focus_cache (
    analysis_id INTEGER NOT NULL,
    focus TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (analysis_id, focus)
  );

  CREATE TABLE IF NOT EXISTS repo_profiles (
    repo_url TEXT PRIMARY KEY,
    owner TEXT,
    repo_name TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    profile_json TEXT NOT NULL
  );
`);

function saveCodeChunks(analysisId, chunks) {
  const del = db.prepare("DELETE FROM code_chunks WHERE analysis_id = ?");
  const ins = db.prepare(`
    INSERT INTO code_chunks (analysis_id, file, start_line, end_line, symbol, language, kind, summary, code, embedding)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    del.run(analysisId);
    for (const c of chunks || []) {
      ins.run(
        analysisId,
        c.file,
        c.startLine,
        c.endLine,
        c.symbol || null,
        c.language || null,
        c.kind || "block",
        c.summary || null,
        c.code,
        c.embedding || null
      );
    }
  })();
}

function setChunkEmbeddings(rows) {
  const update = db.prepare("UPDATE code_chunks SET embedding = ? WHERE id = ?");
  db.transaction(() => {
    for (const r of rows) update.run(r.embedding, r.id);
  })();
}

function getCodeChunks(analysisId) {
  return db
    .prepare("SELECT id, file, start_line AS startLine, end_line AS endLine, symbol, language, kind, summary, code, embedding FROM code_chunks WHERE analysis_id = ? ORDER BY id")
    .all(analysisId);
}

function saveChatMessage(analysisId, role, content, citations = null) {
  const info = db
    .prepare("INSERT INTO chat_messages (analysis_id, role, content, citations_json) VALUES (?, ?, ?, ?)")
    .run(analysisId, role, content, citations ? JSON.stringify(citations) : null);
  return Number(info.lastInsertRowid);
}

function updateChatMessageAi(messageId, aiExplanation, aiModel = null) {
  if (!messageId) return;
  db.prepare("UPDATE chat_messages SET ai_explanation = ?, ai_model = ? WHERE id = ?")
    .run(aiExplanation || null, aiModel || null, messageId);
}

function clearChatMessages(analysisId) {
  return Number(db.prepare("DELETE FROM chat_messages WHERE analysis_id = ?").run(analysisId).changes || 0);
}

function getChatMessages(analysisId) {
  return db
    .prepare("SELECT id, role, content, citations_json, ai_explanation, ai_model, created_at FROM chat_messages WHERE analysis_id = ? ORDER BY id")
    .all(analysisId)
    .map((m) => ({
      id: m.id,
      role: m.role,
      content: m.content,
      citations: m.citations_json ? JSON.parse(m.citations_json) : [],
      aiExplanation: m.ai_explanation ?? undefined,
      aiModel: m.ai_model || undefined,
      createdAt: m.created_at,
    }));
}

function getVivaFocusCache(analysisId, focus) {
  const row = db
    .prepare("SELECT payload_json FROM viva_focus_cache WHERE analysis_id = ? AND focus = ?")
    .get(analysisId, focus);
  if (!row) return null;
  try {
    return JSON.parse(row.payload_json);
  } catch {
    return null;
  }
}

function setVivaFocusCache(analysisId, focus, payload) {
  db.prepare(`
    INSERT INTO viva_focus_cache (analysis_id, focus, payload_json, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(analysis_id, focus) DO UPDATE SET payload_json = excluded.payload_json, updated_at = datetime('now')
  `).run(analysisId, focus, JSON.stringify(payload));
}

function getHttpCache(key) {
  const row = db.prepare("SELECT etag, body_json FROM http_cache WHERE cache_key = ?").get(key);
  if (!row) return null;
  try {
    return { etag: row.etag, body: JSON.parse(row.body_json) };
  } catch {
    return null;
  }
}

function setHttpCache(key, etag, body) {
  db.prepare(`
    INSERT INTO http_cache (cache_key, etag, body_json, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(cache_key) DO UPDATE SET etag = excluded.etag, body_json = excluded.body_json, updated_at = datetime('now')
  `).run(key, etag || null, JSON.stringify(body));
}

// Older databases predate structural fingerprints or AI chat persistence columns.
if (!db.prepare("PRAGMA table_info(fingerprints)").all().some((c) => c.name === "kind")) {
  db.exec("ALTER TABLE fingerprints ADD COLUMN kind TEXT NOT NULL DEFAULT 'exact'");
}
db.exec("CREATE INDEX IF NOT EXISTS idx_fingerprints_kind_hash ON fingerprints(kind, hash)");

const chatCols = db.prepare("PRAGMA table_info(chat_messages)").all().map((c) => c.name);
if (!chatCols.includes("ai_explanation")) {
  db.exec("ALTER TABLE chat_messages ADD COLUMN ai_explanation TEXT");
}
if (!chatCols.includes("ai_model")) {
  db.exec("ALTER TABLE chat_messages ADD COLUMN ai_model TEXT");
}

const CHUNK = 800;

function saveAnalysis({ repoUrl, repoName, owner, defaultBranch, stars, result }) {
  const stmt = db.prepare(`
    INSERT INTO analyses (repo_url, repo_name, owner, default_branch, stars, result_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const info = stmt.run(repoUrl, repoName, owner, defaultBranch, stars ?? 0, JSON.stringify(result));
  return info.lastInsertRowid;
}

function getAnalysisById(id) {
  const row = db.prepare("SELECT * FROM analyses WHERE id = ?").get(id);
  if (!row) return null;
  return { ...row, result: JSON.parse(row.result_json) };
}

function listAnalyses(limit = 20) {
  return db
    .prepare("SELECT id, repo_url, repo_name, owner, stars, created_at FROM analyses ORDER BY id DESC LIMIT ?")
    .all(limit);
}

const pct = (n, d) => Math.round((n / Math.max(1, d)) * 1000) / 10;

function sharedCounts(kind, hashes, repoUrl) {
  const shared = new Map();
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const slice = hashes.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT repo_url, COUNT(DISTINCT hash) AS n FROM fingerprints WHERE kind = ? AND repo_url != ? AND hash IN (${placeholders}) GROUP BY repo_url`)
      .all(kind, repoUrl, ...slice);
    for (const r of rows) shared.set(r.repo_url, (shared.get(r.repo_url) || 0) + r.n);
  }
  return shared;
}

function totalsFor(kind, repoUrl) {
  return new Map(
    db.prepare("SELECT repo_url, COUNT(*) AS total FROM fingerprints WHERE kind = ? AND repo_url != ? GROUP BY repo_url")
      .all(kind, repoUrl)
      .map((r) => [r.repo_url, r.total])
  );
}

// Compares this submission with every other analyzed repository using exact/structural
// fingerprints AND the 17-factor JPlag profile comparison when available.
function findSimilar({ exact, structural }, repoUrl, ownProfile = null) {
  const exactTotals = totalsFor("exact", repoUrl);
  const structTotals = totalsFor("structural", repoUrl);
  const profileRows = db
    .prepare("SELECT repo_url, owner, repo_name, updated_at, profile_json FROM repo_profiles WHERE repo_url != ? ORDER BY updated_at DESC LIMIT 120")
    .all(repoUrl);

  if (!exactTotals.size && !structTotals.size && !profileRows.length) return [];

  const exactShared = exact.length ? sharedCounts("exact", exact, repoUrl) : new Map();
  const structShared = structural.length ? sharedCounts("structural", structural, repoUrl) : new Map();

  const names = new Map(
    db.prepare("SELECT repo_url, MAX(created_at) AS created_at, owner, repo_name FROM analyses GROUP BY repo_url").all().map((r) => [r.repo_url, r])
  );
  const profileByUrl = new Map();
  for (const r of profileRows) {
    try {
      profileByUrl.set(r.repo_url, { meta: r, profile: JSON.parse(r.profile_json) });
    } catch {
      // ignore corrupt profile
    }
  }

  const urls = new Set([...exactShared.keys(), ...structShared.keys(), ...profileByUrl.keys()]);
  return [...urls]
    .map((url) => {
      const meta = names.get(url) || {};
      const profEntry = profileByUrl.get(url);
      const n = exactShared.get(url) || 0;
      const s = structShared.get(url) || 0;
      // Two different questions, both useful to a grader: how much of THIS
      // submission appears elsewhere, and how much of the OTHER one is here.
      const similarityPercent = pct(n, exact.length);
      const coveragePercent = pct(n, exactTotals.get(url));
      const structuralPercent = pct(s, structural.length);
      const structuralCoverage = pct(s, structTotals.get(url));

      let multiFactor = null;
      if (ownProfile && profEntry && profEntry.profile) {
        multiFactor = compareProfiles(ownProfile, profEntry.profile);
      }

      const jplagScore = multiFactor ? multiFactor.jplagScore : 0;
      const overallPlagiarismScore = multiFactor ? multiFactor.overallPlagiarismScore : 0;
      const peakPercent = Math.round(
        Math.max(similarityPercent, coveragePercent, structuralPercent, structuralCoverage, jplagScore, overallPlagiarismScore) * 10
      ) / 10;

      const fullName =
        meta.owner && meta.repo_name
          ? `${meta.owner}/${meta.repo_name}`
          : profEntry && profEntry.meta.owner && profEntry.meta.repo_name
            ? `${profEntry.meta.owner}/${profEntry.meta.repo_name}`
            : url;

      return {
        repoUrl: url,
        fullName,
        analyzedAt: meta.created_at || (profEntry && profEntry.meta.updated_at) || null,
        sharedBlocks: n,
        sharedStructuralBlocks: s,
        ownBlocks: exact.length,
        otherBlocks: exactTotals.get(url) || 0,
        similarityPercent,
        coveragePercent,
        structuralPercent,
        structuralCoverage,
        peakPercent,
        jplagScore,
        jplagMatchedTiles: multiFactor ? multiFactor.jplagMatchedTiles : 0,
        jplagMatchedTokens: multiFactor ? multiFactor.jplagMatchedTokens : 0,
        matchedFilePairs: multiFactor ? multiFactor.matchedFilePairs : [],
        overallPlagiarismScore,
        factors: multiFactor ? multiFactor.factors : [],
        // Structure matches far beyond exact matches means the copy was edited.
        disguised:
          Math.max(structuralPercent, structuralCoverage, jplagScore) >= 20 &&
          Math.max(structuralPercent, structuralCoverage, jplagScore) >= 2 * Math.max(similarityPercent, coveragePercent, 1),
      };
    })
    .filter(
      (m) =>
        m.peakPercent >= 15 &&
        (m.jplagScore >= 12 ||
          m.similarityPercent >= 10 ||
          m.structuralPercent >= 15 ||
          (m.overallPlagiarismScore >= 25 && (m.jplagMatchedTokens > 0 || m.sharedBlocks > 0 || m.sharedStructuralBlocks > 0)))
    )
    .sort((a, b) => b.peakPercent - a.peakPercent)
    .slice(0, 12);
}

function saveProfile(repoUrl, owner, repoName, profile) {
  db.prepare(`
    INSERT INTO repo_profiles (repo_url, owner, repo_name, updated_at, profile_json)
    VALUES (?, ?, ?, datetime('now'), ?)
    ON CONFLICT(repo_url) DO UPDATE SET
      owner = excluded.owner,
      repo_name = excluded.repo_name,
      updated_at = datetime('now'),
      profile_json = excluded.profile_json
  `).run(repoUrl, owner || null, repoName || null, JSON.stringify(profile));
}

function hasProfile(repoUrl) {
  return Boolean(db.prepare("SELECT 1 FROM repo_profiles WHERE repo_url = ?").get(repoUrl));
}

function compareBatchPairs(batchId) {
  const items = db
    .prepare("SELECT id, student, identifier, repo_url, analysis_id, status FROM batch_items WHERE batch_id = ? AND status = 'done' ORDER BY id")
    .all(batchId);
  if (items.length < 2) return [];

  const profiles = new Map();
  for (const item of items) {
    const row = db.prepare("SELECT profile_json FROM repo_profiles WHERE repo_url = ?").get(item.repo_url);
    if (!row) continue;
    try {
      profiles.set(item.repo_url, JSON.parse(row.profile_json));
    } catch {
      // ignore corrupt profile
    }
  }

  const pairs = [];
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    const pA = profiles.get(a.repo_url);
    if (!pA) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (a.repo_url === b.repo_url) continue;
      const pB = profiles.get(b.repo_url);
      if (!pB) continue;
      const cmp = compareProfiles(pA, pB);
      const peak = Math.max(cmp.overallPlagiarismScore, cmp.jplagScore);
      if (peak >= 15) {
        pairs.push({
          left: { student: a.student, identifier: a.identifier, repoUrl: a.repo_url, analysisId: a.analysis_id },
          right: { student: b.student, identifier: b.identifier, repoUrl: b.repo_url, analysisId: b.analysis_id },
          peakScore: Math.round(peak * 10) / 10,
          jplagScore: cmp.jplagScore,
          jplagMatchedTiles: cmp.jplagMatchedTiles,
          matchedFilePairs: cmp.matchedFilePairs || [],
          overallPlagiarismScore: cmp.overallPlagiarismScore,
          factors: cmp.factors,
        });
      }
    }
  }
  return pairs.sort((x, y) => y.peakScore - x.peakScore).slice(0, 40);
}

function saveFingerprint(repoUrl, { exact, structural }) {
  const del = db.prepare("DELETE FROM fingerprints WHERE repo_url = ?");
  const ins = db.prepare("INSERT INTO fingerprints (repo_url, hash, kind) VALUES (?, ?, ?)");
  db.transaction(() => {
    del.run(repoUrl);
    for (const h of exact) ins.run(repoUrl, h, "exact");
    for (const h of structural) ins.run(repoUrl, h, "structural");
  })();
}

// ---------------------------------------------------------------------------
// Rubrics
// ---------------------------------------------------------------------------
function listRubrics() {
  return db.prepare("SELECT id, name, weights_json, created_at FROM rubrics ORDER BY id DESC").all().map((r) => ({
    id: String(r.id),
    name: r.name,
    weights: JSON.parse(r.weights_json),
    createdAt: r.created_at,
    builtIn: false,
  }));
}

function saveRubric(name, weights) {
  const info = db.prepare("INSERT INTO rubrics (name, weights_json) VALUES (?, ?)").run(name, JSON.stringify(weights));
  return String(info.lastInsertRowid);
}

function deleteRubric(id) {
  return db.prepare("DELETE FROM rubrics WHERE id = ?").run(id).changes > 0;
}

function getRubric(id) {
  const row = db.prepare("SELECT id, name, weights_json FROM rubrics WHERE id = ?").get(id);
  return row ? { id: String(row.id), name: row.name, weights: JSON.parse(row.weights_json) } : null;
}

// ---------------------------------------------------------------------------
// Batch classroom runs
// ---------------------------------------------------------------------------
function createBatch({ name, rubricName, weights, rows }) {
  const insertBatch = db.prepare("INSERT INTO batches (name, rubric_name, weights_json, total) VALUES (?, ?, ?, ?)");
  const insertItem = db.prepare("INSERT INTO batch_items (batch_id, student, identifier, repo_url) VALUES (?, ?, ?, ?)");
  let batchId;
  db.transaction(() => {
    batchId = insertBatch.run(name || null, rubricName || null, weights ? JSON.stringify(weights) : null, rows.length).lastInsertRowid;
    for (const r of rows) insertItem.run(batchId, r.student || null, r.identifier || null, r.repoUrl);
  })();
  return batchId;
}

function nextPendingItem(batchId) {
  return db.prepare("SELECT * FROM batch_items WHERE batch_id = ? AND status = 'pending' ORDER BY id LIMIT 1").get(batchId);
}

/** Takes the next pending item and marks it running in one step, so parallel workers never share one. */
function claimNextItem(batchId) {
  const item = nextPendingItem(batchId);
  if (!item) return null;
  db.prepare("UPDATE batch_items SET status = 'running', error = NULL WHERE id = ?").run(item.id);
  return { ...item, status: "running" };
}

/** Adds repositories to an existing run (skipping ones already in it) and marks the run as running. */
function addBatchItems(batchId, rows) {
  const existing = new Set(
    db.prepare("SELECT repo_url FROM batch_items WHERE batch_id = ?").all(batchId).map((r) => String(r.repo_url).toLowerCase())
  );
  const insertItem = db.prepare("INSERT INTO batch_items (batch_id, student, identifier, repo_url) VALUES (?, ?, ?, ?)");
  let added = 0;
  db.transaction(() => {
    for (const r of rows) {
      if (existing.has(r.repoUrl.toLowerCase())) continue;
      existing.add(r.repoUrl.toLowerCase());
      insertItem.run(batchId, r.student || null, r.identifier || null, r.repoUrl);
      added++;
    }
    db.prepare("UPDATE batches SET total = (SELECT COUNT(*) FROM batch_items WHERE batch_id = ?), status = 'running' WHERE id = ?").run(batchId, batchId);
  })();
  return added;
}

/** Puts failed items back in the queue. */
function requeueFailedItems(batchId) {
  const info = db.prepare("UPDATE batch_items SET status = 'pending', error = NULL WHERE batch_id = ? AND status = 'failed'").run(batchId);
  if (info.changes) setBatchStatus(batchId, "running");
  return Number(info.changes || 0);
}

/** After a restart: items that were mid-analysis go back to pending; returns the runs to resume. */
function interruptedBatches() {
  db.prepare("UPDATE batch_items SET status = 'pending' WHERE status = 'running'").run();
  return db
    .prepare(
      `SELECT b.id, b.weights_json FROM batches b
       WHERE b.status = 'running' OR EXISTS (SELECT 1 FROM batch_items i WHERE i.batch_id = b.id AND i.status = 'pending')`
    )
    .all()
    .map((b) => ({ id: b.id, weights: b.weights_json ? JSON.parse(b.weights_json) : null }));
}

function updateBatchItem(id, fields) {
  const sets = [];
  const values = [];
  for (const [k, v] of Object.entries(fields)) {
    sets.push(`${k} = ?`);
    values.push(v);
  }
  values.push(id);
  db.prepare(`UPDATE batch_items SET ${sets.join(", ")} WHERE id = ?`).run(...values);
}

function setBatchStatus(batchId, status) {
  db.prepare("UPDATE batches SET status = ? WHERE id = ?").run(status, batchId);
}

function getBatch(batchId) {
  const batch = db.prepare("SELECT * FROM batches WHERE id = ?").get(batchId);
  if (!batch) return null;
  const items = db.prepare("SELECT * FROM batch_items WHERE batch_id = ? ORDER BY id").all(batchId);
  return {
    id: batch.id,
    name: batch.name,
    rubricName: batch.rubric_name,
    weights: batch.weights_json ? JSON.parse(batch.weights_json) : null,
    status: batch.status,
    total: batch.total,
    createdAt: batch.created_at,
    done: items.filter((i) => i.status === "done" || i.status === "failed").length,
    items: items.map((i) => ({
      id: i.id,
      student: i.student,
      identifier: i.identifier,
      repoUrl: i.repo_url,
      status: i.status,
      analysisId: i.analysis_id,
      score: i.score,
      grade: i.grade,
      summary: i.summary_json ? JSON.parse(i.summary_json) : null,
      error: i.error,
    })),
  };
}

function listBatches(limit = 20) {
  return db
    .prepare(`
      SELECT b.id, b.name, b.rubric_name, b.status, b.total, b.created_at,
             (SELECT COUNT(*) FROM batch_items i WHERE i.batch_id = b.id AND i.status IN ('done','failed')) AS done
      FROM batches b ORDER BY b.id DESC LIMIT ?
    `)
    .all(limit);
}

module.exports = {
  db, saveAnalysis, getAnalysisById, listAnalyses, findSimilar, saveFingerprint, saveProfile, hasProfile, compareBatchPairs,
  listRubrics, saveRubric, deleteRubric, getRubric,
  createBatch, nextPendingItem, claimNextItem, addBatchItems, requeueFailedItems, interruptedBatches, updateBatchItem, setBatchStatus, getBatch, listBatches,
  getHttpCache, setHttpCache, saveCodeChunks, getCodeChunks, setChunkEmbeddings, saveChatMessage, updateChatMessageAi, getChatMessages, clearChatMessages,
  getVivaFocusCache, setVivaFocusCache,
};
