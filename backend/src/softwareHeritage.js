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

const SWH_API = "https://archive.softwareheritage.org/api/1/known/";
const SWH_BROWSE = "https://archive.softwareheritage.org/";
const BATCH = 500;
const MAX_FILES = 400;
const TIMEOUT_MS = 25000;
const MIN_BYTES = 400;
const MIN_CODE_LINES = 15;

// GitHub code search allows 10 requests per minute.
const SEARCH_MAX_FILES = 6;
const SEARCH_LINES_PER_FILE = 2;
const SEARCH_GAP_MS = 6500;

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

async function searchPhrase(phrase, token) {
  const url = `https://api.github.com/search/code?q=${encodeURIComponent(`"${phrase}"`)}&per_page=30`;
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
  return (body.items || []).map((i) => ({ repo: i.repository.full_name, path: i.path, url: i.html_url }));
}

// Searches distinctive lines of files with no exact match and groups the hits
// by repository. A repository that matches several lines of one file, or lines
// from several files, is a likely source.
async function nearMatchSearch(files, ownRepo) {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    return { attempted: false, reason: "Set GITHUB_TOKEN to enable near-match search (GitHub code search requires authentication)." };
  }

  const fs = require("fs");
  const own = String(ownRepo || "").toLowerCase();
  const tally = new Map();
  let queries = 0;
  let failed = null;

  const targets = [...files].sort((a, b) => b.codeLines - a.codeLines).slice(0, SEARCH_MAX_FILES);
  outer: for (const file of targets) {
    let text;
    try {
      text = fs.readFileSync(file.abs, "utf8");
    } catch {
      continue;
    }
    for (const phrase of distinctiveLines(text, SEARCH_LINES_PER_FILE)) {
      if (queries > 0) await sleep(SEARCH_GAP_MS);
      queries++;
      let hits;
      try {
        hits = await searchPhrase(phrase, token);
      } catch (err) {
        failed = err.message === "rate-limited" ? "GitHub code search rate limit reached." : `Code search failed (${err.message}).`;
        break outer;
      }
      const repos = new Set();
      for (const h of hits) {
        if (h.repo.toLowerCase() === own || repos.has(h.repo)) continue;
        repos.add(h.repo);
        const entry = tally.get(h.repo) || { repo: h.repo, files: new Map(), lines: 0, example: h.url };
        entry.lines++;
        const set = entry.files.get(file.path) || new Set();
        set.add(phrase);
        entry.files.set(file.path, set);
        tally.set(h.repo, entry);
      }
    }
  }

  const candidates = [...tally.values()]
    // One line landing in many repositories is a common idiom; only repositories
    // that match more than one distinctive line are worth reporting.
    .filter((c) => c.lines >= 2)
    .map((c) => ({
      repo: c.repo,
      url: `https://github.com/${c.repo}`,
      matchedLines: c.lines,
      matchedFiles: [...c.files.keys()],
      example: c.example,
    }))
    .sort((a, b) => b.matchedLines - a.matchedLines)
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
    available: true, checked: 0, matched: 0, skipped: candidates.length, matches: [], reason,
    nearMatch: { attempted: false, reason: "No files were large enough to search." },
  });
  if (!eligible.length) return empty("No files large enough to check.");

  const fs = require("fs");
  const tracked = git ? await trackedBlobHashes(git) : new Map();
  const entries = [];
  for (const c of eligible.slice(0, MAX_FILES)) {
    let size;
    let sha;
    try {
      const buf = fs.readFileSync(c.abs);
      size = buf.length;
      sha = tracked.get(c.path) || gitBlobHash(buf);
    } catch {
      continue;
    }
    if (size < MIN_BYTES) continue;
    entries.push({ ...c, bytes: size, sha1Git: sha });
  }
  if (!entries.length) return empty("No files large enough to check.");

  const bySwhid = new Map();
  for (const e of entries) bySwhid.set(`swh:1:cnt:${e.sha1Git}`, e);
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
    if (!file) continue;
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

  // Files that matched exactly already have their origin; search the rest for
  // edited copies.
  const nearMatch = await nearMatchSearch(entries.filter((e) => !matchedPaths.has(e.path)), ownRepo);

  return {
    available: true,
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
