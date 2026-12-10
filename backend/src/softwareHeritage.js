// Checks a submission's source files against two public code indexes.
//
//  1. Software Heritage (250M+ archived repositories). A file's SWHID is git's
//     own blob hash, so the hashes git already stores are checked in batches.
//     This finds files that are byte-for-byte identical to something public.
//
//  2. GitHub code search, for files that were edited. An exact hash cannot
//     match once a single space, comment or variable name changes, so a few
//     long, distinctive lines from each unmatched file are searched as exact
//     phrases. Edits to some lines do not move the others, so a repository that
//     contains several of them is a strong near-copy candidate.
//
// A hit is evidence for the grader to follow, not proof of copying.

const crypto = require("crypto");
const { readTextFileSync } = require("./paths");

const SWH_HOME = process.env.SWH_HOME_URL || "https://www.softwareheritage.org/";
const SWH_API = process.env.SWH_API_URL || "https://archive.softwareheritage.org/api/1/known/";
const SWH_BROWSE = "https://archive.softwareheritage.org/";
const BATCH = 500;
const MAX_FILES = 400;
const TIMEOUT_MS = 25000;
const MIN_BYTES = 400;
const MIN_CODE_LINES = 15;

// GitHub code search allows 10 requests per minute; batch up to 2 phrases per
// query with OR so a large repo only uses ~5 queries instead of 12.
const SEARCH_MAX_FILES = 5;
const SEARCH_LINES_PER_FILE = 2;
const SEARCH_MIN_GAP_MS = 1200;

function gitBlobHash(buffer) {
  const hash = crypto.createHash("sha1");
  hash.update(`blob ${buffer.length}\0`);
  hash.update(buffer);
  return hash.digest("hex");
}

// The hashes git recorded for every tracked file. Hashing the checked-out bytes
// instead would break whenever the clone rewrote line endings (git for Windows
// does by default), and no file would ever match.
async function trackedBlobHashes(git) {
  const map = new Map();
  try {
    const out = await git.raw(["ls-files", "-s", "-z"]);
    for (const entry of out.split("\0")) {
      const m = entry.match(/^\d+ ([0-9a-f]{40}) \d\t(.+)$/);
      if (m) map.set(m[2], m[1]);
    }
  } catch {
    // fall back to hashing file contents
  }
  return map;
}

async function queryKnown(swhids) {
  const res = await fetch(SWH_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": "github-code-analyzer",
      ...(process.env.SWH_TOKEN ? { Authorization: `Bearer ${process.env.SWH_TOKEN}` } : {}),
    },
    body: JSON.stringify(swhids),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 429) throw new Error("rate-limited");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { body: await res.json(), remaining: res.headers.get("x-ratelimit-remaining") };
}

