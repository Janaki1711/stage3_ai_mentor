// Checks whether a submission's source files already exist in the Software
// Heritage public archive (250M+ archived repositories).
//
// A file's SWHID content hash is git's own blob hash, so it can be computed
// locally and checked in one batched request. A match proves the exact bytes
// are published somewhere public; it does not by itself prove copying, so the
// result links to the archive for the grader to investigate.

const crypto = require("crypto");

const API = "https://archive.softwareheritage.org/api/1/known/";
const BROWSE = "https://archive.softwareheritage.org/";
const BATCH = 500;
const MAX_FILES = 400;
const TIMEOUT_MS = 25000;
// Below this a match is meaningless: tiny files and stubs collide with
// everything. Roughly 15+ lines of real code.
const MIN_BYTES = 400;
const MIN_CODE_LINES = 15;

function gitBlobHash(buffer) {
  const hash = crypto.createHash("sha1");
  hash.update(`blob ${buffer.length}\0`);
  hash.update(buffer);
  return hash.digest("hex");
}

async function queryKnown(swhids) {
  const res = await fetch(API, {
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

// candidates: [{ path, abs, codeLines, isTest, language }]
async function checkArchive(candidates) {
  const eligible = candidates.filter((c) => c.codeLines >= MIN_CODE_LINES);
  if (!eligible.length) {
    return { available: true, checked: 0, matched: 0, skipped: candidates.length, matches: [], reason: "No files large enough to check." };
  }

  const fs = require("fs");
  const entries = [];
  for (const c of eligible.slice(0, MAX_FILES)) {
    let buf;
    try {
      buf = fs.readFileSync(c.abs);
    } catch {
      continue;
    }
    if (buf.length < MIN_BYTES) continue;
    entries.push({ ...c, bytes: buf.length, sha1Git: gitBlobHash(buf) });
  }
  if (!entries.length) {
    return { available: true, checked: 0, matched: 0, skipped: candidates.length, matches: [], reason: "No files large enough to check." };
  }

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
            ? "Software Heritage rate limit reached (120 requests/hour). Try again later or set SWH_TOKEN."
            : `Software Heritage lookup failed (${err.message}).`,
      };
    }
  }

  const matches = [];
  for (const [swhid, info] of Object.entries(known)) {
    if (!info || !info.known) continue;
    const file = bySwhid.get(swhid);
    if (!file) continue;
    matches.push({
      path: file.path,
      language: file.language,
      codeLines: file.codeLines,
      bytes: file.bytes,
      isTest: file.isTest,
      swhid,
      archiveUrl: `${BROWSE}${swhid}`,
    });
  }
  matches.sort((a, b) => b.codeLines - a.codeLines);

  const matchedLines = matches.reduce((s, m) => s + m.codeLines, 0);
  const checkedLines = entries.reduce((s, e) => s + e.codeLines, 0);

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
  };
}

module.exports = { checkArchive, gitBlobHash };
