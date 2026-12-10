// Parses a class roster: a CSV (or a plain list) of student repository links.
// Column order is not fixed, so headers are matched by name and a headerless
// file still works as long as one column holds GitHub URLs.

const { parseGithubUrl } = require("./github");

const NAME_HEADER = /^(?:student|name|student[\s_-]*name|full[\s_-]*name|author)$/i;
const ID_HEADER = /^(?:id|usn|roll|roll[\s_-]*no|register|registration|student[\s_-]*id|email|username)$/i;
const URL_HEADER = /^(?:repo|url|repo[\s_-]*url|github|github[\s_-]*url|link|repository)$/i;

function splitCsvLine(line) {
  const out = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"') quoted = true;
    else if (ch === "," || ch === ";" || ch === "\t") {
      out.push(field.trim());
      field = "";
    } else field += ch;
  }
  out.push(field.trim());
  return out;
}

function findUrl(cells) {
  for (const cell of cells) {
    if (/github\.com/i.test(cell) && parseGithubUrl(cell)) return cell;
  }
  return null;
}

const MAX_ROSTER_ROWS = 200;

function parseRoster(text) {
  const raw = String(text || "").replace(/^\uFEFF/, "");
  if (!raw.trim()) return { error: "The roster file is empty.", rows: [], skipped: [] };

  const lines = raw.split(/\r\n|\r|\n/).filter((l) => l.trim());
  if (!lines.length) return { error: "The roster file is empty.", rows: [], skipped: [] };

  const firstCells = splitCsvLine(lines[0]);
  const hasHeader = !findUrl(firstCells) && firstCells.some((c) => NAME_HEADER.test(c) || ID_HEADER.test(c) || URL_HEADER.test(c));

  let nameIdx = -1;
  let idIdx = -1;
  let urlIdx = -1;
  if (hasHeader) {
    firstCells.forEach((cell, i) => {
      if (nameIdx === -1 && NAME_HEADER.test(cell)) nameIdx = i;
      else if (idIdx === -1 && ID_HEADER.test(cell)) idIdx = i;
      else if (urlIdx === -1 && URL_HEADER.test(cell)) urlIdx = i;
    });
  }

  const rows = [];
  const skipped = [];
  const seen = new Set();

  for (let i = hasHeader ? 1 : 0; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]);
    const url = (urlIdx !== -1 && parseGithubUrl(cells[urlIdx] || "") ? cells[urlIdx] : null) || findUrl(cells);
    if (!url) {
      skipped.push({ line: i + 1, reason: "no GitHub URL found", text: lines[i].slice(0, 80) });
      continue;
    }
    const parsed = parseGithubUrl(url);
    const canonical = `https://github.com/${parsed.owner}/${parsed.repo}`;
    if (seen.has(canonical.toLowerCase())) {
      skipped.push({ line: i + 1, reason: "duplicate repository", text: canonical });
      continue;
    }
    seen.add(canonical.toLowerCase());

    const others = cells.filter((c) => c && c !== url && !/github\.com/i.test(c));
    rows.push({
      student: (nameIdx !== -1 ? cells[nameIdx] : others[0]) || parsed.owner,
      identifier: (idIdx !== -1 ? cells[idIdx] : others[1]) || null,
      repoUrl: canonical,
    });
    if (rows.length >= MAX_ROSTER_ROWS) {
      if (i + 1 < lines.length) {
        skipped.push({ line: i + 2, reason: `batch capped at ${MAX_ROSTER_ROWS} repositories`, text: `${lines.length - i - 1} more line(s) skipped` });
      }
      break;
    }
  }

  return { rows, skipped, hasHeader };
}

/** Validates rows sent from the class list on the page: [{ student, identifier, repoUrl }]. */
function normalizeRows(input) {
  const rows = [];
  const skipped = [];
  const seen = new Set();
  for (const [i, r] of (Array.isArray(input) ? input : []).entries()) {
    const parsed = parseGithubUrl(String((r && r.repoUrl) || ""));
    if (!parsed) {
      skipped.push({ line: i + 1, reason: "not a GitHub repository link", text: String((r && r.repoUrl) || "").slice(0, 80) });
      continue;
    }
    const canonical = `https://github.com/${parsed.owner}/${parsed.repo}`;
    if (seen.has(canonical.toLowerCase())) {
      skipped.push({ line: i + 1, reason: "duplicate repository", text: canonical });
      continue;
    }
    seen.add(canonical.toLowerCase());
    rows.push({
      student: String(r.student || "").trim().slice(0, 120) || parsed.owner,
      identifier: String(r.identifier || "").trim().slice(0, 60) || null,
      repoUrl: canonical,
    });
    if (rows.length >= MAX_ROSTER_ROWS) break;
  }
  return { rows, skipped };
}

module.exports = { parseRoster, normalizeRows, MAX_ROSTER_ROWS };
