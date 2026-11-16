const path = require("path");
const Database = require("better-sqlite3");

const dbPath = path.join(__dirname, "..", "data.sqlite");
const db = new Database(dbPath);

db.pragma("journal_mode = WAL");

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
`);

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

// Counts how many of this submission's code blocks also appear in each other
// repository that has been analyzed before.
function findSimilar(hashes, repoUrl) {
  const totals = new Map(
    db.prepare("SELECT repo_url, COUNT(*) AS total FROM fingerprints WHERE repo_url != ? GROUP BY repo_url").all(repoUrl).map((r) => [r.repo_url, r.total])
  );
  if (totals.size === 0) return [];

  const shared = new Map();
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const slice = hashes.slice(i, i + CHUNK);
    const placeholders = slice.map(() => "?").join(",");
    const rows = db
      .prepare(`SELECT repo_url, COUNT(DISTINCT hash) AS n FROM fingerprints WHERE repo_url != ? AND hash IN (${placeholders}) GROUP BY repo_url`)
      .all(repoUrl, ...slice);
    for (const r of rows) shared.set(r.repo_url, (shared.get(r.repo_url) || 0) + r.n);
  }

  const names = new Map(
    db.prepare("SELECT repo_url, MAX(created_at) AS created_at, owner, repo_name FROM analyses GROUP BY repo_url").all().map((r) => [r.repo_url, r])
  );

  return [...shared.entries()]
    .map(([url, n]) => {
      const meta = names.get(url) || {};
      // Two different questions, both useful to a grader: how much of THIS
      // submission appears elsewhere, and how much of the OTHER one is here.
      const similarityPercent = Math.round((n / Math.max(1, hashes.length)) * 1000) / 10;
      const coveragePercent = Math.round((n / Math.max(1, totals.get(url) || 0)) * 1000) / 10;
      return {
        repoUrl: url,
        fullName: meta.owner && meta.repo_name ? `${meta.owner}/${meta.repo_name}` : url,
        analyzedAt: meta.created_at || null,
        sharedBlocks: n,
        ownBlocks: hashes.length,
        otherBlocks: totals.get(url) || 0,
        similarityPercent,
        coveragePercent,
        peakPercent: Math.max(similarityPercent, coveragePercent),
      };
    })
    .filter((m) => m.peakPercent >= 8 && m.sharedBlocks >= 10)
    .sort((a, b) => b.peakPercent - a.peakPercent)
    .slice(0, 10);
}

function saveFingerprint(repoUrl, hashes) {
  const del = db.prepare("DELETE FROM fingerprints WHERE repo_url = ?");
  const ins = db.prepare("INSERT INTO fingerprints (repo_url, hash) VALUES (?, ?)");
  db.transaction(() => {
    del.run(repoUrl);
    for (const h of hashes) ins.run(repoUrl, h);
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
  db, saveAnalysis, getAnalysisById, listAnalyses, findSimilar, saveFingerprint,
  listRubrics, saveRubric, deleteRubric, getRubric,
  createBatch, nextPendingItem, updateBatchItem, setBatchStatus, getBatch, listBatches,
};
