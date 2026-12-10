const fs = require("fs");
const path = require("path");
const { readTextFileSync } = require("./paths");

const MAX_CHUNKS = 450;
// Extra room only for the later parts of long functions; whole-file coverage comes first.
const MAX_CONTINUATION_CHUNKS = 150;
const MAX_CHUNK_CHARS = 2200;
const BLOCK_LINES = 45;
const BLOCK_OVERLAP = 8;

function splitCamelAndSnake(text) {
  return String(text || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_/.-]+/g, " ")
    .trim();
}

function buildSearchText(chunk) {
  const parts = [
    `File ${splitCamelAndSnake(chunk.file)}`,
    chunk.language ? `Language ${chunk.language}` : "",
    chunk.symbol ? `Function ${splitCamelAndSnake(chunk.symbol)} (${chunk.symbol})` : "",
    chunk.calls && chunk.calls.length ? `Calls ${chunk.calls.slice(0, 8).join(", ")}` : "",
    chunk.summary ? `Summary ${chunk.summary}` : "",
    chunk.code.slice(0, 750),
  ];
  return parts.filter(Boolean).join(" | ");
}

function clipCode(lines, start1, end1) {
  const s = Math.max(0, start1 - 1);
  const e = Math.min(lines.length, end1);
  const raw = lines.slice(s, e).join("\n");
  if (raw.length <= MAX_CHUNK_CHARS) return { text: raw, endLine: e };
  const clipped = raw.slice(0, MAX_CHUNK_CHARS);
  const lastNl = clipped.lastIndexOf("\n");
  const text = lastNl > 200 ? clipped.slice(0, lastNl) : clipped;
  const lineCount = text.split("\n").length;
  return { text, endLine: s + lineCount };
}

/**
 * Extracts bounded function, module-block, and README chunks from a cloned
 * repository before tempDir cleanup so Viva and AI Code Chat remain grounded.
 */
function extractCodeChunks(rootDir, { allRel, fileRecords, fnStats, readmeFile }) {
  const chunks = [];
  const continuations = []; // later parts of long functions, added after every file is covered
  const fnByFile = new Map();
  for (const fn of fnStats || []) {
    if (fn.virtual) continue;
    const list = fnByFile.get(fn.file) || [];
    list.push(fn);
    fnByFile.set(fn.file, list);
  }

  // 1. README gives high-level domain context for RAG and Viva.
  if (readmeFile) {
    try {
      const text = readTextFileSync(path.join(rootDir, readmeFile)).slice(0, 3500);
      if (text.trim()) {
        const lines = text.split(/\r?\n/);
        chunks.push({
          file: readmeFile,
          startLine: 1,
          endLine: lines.length,
          symbol: "README",
          language: "Markdown",
          kind: "docs",
          summary: "Project README documentation",
          code: text.slice(0, MAX_CHUNK_CHARS),
          calls: [],
        });
      }
    } catch {
      // skip unreadable readme
    }
  }

  // Prioritize source files over test files so core logic stays within MAX_CHUNKS.
  const sourceTargets = (fileRecords || [])
    .filter((f) => f.category === "source" || f.category === "scripts")
    .sort((a, b) => b.codeLines - a.codeLines);

  for (const f of sourceTargets) {
    if (chunks.length >= MAX_CHUNKS) break;
    let raw;
    try {
      raw = readTextFileSync(path.join(rootDir, f.path));
    } catch {
      continue;
    }
    const lines = raw.split(/\r\n|\r|\n/);
    const fns = (fnByFile.get(f.path) || []).filter((fn) => fn.length >= 4 || fn.complexity >= 2);

    if (fns.length > 0) {
      // Capture module header / routes / exports above the first function.
      const firstLine = fns[0].line;
      if (firstLine > 12) {
        const { text, endLine } = clipCode(lines, 1, Math.min(firstLine - 1, BLOCK_LINES));
        if (text.trim().length > 40) {
          chunks.push({
            file: f.path,
            startLine: 1,
            endLine,
            symbol: "(module top-level)",
            language: f.language,
            kind: "module",
            summary: "Imports, constants, routes, or top-level setup",
            code: text,
            calls: [],
          });
        }
      }
      for (const fn of fns) {
        if (chunks.length >= MAX_CHUNKS) break;
        const fnEnd = fn.endLine || fn.line + fn.length - 1;
        const { text, endLine } = clipCode(lines, fn.line, fnEnd);
        chunks.push({
          file: f.path,
          startLine: fn.line,
          endLine,
          symbol: fn.name,
          language: f.language,
          kind: "function",
          summary: fn.summary || "",
          code: text,
          calls: fn.calls || [],
        });
        // Long functions: keep the rest searchable too (up to two more parts), so queries and
        // calls near the end of a function are not lost.
        let partStart = endLine + 1;
        for (let part = 2; part <= 3 && partStart <= fnEnd && continuations.length < MAX_CONTINUATION_CHUNKS; part++) {
          const rest = clipCode(lines, partStart, fnEnd);
          if (rest.text.trim().length < 40) break;
          continuations.push({
            file: f.path,
            startLine: partStart,
            endLine: rest.endLine,
            symbol: fn.name,
            language: f.language,
            kind: "function",
            summary: `${fn.name} (continued, part ${part})`,
            code: rest.text,
            calls: [],
          });
          partStart = rest.endLine + 1;
        }
      }
    } else {
      for (let i = 0; i < lines.length && chunks.length < MAX_CHUNKS; i += BLOCK_LINES - BLOCK_OVERLAP) {
        const { text, endLine } = clipCode(lines, i + 1, i + BLOCK_LINES);
        if (text.trim().length < 40) continue;
        chunks.push({
          file: f.path,
          startLine: i + 1,
          endLine,
          symbol: null,
          language: f.language,
          kind: "block",
          summary: "",
          code: text,
          calls: [],
        });
      }
    }
  }

  // Fallback for markup-only or small script repos if still few chunks.
  if (chunks.length < 15 && allRel) {
    for (const f of (fileRecords || []).filter((r) => r.category === "markup" || r.category === "tests").slice(0, 12)) {
      if (chunks.length >= MAX_CHUNKS) break;
      try {
        const lines = readTextFileSync(path.join(rootDir, f.path)).split(/\r\n|\r|\n/);
        const { text, endLine } = clipCode(lines, 1, BLOCK_LINES);
        if (text.trim().length < 40) continue;
        chunks.push({
          file: f.path,
          startLine: 1,
          endLine,
          symbol: null,
          language: f.language,
          kind: f.category,
          summary: "",
          code: text,
          calls: [],
        });
      } catch {
        // skip
      }
    }
  }

  return chunks.concat(continuations).map((c) => ({ ...c, searchText: buildSearchText(c) }));
}

module.exports = { extractCodeChunks, splitCamelAndSnake, buildSearchText };
