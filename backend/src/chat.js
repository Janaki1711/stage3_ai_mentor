// Instant Offline Faculty Code Search + Structured Answers powered by
// all-MiniLM-L6-v2 + ms-marco-MiniLM-L-6-v2 reranking + static analysis facts.
// Optional on-demand local Ollama prose explanation when explicitly requested.

const { retrieveRelevantChunks } = require("./rag");
const { extractCodeFactsFromChunks } = require("./codeFacts");
const { checkOllamaStatus, streamChatWithOllama } = require("./llm");
const { repairGarbledUtf16String, cleanProseText } = require("./paths");

const CONVERSATIONAL_RE = /^(?:hi|hello|hey|ok|okay|thanks|thank you|continue|more|next|yes|no|help|\?+)$/i;

function isConversationalOnly(question) {
  const clean = String(question || "").trim();
  if (CONVERSATIONAL_RE.test(clean)) return true;
  return clean.split(/\s+/).length <= 1 && clean.length < 5;
}

function trimCleanly(text, maxLen = 220) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || s.length <= maxLen) return s;
  const sub = s.slice(0, maxLen);
  const sentenceEnd = Math.max(sub.lastIndexOf(". "), sub.lastIndexOf("! "), sub.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(maxLen * 0.45)) {
    return sub.slice(0, sentenceEnd + 1).trim();
  }
  const wordEnd = sub.lastIndexOf(" ");
  const clipped = (wordEnd > 40 ? sub.slice(0, wordEnd) : sub).replace(/[,;:\-]+$/, "").trim();
  return `${clipped}...`;
}