// ---------------------------------------------------------------------------
// Distinctive lines for phrase search
// ---------------------------------------------------------------------------
const COMMON_LINE = /^(?:import|from|#include|using|package|return\b|print\(|console\.|else|elif|try|except|finally|def |class |if __name__|"""|'''|\}|\{|\)|\]|pass\b|break\b|continue\b)/;

function distinctiveLines(text, count) {
  const seen = new Set();
  const lines = [];
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (line.length < 40 || line.length > 120) continue;
    if (/^(?:#|\/\/|\*|\/\*)/.test(line) || COMMON_LINE.test(line)) continue;
    // Prefer lines with real logic: several distinct operators or calls.
    const ops = (line.match(/[=<>!+\-*/%&|]{1,2}|\(|\./g) || []).length;
    const idents = new Set(line.match(/[A-Za-z_]\w{3,}/g) || []);
    if (ops < 3 || idents.size < 3) continue;
    // The search API rejects quotes inside a phrase, and long literal text
    // makes the phrase too specific to survive a small edit.
    if (/["'`\\]/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push({ line, score: line.length + idents.size * 4 + ops * 2 });
  }
  return lines.sort((a, b) => b.score - a.score).slice(0, count).map((l) => l.line);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { nextGithubToken } = require("./github");

async function searchRawQuery(query, token) {
  const url = `https://api.github.com/search/code?q=${encodeURIComponent(query)}&per_page=30`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "github-code-analyzer",
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 403 || res.status === 429) throw new Error("rate-limited");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json();
  return {
    items: (body.items || []).map((i) => ({
      repo: i.repository.full_name,
      isFork: Boolean(i.repository && i.repository.fork),
      path: i.path,
      url: i.html_url,
    })),
    remaining: parseInt(res.headers.get("x-ratelimit-remaining") || "1", 10),
    resetMs: (parseInt(res.headers.get("x-ratelimit-reset") || "0", 10) * 1000) - Date.now(),
  };
}

const TOKEN_STOP = new Set([
  "function", "return", "const", "export", "import", "default", "module", "exports", "require", "string", "number",
  "boolean", "object", "array", "promise", "async", "await", "class", "extends", "constructor", "public", "private",
  "protected", "static", "interface", "length", "result", "response", "request", "status", "error", "config", "options",
]);

function fallbackIdentifierQuery(text) {
  const counts = new Map();
  for (const m of text.matchAll(/\b([A-Za-z][A-Za-z0-9_]{6,32})\b/g)) {
    const id = m[1];
    if (TOKEN_STOP.has(id.toLowerCase())) continue;
    if (!/[A-Z_]/.test(id)) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, 4)
    .map(([id]) => id);
  return top.length >= 3 ? top.join(" ") : null;
}

// Searches distinctive lines (plus identifier fallback for lightly refactored
// files) across public GitHub repositories, returning matching repository URLs.
async function nearMatchSearch(files, ownRepo) {
  const firstToken = nextGithubToken();
  if (!firstToken) {
    return { attempted: false, reason: "Set GITHUB_TOKEN to enable near-match search (GitHub code search requires authentication)." };
  }

  const fs = require("fs");
  const own = String(ownRepo || "").toLowerCase();
  const tally = new Map();
  let queries = 0;
  let failed = null;
  let lastRemaining = 5;

  const targets = [...files].sort((a, b) => b.codeLines - a.codeLines).slice(0, SEARCH_MAX_FILES);
  const recordHits = (items, filePath, marker) => {
    const repos = new Set();
    for (const h of items) {
      if (h.repo.toLowerCase() === own || repos.has(h.repo)) continue;
      repos.add(h.repo);
      const entry = tally.get(h.repo) || { repo: h.repo, isFork: h.isFork, files: new Map(), lines: 0, example: h.url };
      entry.lines += 1;
      const set = entry.files.get(filePath) || new Set();
      set.add(marker);
      entry.files.set(filePath, set);
      tally.set(h.repo, entry);
    }
  };

  for (const file of targets) {
    let text;
    try {
      text = readTextFileSync(file.abs);
    } catch {
      continue;
    }
    const phrases = distinctiveLines(text, SEARCH_LINES_PER_FILE);
    const idQuery = phrases.length < 2 ? fallbackIdentifierQuery(text) : null;
    const searchQuery = phrases.length ? phrases.map((p) => `"${p}"`).join(" OR ") : idQuery;
    if (!searchQuery) continue;

    if (queries > 0) {
      const waitMs = lastRemaining <= 1 ? 6500 : SEARCH_MIN_GAP_MS;
      await sleep(waitMs);
    }
    queries++;
    const token = nextGithubToken() || firstToken;
    let resp;
    try {
      resp = await searchRawQuery(searchQuery, token);
    } catch (err) {
      failed = err.message === "rate-limited" ? "GitHub code search rate limit reached." : `Code search failed (${err.message}).`;
      break;
    }
    lastRemaining = Number.isFinite(resp.remaining) ? resp.remaining : 1;
    recordHits(resp.items, file.path, phrases[0] || idQuery);

    // If verbatim lines missed because identifiers or formatting changed, try rare identifier query
    if (phrases.length > 0 && idQuery && resp.items.length === 0 && queries < targets.length + 2) {
      await sleep(lastRemaining <= 1 ? 6500 : SEARCH_MIN_GAP_MS);
      queries++;
      try {
        const fbResp = await searchRawQuery(idQuery, nextGithubToken() || firstToken);
        lastRemaining = Number.isFinite(fbResp.remaining) ? fbResp.remaining : 1;
        recordHits(fbResp.items, file.path, idQuery);
      } catch (err) {
        failed = err.message === "rate-limited" ? "GitHub code search rate limit reached." : `Code search failed (${err.message}).`;
        break;
      }
    }

    // Stop early if one repository clearly matches across 3+ distinct files.
    const maxFileHits = [...tally.values()].reduce((m, c) => Math.max(m, c.files.size), 0);
    if (maxFileHits >= 3) break;
  }

  const candidates = [...tally.values()]
    // Prefer multi-file / multi-line hits and non-fork original repositories
    .filter((c) => c.files.size >= 2 || c.lines >= 2)
    .map((c) => ({
      repo: c.repo,
      isFork: Boolean(c.isFork),
      url: `https://github.com/${c.repo}`,
      matchedLines: c.lines,
      matchedFiles: [...c.files.keys()],
      example: c.example,
    }))
    .sort((a, b) => b.matchedFiles.length - a.matchedFiles.length || b.matchedLines - a.matchedLines || (a.isFork ? 1 : 0) - (b.isFork ? 1 : 0))
    .slice(0, 8);

  return {
    attempted: true,
    queries,
    filesSearched: targets.length,
    candidates,
    reason: failed,
  };
}

// candidates: [{ path, abs, codeLines, isTest, language }]
async function checkArchive(candidates, { git, ownRepo } = {}) {
  const eligible = candidates.filter((c) => c.codeLines >= MIN_CODE_LINES);
  const empty = (reason) => ({
    available: true, serviceUrl: SWH_HOME, checked: 0, matched: 0, skipped: candidates.length, matches: [], reason,
    nearMatch: { attempted: false, reason: "No files were large enough to search." },
  });
  if (!eligible.length) return empty("No files large enough to check.");

  const fs = require("fs");
  const tracked = git ? await trackedBlobHashes(git) : new Map();
  const entries = [];
  for (const c of eligible.slice(0, MAX_FILES)) {
    let size;
    let sha;
    let lfSha = null;
    try {
      const buf = fs.readFileSync(c.abs);
      size = buf.length;
      sha = tracked.get(c.path) || gitBlobHash(buf);
      if (buf.includes(13)) {
        const lfBuf = Buffer.from(buf.toString("latin1").replace(/\r\n/g, "\n"), "latin1");
        const alt = gitBlobHash(lfBuf);
        if (alt !== sha) lfSha = alt;
      }
    } catch {
      continue;
    }
    if (size < MIN_BYTES) continue;
    entries.push({ ...c, bytes: size, sha1Git: sha, lfSha1Git: lfSha });
  }
  if (!entries.length) return empty("No files large enough to check.");

  const bySwhid = new Map();
  for (const e of entries) {
    bySwhid.set(`swh:1:cnt:${e.sha1Git}`, e);
    if (e.lfSha1Git) bySwhid.set(`swh:1:cnt:${e.lfSha1Git}`, e);
  }
  const ids = [...bySwhid.keys()];

  const known = {};
  let remaining = null;
  for (let i = 0; i < ids.length; i += BATCH) {
    try {
      const res = await queryKnown(ids.slice(i, i + BATCH));
      Object.assign(known, res.body);
      remaining = res.remaining;
    } catch (err) {
      return {
        available: false,
        serviceUrl: SWH_HOME,
        checked: 0,
        matched: 0,
        skipped: candidates.length,
        matches: [],
        reason:
          err.message === "rate-limited"
            ? "Software Heritage rate limit reached. Try again later or set SWH_TOKEN."
            : `Software Heritage lookup failed (${err.message}).`,
        nearMatch: { attempted: false, reason: "Skipped because the archive lookup failed." },
      };
    }
  }

  const matches = [];
  const matchedPaths = new Set();
  for (const [swhid, info] of Object.entries(known)) {
    if (!info || !info.known) continue;
    const file = bySwhid.get(swhid);
    if (!file || matchedPaths.has(file.path)) continue;
    matchedPaths.add(file.path);
    matches.push({
      path: file.path,
      language: file.language,
      codeLines: file.codeLines,
      bytes: file.bytes,
      isTest: file.isTest,
      swhid,
      archiveUrl: `${SWH_BROWSE}${swhid}`,
    });
  }
  matches.sort((a, b) => b.codeLines - a.codeLines);

  const matchedLines = matches.reduce((s, m) => s + m.codeLines, 0);
  const checkedLines = entries.reduce((s, e) => s + e.codeLines, 0);

  // Prioritize unmatched files (edited copies), plus up to 3 exact-matched files
  // so GitHub Code Search can surface direct repo links for non-fork verbatim copies.
  const unmatched = entries.filter((e) => !matchedPaths.has(e.path));
  const swhMatched = entries.filter((e) => matchedPaths.has(e.path)).sort((a, b) => b.codeLines - a.codeLines);
  const searchPool = unmatched.length >= 3 ? unmatched : [...unmatched, ...swhMatched.slice(0, 3 - unmatched.length)];
  const nearMatch = await nearMatchSearch(searchPool, ownRepo);

  return {
    available: true,
    serviceUrl: SWH_HOME,
    checked: entries.length,
    matched: matches.length,
    skipped: candidates.length - entries.length,
    matchedLines,
    checkedLines,
    matchedLinePercent: checkedLines ? Math.round((matchedLines / checkedLines) * 1000) / 10 : 0,
    rateLimitRemaining: remaining,
    minCodeLines: MIN_CODE_LINES,
    matches: matches.slice(0, 25),
    nearMatch,
  };
}

module.exports = { checkArchive, gitBlobHash, distinctiveLines };