function extractLeadingComment(code) {
  const lines = String(code || "").split(/\r?\n/);
  const notes = [];
  for (const raw of lines.slice(0, 14)) {
    const ln = raw.trim();
    if (!ln || /^#!/.test(ln)) continue;
    // Preprocessor lines (#include, #define, #pragma ...) are code, not comments.
    if (/^#\s*(?:include|import|define|pragma|if|ifdef|ifndef|endif|else|undef)\b/.test(ln)) break;
    if (/^(?:\/\/|#|"""|'''|\*|\/\*)/.test(ln)) {
      const cleaned = ln
        .replace(/^\/\*+|\*+\/$|^\*+\s?|^\/\/+\s?|^#+\s?|^"""|"""$|^'''|'''$/g, "")
        .trim();
      if (cleaned && cleaned.length > 8 && !/^[-=*#\/]{3,}$/.test(cleaned)) {
        notes.push(cleaned);
      }
    } else if (notes.length) {
      break;
    } else {
      break;
    }
  }
  return trimCleanly(notes.join(" "), 220);
}

const SIGNATURE_NOISE_RE = /^(?:import|from|using|package|#include|\{|\}|<\/?div\b|export\s+(?:default\s+)?(?:async\s+)?(?:function|class|interface|type)\b|async\s+def\b|def\b)/;

function extractHighlightLine(code, query) {
  const words = String(query || "")
    .toLowerCase()
    .match(/[a-z0-9_]{3,}/g) || [];
  const lines = String(code || "").split(/\r?\n/);
  for (const raw of lines) {
    const ln = raw.trim();
    if (!ln || /^#!/.test(ln) || ln.length < 10 || SIGNATURE_NOISE_RE.test(ln)) continue;
    const low = ln.toLowerCase();
    if (words.some((w) => low.includes(w))) {
      return trimCleanly(ln, 140);
    }
  }
  const meaningful = lines.map((l) => l.trim()).find((l) => l.length > 15 && !/^#!/.test(l) && !SIGNATURE_NOISE_RE.test(l) && !/^(?:\/\/|#)/.test(l));
  return meaningful ? trimCleanly(meaningful, 140) : "";
}

function buildStaticFactSections(result, question) {
  const q = question.toLowerCase();
  const sections = [];
  const onboarding = result.onboarding || {};
  const arch = result.architecture || {};
  const rob = result.robustness || {};
  const secrets = result.secrets || {};
  const testing = result.testing || {};
  const prov = result.provenance || {};
  const auth = result.authorship || {};

  // 1. Flow / Architecture / Project Overview / Features
  // Only for questions about the project as a whole, not every "how" question.
  if (/\b(?:flows?|architect\w*|structures?|overview|pipeline|modules?|entry points?|features?|capabilit\w*|purpose|tech stack|stack|end[- ]to[- ]end|folders?)\b|\bwhat does (?:this|the) (?:project|app|application|system|repo\w*) do\b|\bhow does (?:this|the) (?:project|app|application|system) work\b/.test(q)) {
    const lines = [];
    const cleanPurpose = cleanProseText(onboarding.purpose, 360);
    if (cleanPurpose) lines.push(`- **Purpose:** ${cleanPurpose}`);
    if (onboarding.techStack && onboarding.techStack.length) {
      lines.push(`- **Tech stack:** ${onboarding.techStack.slice(0, 6).join(", ")}`);
    }
    if (arch.visual && arch.visual.layers && arch.visual.layers.length) {
      lines.push(`- **Layers:** ${arch.visual.layers.map((l) => `${l.name} (${l.count})`).join(" -> ")}`);
    }
    if (onboarding.entryPoints && onboarding.entryPoints.length) {
      lines.push(`- **Entry points:** ${onboarding.entryPoints.slice(0, 4).map((e) => `\`${e}\``).join(", ")}`);
    }
    if (onboarding.folderRoles && onboarding.folderRoles.length) {
      const folders = onboarding.folderRoles.filter((f) => f.name !== "(root)").slice(0, 5);
      if (folders.length) {
        lines.push(`- **Key modules:** ${folders.map((f) => `\`${f.name}/\` (${f.files} files)`).join(", ")}`);
      }
    }
    if (lines.length) sections.push({ heading: "Project Flow & Structure (from static analysis)", lines });
  }

  // 2. Errors / Reliability / Swallowed exceptions
  if (/\b(?:errors?|catch|exceptions?|swallow\w*|fail\w*|crash\w*|robust\w*|try|reliab\w*|bugs?)\b/.test(q)) {
    const lines = [];
    const groups = rob.groups || [];
    const swallowed = groups.find((g) => g.type === "swallowed-error");
    if (swallowed) {
      lines.push(`- **Swallowed errors:** ${swallowed.count} empty catch/except blocks across ${swallowed.files} file(s).`);
      for (const s of (swallowed.samples || []).slice(0, 3)) {
        lines.push(`  - \`${s.file}:${s.line}\` — ${s.label}: \`${s.snippet}\``);
      }
    } else if (rob.totalFindings !== undefined) {
      lines.push(`- **Swallowed errors:** 0 empty catch/except blocks detected.`);
    }
    if (rob.structuralCount) {
      lines.push(`- **Syntax/brace warnings:** ${rob.structuralCount} file(s) (${(rob.structuralIssues || []).slice(0, 2).map((x) => `\`${x.file}\`: ${x.issues}`).join("; ")})`);
    }
    if (lines.length) sections.push({ heading: "Error Handling Scan", lines });
  }

  // 3. Input validation / Security / Secrets / Injection
  if (/\b(?:validat\w*|secur\w*|auth\w*|secrets?|tokens?|passwords?|keys?|inject\w*|sanitiz\w*|inputs?|vuln\w*|env|urls?|hardcod\w*)\b/.test(q)) {
    const lines = [];
    lines.push(`- **Committed secrets scan:** ${secrets.total || 0} finding(s) (${secrets.high || 0} high severity).`);
    const secGroups = (rob.groups || []).filter((g) => !/debug|comment/.test(g.type));
    for (const g of secGroups.slice(0, 3)) {
      const sample = g.samples && g.samples[0] ? ` (e.g. \`${g.samples[0].file}:${g.samples[0].line}\`)` : "";
      lines.push(`- **${g.label}:** ${g.count} in ${g.files} file(s)${sample}`);
    }
    if (lines.length) sections.push({ heading: "Security & Validation Scan", lines });
  }

  // 4. Testing & Verification
  if (/\b(?:tests?|assert\w*|pytest|jest|unit|specs?|coverage|verify)\b/.test(q)) {
    const lines = [
      `- **Test suite:** ${testing.testFiles || 0} test file(s), ${testing.testLines || 0} test lines (${testing.testToSourceRatioPercent || 0}% of source lines).`,
    ];
    if (testing.evidence && testing.evidence.cases) {
      lines.push(`- **Evidence:** ${testing.evidence.cases} test cases with ${testing.evidence.assertions} assertions.`);
    }
    if (onboarding.runCommands && onboarding.runCommands.length) {
      lines.push(`- **Commands found in README:** ${onboarding.runCommands.slice(0, 2).map((c) => `\`${c}\``).join(", ")}`);
    }
    sections.push({ heading: "Testing Scan", lines });
  }

  // 5. Fork / Authorship
  if (/\b(?:forks?|authors?|contribut\w*|blame|who wrote|original|commits?)\b/.test(q)) {
    const lines = [];
    if (prov.isFork && prov.postFork) {
      lines.push(`- **Fork contribution:** Forked from \`${prov.parent}\` — ${prov.postFork.codeSharePercent}% post-fork code added (+${prov.postFork.codeAdditions} lines across ${prov.postFork.commitsAhead} commit(s)).`);
    }
    if (auth.contributors && auth.contributors.length) {
      lines.push(`- **Top contributors:** ${auth.contributors.slice(0, 4).map((c) => `${c.name} (${c.percent}%)`).join(", ")}`);
    }
    if (lines.length) sections.push({ heading: "Authorship & Provenance", lines });
  }

  return sections;
}

function buildStructuredAnswer({ result, question, matched, mode }) {
  const parts = [];
  const factSections = buildStaticFactSections(result, question);

  for (const sec of factSections) {
    parts.push(`**${sec.heading}**\n${sec.lines.join("\n")}`);
  }

  if (matched.length) {
    const keyTerms = [...new Set(
      matched
        .slice(0, 4)
        .flatMap((c) => [
          c.symbol && !/^[(<]/.test(c.symbol) ? c.symbol : null,
          ...(String(c.code || "").match(/\b(?:scapy|dpkt|fastapi|websocket|sqlite|react|numpy|pil|sklearn|tcp|udp|icmp|arp|dns|http|json|jwt|pydantic|express)\b/gi) || []),
        ])
        .filter(Boolean)
    )].slice(0, 7);

    const topLines = matched.slice(0, 3).map((c, idx) => {
      const sym = c.symbol && c.symbol !== "(module top-level)" ? ` (\`${c.symbol}\`)` : "";
      const comment = extractLeadingComment(c.code);
      const highlight = comment || extractHighlightLine(c.code, question) || c.summary || "Matched code block";
      const label = idx === 0 ? "Top match" : `Match ${idx + 1}`;
      return `- **${label} — \`${c.file}:${c.startLine}-${c.endLine}\`${sym}:** ${highlight}`;
    });
    if (keyTerms.length) {
      topLines.push(`- **Key symbols / APIs in matches:** ${keyTerms.map((t) => `\`${t}\``).join(", ")}`);
    }
    parts.push(`**Most Relevant Code Locations (${mode})**\n${topLines.join("\n")}`);
  } else {
    parts.push("No matching indexed snippets were found for that query. Try naming a feature, file, or concept in the repository.");
  }

  return parts.join("\n\n");
}

// "Where is it called?", "and the frontend?", "explain that more" — needs the previous question to make sense.
const FOLLOW_UP_RE = /^(?:and|also|then|so|what about|how about|why|where|which|explain|more|same)\b|\b(?:it|its|this|that|these|those|they|them|there|above|previous|same one)\b/i;

// Words that carry no topic of their own.
const NON_TOPIC = new Set(
  "where which what when does doing done called call calls used uses using with from into about also then same more explain tell show give this that these those they them their there here it's its it the and for how why who whom work works working happen happens function functions file files code line lines part parts used defined written please again".split(" ")
);

function isFollowUp(question, history) {
  if (!history || !history.length) return false;
  if (/^(?:and|also|what about|how about|same for|then)\b/i.test(question)) return true;
  if (!FOLLOW_UP_RE.test(question)) return false;
  // "Where is it called?" has no topic of its own; "Which table stores appointments?" does.
  const topicWords = (question.toLowerCase().match(/[a-z_][a-z0-9_]{3,}/g) || []).filter((w) => !NON_TOPIC.has(w));
  return topicWords.length <= 1;
}

/** Previous user questions sent by the page, newest last (bounded and cleaned). */
function cleanHistory(history) {
  return (Array.isArray(history) ? history : [])
    .map((h) => ({ question: String((h && h.question) || "").trim().slice(0, 300), answer: String((h && h.answer) || "").trim().slice(0, 600) }))
    .filter((h) => h.question)
    .slice(-3);
}

const CALL_QUESTION_RE = /\b(?:called|calls?|calling|invoked?|invokes|used|uses|usage|referenced|references?|who uses|triggered)\b/i;

/** Function names the question is about: named in it, or (for a follow-up) named in the previous turn. */
function targetFunctionNames(question, past, followUp, chunks) {
  const symbols = new Map();
  for (const c of chunks) {
    if (c.kind === "function" && c.symbol && !/^[(<]/.test(c.symbol)) symbols.set(String(c.symbol).replace(/\s*\(.*$/, "").toLowerCase(), String(c.symbol).replace(/\s*\(.*$/, ""));
  }
  const pick = (text) => [...new Set((String(text || "").match(/[A-Za-z_][A-Za-z0-9_]{2,}/g) || []).map((t) => symbols.get(t.toLowerCase())).filter(Boolean))];
  let names = pick(question);
  if (!names.length && followUp) {
    const prev = past[past.length - 1];
    names = pick(`${(prev.answer.match(/`[^`]+`/g) || []).join(" ")}`);
    if (!names.length) names = pick(prev.question);
  }
  return names.filter((n) => n !== "main").slice(0, 2);
}

/** Exact call sites of a function in the indexed code (definition excluded). */
function findCallSites(name, chunks) {
  const re = new RegExp(`(?<![\\w.])(?:[\\w]+(?:\\.|->|::))?${name.replace(/[$]/g, "\\$&")}\\s*\\(`);
  const esc = name.replace(/[$]/g, "\\$&");
  // Definitions, including ones whose parameters continue on the next line.
  const defRes = [
    new RegExp(`\\b(?:function|def|fn|func|sub)\\s*\\*?\\s+${esc}\\b`), // JS/Python/Rust/Go
    new RegExp(`\\b${esc}\\s*[:=]\\s*(?:async\\s*)?(?:function\\b|\\([^)]*\\)\\s*=>|\\w+\\s*=>)`), // const x = () =>
    new RegExp(`^\\s*(?:async\\s+)?${esc}\\s*\\([^)]*\\)\\s*\\{`), // class method shorthand
    new RegExp(`^\\s*(?!return\\b|await\\b|else\\b|new\\b)[\\w<>:,*&\\[\\]]+(?:\\s+[\\w<>:,*&\\[\\]]+)*\\s+(?:\\w+::)?${esc}\\s*\\([^;]*$`), // C/C++/Java/C#
  ];
  const defRe = { test: (ln) => defRes.some((r) => r.test(ln)) };
  const sites = [];
  const seen = new Set();
  for (const c of chunks) {
    if (c.kind === "docs" || !c.code) continue;
    const lines = String(c.code).split(/\r?\n/);
    lines.forEach((ln, i) => {
      if (!re.test(ln) || defRe.test(ln.trim()) || /^\s*(?:\/\/|#|\*)/.test(ln)) return;
      const line = (c.startLine || 1) + i;
      const key = `${c.file}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      sites.push({ file: c.file, line, inSymbol: c.symbol && !/^[(<]/.test(c.symbol) ? c.symbol : null, text: ln.trim().slice(0, 140), chunk: c });
    });
  }
  return sites.slice(0, 12);
}

const DB_QUESTION_RE = /\b(?:tables?|database|db|stored?|stores|saved?|saves|written|writes?|inserts?|inserted|updates?|updated|deleted?|queries|query|collections?|models?|schema|persist\w*|records?|rows?)\b/i;

/**
 * Exact database facts for the tables a question mentions: where each table is defined and
 * which functions read or write it (from the analyzer's SQL / query-builder scan).
 */
function databaseSection(result, chunks, question) {
  const cf = result.codeFacts && Array.isArray(result.codeFacts.tables) ? result.codeFacts : extractCodeFactsFromChunks(chunks);
  if (!cf.tableCount && !cf.queryCount) return "";
  const words = (String(question).toLowerCase().match(/[a-z0-9_]{3,}/g) || []).map((w) => w.replace(/s$/, ""));
  const names = [...new Set([...(cf.tables || []).map((t) => t.name), ...(cf.queries || []).map((q) => q.table)])];
  const hit = names.filter((n) => {
    const base = n.toLowerCase().replace(/s$/, "");
    return words.some((w) => w === base || base.split("_").includes(w) || (w.length > 4 && base.includes(w)));
  });
  const enclosing = (file, line) => {
    const c = chunks.find((x) => x.file === file && x.kind === "function" && x.symbol && x.startLine <= line && x.endLine >= line);
    return c ? String(c.symbol).replace(/\s*\(.*$/, "") : null;
  };
  if (!hit.length) {
    if (!/\b(?:tables?|database|db|schema|collections?)\b/i.test(question)) return "";
    const list = names.slice(0, 25).map((n) => `\`${n}\``).join(", ");
    return `**Database tables found in the code (${names.length})**\n- ${list}`;
  }
  const out = [];
  for (const name of hit.slice(0, 3)) {
    const def = (cf.tables || []).find((t) => t.name === name);
    const qs = (cf.queries || []).filter((q) => q.table === name);
    const lines = [];
    if (def) lines.push(`- Defined in \`${def.file}${def.line ? `:${def.line}` : ""}\` (${def.via})`);
    const byVerb = { write: [], read: [] };
    for (const q of qs) (q.verb === "SELECT" ? byVerb.read : byVerb.write).push(q);
    const fmt = (q) => {
      const fn = enclosing(q.file, q.line);
      return `\`${q.file}:${q.line}\`${fn ? ` in \`${fn}\`` : ""} (${q.verb})`;
    };
    if (byVerb.write.length) lines.push(`- Written (insert / update / delete) at: ${byVerb.write.slice(0, 6).map(fmt).join("; ")}${byVerb.write.length > 6 ? ` and ${byVerb.write.length - 6} more` : ""}`);
    if (byVerb.read.length) lines.push(`- Read at: ${byVerb.read.slice(0, 5).map(fmt).join("; ")}${byVerb.read.length > 5 ? ` and ${byVerb.read.length - 5} more` : ""}`);
    if (!qs.length) lines.push("- No queries on this table were found in the indexed code.");
    out.push(`**Table \`${name}\` (exact search)**\n${lines.join("\n")}`);
  }
  return out.join("\n\n");
}

/** "fn (file) uses table X (INSERT), table Y (SELECT)" for the retrieved code. */
function tablesUsedBy(result, chunks, matched) {
  const cf = result.codeFacts && Array.isArray(result.codeFacts.queries) ? result.codeFacts : extractCodeFactsFromChunks(chunks);
  if (!cf.queryCount) return "";
  const lines = [];
  const seen = new Set();
  for (const c of matched) {
    // A long function is stored in parts: use its whole line range.
    const parts = c.symbol && !/^[(<]/.test(c.symbol) ? chunks.filter((x) => x.file === c.file && x.symbol === c.symbol) : [c];
    const from = Math.min(c.startLine, ...parts.map((x) => x.startLine));
    const to = Math.max(c.endLine, ...parts.map((x) => x.endLine));
    const key = `${c.file}:${from}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const qs = (cf.queries || []).filter((q) => q.file === c.file && q.line >= from && q.line <= to);
    if (!qs.length) continue;
    const uses = [...new Set(qs.map((q) => `${q.table} (${q.verb})`))].join(", ");
    lines.push(`- ${c.symbol && !/^[(<]/.test(c.symbol) ? c.symbol : "code"} in ${c.file}: ${uses}`);
  }
  return lines.length ? `Tables used by the code below:\n${lines.slice(0, 6).join("\n")}` : "";
}

async function answerRepoQuestion({ analysisId, result, chunks, question, history }) {
  const cleanQuestion = String(question || "").trim();
  const past = cleanHistory(history);
  const followUp = isFollowUp(cleanQuestion, past);
  // Retrieval uses the previous question too when this one only makes sense with it.
  const searchQuery = followUp ? `${past[past.length - 1].question} ${cleanQuestion}` : cleanQuestion;
  if (!cleanQuestion) {
    const err = new Error("Please enter a question about the repository.");
    err.status = 400;
    throw err;
  }
  if (!chunks || !chunks.length) {
    const err = new Error("This saved analysis does not have indexed code snippets yet. Click Re-analyze to enable Code Chat.");
    err.status = 409;
    throw err;
  }

  if (isConversationalOnly(cleanQuestion)) {
    return {
      analysisId,
      answer:
        "Ask a specific question about this project's features, files, error handling, validation, or workflow — for example:\n" +
        "- *\"Where is user input validated before saving or processing?\"*\n" +
        "- *\"Explain the end-to-end flow of this project.\"*\n" +
        "- *\"Where are errors handled or potentially swallowed?\"*",
      citations: [],
      retrievalMode: "instant",
      model: null,
      llmAvailable: false,
      canExplainWithAi: false,
    };
  }

  const { items: rawMatched, mode } = await retrieveRelevantChunks(chunks, searchQuery, 6);
  const matched = [...rawMatched];
  // README only for questions about the whole project; "how does a patient book" is about code.
  const isOverviewQuery = /\b(?:features?|capabilit\w*|overview|architecture|purpose)\b|\bwhat does (?:this|the) (?:project|app|application|system) do\b/i.test(cleanQuestion);
  if (isOverviewQuery && !matched.some((c) => c.kind === "docs" || /^readme/i.test(c.file || ""))) {
    const readmeChunk = chunks.find((c) => c.kind === "docs" || /^readme/i.test(c.file || ""));
    if (readmeChunk) matched.splice(Math.min(1, matched.length), 0, readmeChunk);
  }
  let finalMatched = matched.slice(0, 6);

  // "Where is X called?" — answered exactly from the code, and the calling code is put first for the AI.
  let callSection = "";
  if (CALL_QUESTION_RE.test(cleanQuestion)) {
    for (const name of targetFunctionNames(cleanQuestion, past, followUp, chunks)) {
      const sites = findCallSites(name, chunks);
      const lines = sites.length
        ? sites.map((s) => `- \`${s.file}:${s.line}\`${s.inSymbol ? ` in \`${s.inSymbol}\`` : ""}: \`${s.text.replace(/`/g, "'")}\``)
        : [`- No calls to \`${name}\` were found in the indexed code (it may be called from a route, a test, or not at all).`];
      callSection += `${callSection ? "\n\n" : ""}**Where \`${name}\` is called (exact search)**\n${lines.join("\n")}`;
      const callerChunks = [...new Set(sites.map((s) => s.chunk))].slice(0, 3);
      finalMatched = [...callerChunks, ...finalMatched.filter((c) => !callerChunks.includes(c))].slice(0, 6);
    }
  }
  if (DB_QUESTION_RE.test(cleanQuestion)) {
    const dbText = databaseSection(result, chunks, searchQuery);
    if (dbText) callSection += `${callSection ? "\n\n" : ""}${dbText}`;
  }
  // For the AI only: which tables each retrieved function reads or writes (so it does not guess table names).
  const tableUse = tablesUsedBy(result, chunks, finalMatched);
  const llmStatus = await checkOllamaStatus();

  const citations = finalMatched.map((c) => ({
    file: c.file,
    startLine: c.startLine,
    endLine: c.endLine,
    symbol: c.symbol || null,
    language: c.language || null,
    code: c.code,
  }));

  const structured = buildStructuredAnswer({ result, question: cleanQuestion, matched: finalMatched, mode });
  const answer = callSection ? `${callSection}\n\n${structured}` : structured;

  return {
    analysisId,
    answer,
    citations,
    retrievalMode: mode,
    followUpOf: followUp ? past[past.length - 1].question : null,
    // Exact facts found without the model (call sites); the page passes them on to the AI explanation.
    aiNotes: [callSection.replace(/\*\*/g, ""), tableUse].filter(Boolean).join("\n\n"),
    model: null,
    llmAvailable: Boolean(llmStatus && llmStatus.available),
    selectedAiModel: llmStatus && llmStatus.available ? llmStatus.selectedModel : null,
    canExplainWithAi: Boolean(llmStatus && llmStatus.available && citations.length),
  };
}

/** The part of a code excerpt around the question's words, so long functions still show the relevant lines. */
function focusExcerpt(code, question, maxChars) {
  const text = String(code || "");
  if (text.length <= maxChars) return text;
  const words = (String(question || "").toLowerCase().match(/[a-z0-9_]{4,}/g) || []).filter((w) => !/^(?:what|where|which|does|this|that|with|from|have|they|there|explain|function|file|code)$/.test(w));
  const lines = text.split(/\r?\n/);
  let best = 0;
  let bestHits = -1;
  for (let i = 0; i < lines.length; i++) {
    const low = lines.slice(i, i + 8).join(" ").toLowerCase();
    const hits = words.reduce((n, w) => n + (low.includes(w) ? 1 : 0), 0);
    if (hits > bestHits) {
      bestHits = hits;
      best = i;
    }
  }
  // Keep the signature (first lines) plus the best window.
  const head = lines.slice(0, 4).join("\n");
  if (bestHits <= 0 || best < 4) return `${text.slice(0, maxChars)}\n...`;
  const window = lines.slice(Math.max(4, best - 3)).join("\n");
  return `${head}\n...\n${window}`.slice(0, maxChars) + "\n...";
}

/** Compact map of the repository: each important file with the functions it defines. */
function buildRepoMap(chunks, maxChars = 1500) {
  const byFile = new Map();
  for (const c of chunks || []) {
    if (c.kind === "docs" || !c.file) continue;
    if (!byFile.has(c.file)) byFile.set(c.file, new Set());
    if (c.symbol && !/^[(<]/.test(c.symbol)) byFile.get(c.file).add(String(c.symbol).replace(/\s*\(.*$/, ""));
  }
  const files = [...byFile.entries()].sort((a, b) => b[1].size - a[1].size);
  const lines = [];
  let used = 0;
  for (const [file, fns] of files) {
    const line = `- ${file}${fns.size ? `: ${[...fns].slice(0, 12).join(", ")}${fns.size > 12 ? ", ..." : ""}` : ""}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  return lines.join("\n");
}

const CODE_NAME_RE = /`([^`\n]{2,80})`|\b([A-Za-z_][A-Za-z0-9_]*(?:[A-Z][a-z0-9]+|_[a-z0-9]+)+)\s*\(|\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(\)/g;

/** Names the answer presents as code (backticks, calls, camelCase/snake_case) that do not exist anywhere in the repository. */
function findUnknownNames(answer, chunks) {
  const corpus = new Set();
  for (const c of chunks || []) {
    if (c.file) {
      corpus.add(c.file.toLowerCase());
      corpus.add(c.file.split("/").pop().toLowerCase());
    }
    for (const tok of String(`${c.symbol || ""} ${c.code || ""}`).match(/[A-Za-z_][A-Za-z0-9_]*/g) || []) corpus.add(tok.toLowerCase());
  }
  const unknown = new Set();
  let m;
  CODE_NAME_RE.lastIndex = 0;
  while ((m = CODE_NAME_RE.exec(String(answer || "")))) {
    const raw = (m[1] || m[2] || m[3] || "").trim();
    if (!raw || /\s/.test(raw.replace(/\(.*\)$/, "")) || /^\[?\w[\w./-]*:\d/.test(raw)) continue; // phrases and file:line refs
    const name = raw.replace(/\(.*\)$/, "").replace(/^[./]+/, "");
    // Only check things shaped like a file or identifier; `$HOME`, `2>&1`, `%jobId%` are syntax examples.
    if (!/^[A-Za-z_][\w./:-]*$/.test(name)) continue;
    if (name.length < 3 || /^(?:true|false|null|none|json|http|https|api|get|post|put|delete|sql|html|css|js|ts|cpp|python)$/i.test(name)) continue;
    const parts = name.split(/[.:/]+/).filter(Boolean);
    const known = corpus.has(name.toLowerCase()) || parts.every((p) => corpus.has(p.toLowerCase()) || /^\w{1,2}$/.test(p));
    if (!known) unknown.add(name);
  }
  return [...unknown].slice(0, 8);
}

const FEATURE_QUESTION_RE = /\b(?:features?|capabilit\w*|functionalit\w*|what (?:does|can) (?:this|the|it)\b|what is (?:this|the) project|overview|purpose|commands?)\b/i;

/** The README's feature/usage list (or its opening), for "what are the features?" questions. */
function readmeHighlights(chunks, maxChars = 1200) {
  const readme = (chunks || []).find((c) => /(^|\/)readme(\.\w+)?$/i.test(c.file || ""));
  if (!readme) return "";
  const lines = String(readme.code || "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,4}\s*.*\b(features?|what it does|capabilities|commands|usage|highlights)\b/i.test(l));
  let picked = [];
  if (start !== -1) {
    for (let i = start; i < lines.length; i++) {
      if (i > start && /^#{1,2}\s/.test(lines[i]) && picked.length > 3) break;
      picked.push(lines[i]);
    }
  } else {
    picked = lines;
  }
  return picked
    .filter((l) => !/^\s*(?:!\[|<img|\[!\[|```)/.test(l))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, maxChars);
}

/**
 * Streams a short local Ollama explanation grounded in the retrieved code, a map of the
 * repository's real files and functions, and (for follow-ups) the previous question.
 */
async function streamAiExplanation({ result, chunks, question, citations, history, model, notes, onMeta, onToken, signal }) {
  const cleanQuestion = String(question || "").trim();
  const cites = Array.isArray(citations) ? citations : [];
  if (!cleanQuestion || !cites.length) {
    const err = new Error("Question and code citations are required for AI explanation.");
    err.status = 400;
    throw err;
  }

  const onboarding = result.onboarding || {};
  const projectHeader = [
    `Repo: ${(result.repo && result.repo.fullName) || "unknown"}`,
    onboarding.purpose ? `Overview: ${cleanProseText(onboarding.purpose, 220)}` : "",
    onboarding.techStack && onboarding.techStack.length ? `Stack: ${onboarding.techStack.slice(0, 6).join(", ")}` : "",
    onboarding.entryPoints && onboarding.entryPoints.length ? `Entry points: ${onboarding.entryPoints.slice(0, 3).join(", ")}` : "",
    FEATURE_QUESTION_RE.test(cleanQuestion) && readmeHighlights(chunks)
      ? `README (features as the student describes them; check them against the code):\n${readmeHighlights(chunks)}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");

  // Best-scored excerpts first (retrieval order), at most two per file, skipping pure import blocks.
  const picked = [];
  const perFile = new Map();
  for (const c of cites) {
    const n = perFile.get(c.file) || 0;
    const importOnly = /^(?:\s*(?:#include|#import|import\b|using\b|from\s+\S+\s+import|const\s+\w+\s*=\s*require\().*\n?){3,}/.test(String(c.code || ""));
    if (n >= 2 || (importOnly && cites.length > 3)) continue;
    perFile.set(c.file, n + 1);
    picked.push(c);
    if (picked.length >= 4) break;
  }
  const contextText = picked
    .map((c, idx) => {
      const header = `[${idx + 1}] ${c.file}:${c.startLine}-${c.endLine}${c.symbol ? ` (${c.symbol})` : ""}`;
      return `${header}\n\`\`\`${c.language || ""}\n${focusExcerpt(c.code, cleanQuestion, 1100)}\n\`\`\``;
    })
    .join("\n\n");
  const repoMap = buildRepoMap(chunks);

  const llmStatus = await checkOllamaStatus();
  if (!llmStatus.available) {
    const err = new Error(llmStatus.reason);
    err.status = 503;
    throw err;
  }
  // Use the model the user picked when it is installed; otherwise the default choice.
  const activeModel = model && llmStatus.models.includes(model) ? model : llmStatus.selectedModel;
  if (onMeta) onMeta({ model: activeModel });

  const past = cleanHistory(history);
  const followUp = isFollowUp(cleanQuestion, past);
  const messages = [
    {
      role: "system",
      content: [
        "You explain a student's software project to a university teacher.",
        "Answer ONLY from the REPOSITORY MAP and CODE EXCERPTS you are given.",
        "Rules:",
        "- Use only file and function names that appear in the map or the excerpts, spelled exactly. Never invent a name.",
        "- If the excerpts do not show the answer, say which file or function most likely has it according to the map, and say you are not certain.",
        "- Answer in 2-5 short bullet points. Put file and function names in backticks and cite excerpts as [1], [2].",
        "- Describe what the CODE does, not what a user clicks. For \"how does X work\" questions, name the parts in order: page/component -> API call -> route handler -> service function -> table.",
        "- If EXACT FACTS are given, base the answer on them first.",
        "- No introductions, no repeating the question. Every bullet must say something different; never repeat a sentence.",
        "- For \"what are the features\" questions, list distinct features (one per bullet) and name the file or function that implements each.",
      ].join("\n"),
    },
  ];
  if (followUp) {
    const prev = past[past.length - 1];
    messages.push({ role: "user", content: prev.question });
    if (prev.answer) messages.push({ role: "assistant", content: prev.answer });
  }
  messages.push({
    role: "user",
    // Exact facts go last, right before the question: small models follow what they read most recently.
    content: `${projectHeader}\n\nREPOSITORY MAP (files and the functions they define):\n${repoMap}\n\nCODE EXCERPTS:\n${contextText}\n\n${
      notes ? `EXACT FACTS (from a search of the code; your answer MUST agree with these):\n${String(notes).slice(0, 1800)}\n\n` : ""
    }Question: ${cleanQuestion}`,
  });

  // Small models sometimes get stuck repeating one line. Drop repeated lines as they stream
  // and stop the model once it is clearly looping.
  const loopStop = new AbortController();
  const combinedSignal = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, loopStop.signal]) : loopStop.signal;
  const seen = new Set();
  let pending = "";
  let kept = "";
  let repeats = 0;
  const lineKey = (line) => line.toLowerCase().replace(/^[\s\-*\d.)]+/, "").replace(/[^a-z0-9]+/g, " ").trim();
  const emitLine = (line, final) => {
    const key = lineKey(line);
    if (key.length >= 12 && seen.has(key)) {
      repeats++;
      if (repeats >= 2) loopStop.abort();
      return;
    }
    if (key.length >= 12) seen.add(key);
    const out = final ? line : `${line}\n`;
    kept += out;
    onToken(out);
  };
  const guardedToken = (delta) => {
    if (loopStop.signal.aborted) return;
    pending += delta;
    let nl;
    while ((nl = pending.indexOf("\n")) !== -1 && !loopStop.signal.aborted) {
      emitLine(pending.slice(0, nl), false);
      pending = pending.slice(nl + 1);
    }
  };

  let replyModel = activeModel;
  try {
    const reply = await streamChatWithOllama(
      messages,
      { model: activeModel, timeoutMs: 180000, numPredict: 320, numCtx: 4096, temperature: 0.1, repeatPenalty: 1.15, repeatLastN: 256, signal: combinedSignal },
      guardedToken
    );
    replyModel = reply.model;
  } catch (err) {
    // Our own loop stop is a normal end; a user Stop or a real error is not.
    if (!loopStop.signal.aborted || (signal && signal.aborted)) throw err;
  }
  if (pending && !loopStop.signal.aborted) emitLine(pending, true);
  const content = kept.trim();
  return { model: replyModel, content, unknownNames: findUnknownNames(content, chunks) };
}

module.exports = { answerRepoQuestion, streamAiExplanation, findUnknownNames, buildRepoMap };
