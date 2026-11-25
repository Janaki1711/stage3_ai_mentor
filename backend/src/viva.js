// Builds an oral-defence and MCQ sheet from the submission itself.
//
// The questions test whether the student understands how the system is put
// together, not whether they remember a parameter list. Each one is grounded
// in something the analyzer measured from the code: who calls whom, what a
// function's own docstring claims, whether it handles errors, what it
// touches outside itself. git blame then names who should answer it.

const MAX_FUNCTIONS = 8;
const MAX_MCQ = 8;

async function blameRange(git, file, startLine, endLine) {
  let out;
  try {
    out = await git.raw(["blame", "--line-porcelain", "-L", `${startLine},${endLine}`, "HEAD", "--", file]);
  } catch {
    return null;
  }
  const authors = new Map();
  let earliest = null;
  let latest = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("author ")) {
      const name = line.slice(7).trim();
      authors.set(name, (authors.get(name) || 0) + 1);
    } else if (line.startsWith("author-time ")) {
      const t = parseInt(line.slice(12).trim(), 10) * 1000;
      if (!Number.isNaN(t)) {
        earliest = earliest === null ? t : Math.min(earliest, t);
        latest = latest === null ? t : Math.max(latest, t);
      }
    }
  }
  if (!authors.size) return null;
  const ranked = [...authors.entries()].sort((a, b) => b[1] - a[1]);
  const total = ranked.reduce((s, [, n]) => s + n, 0);
  return {
    primaryAuthor: ranked[0][0],
    authorShare: Math.round((ranked[0][1] / total) * 1000) / 10,
    authors: ranked.slice(0, 4).map(([name, lines]) => ({ name, lines })),
    firstWritten: earliest ? new Date(earliest).toISOString().slice(0, 10) : null,
    lastTouched: latest ? new Date(latest).toISOString().slice(0, 10) : null,
  };
}

// ---------------------------------------------------------------------------
// Call graph
// ---------------------------------------------------------------------------
function buildCallGraph(functions) {
  const byName = new Map();
  for (const f of functions) {
    const list = byName.get(f.name) || [];
    list.push(f);
    byName.set(f.name, list);
  }
  const callers = new Map();
  for (const f of functions) {
    for (const callee of f.calls || []) {
      if (!byName.has(callee)) continue;
      const set = callers.get(callee) || new Set();
      set.add(f.name);
      callers.set(callee, set);
    }
  }
  const internalCalls = (f) => (f.calls || []).filter((c) => byName.has(c) && c !== f.name);
  return { byName, callers, internalCalls };
}

const shortFile = (p) => p.split("/").slice(-2).join("/");
const list = (arr, max = 4) => {
  const shown = arr.slice(0, max).map((a) => `\`${a}\``);
  return shown.join(", ") + (arr.length > max ? ` and ${arr.length - max} more` : "");
};

// ---------------------------------------------------------------------------
// Open questions
// ---------------------------------------------------------------------------
function openQuestions(fn, graph) {
  const q = [];
  const where = `${fn.file}:${fn.line}`;
  const callees = graph.internalCalls(fn);
  const callers = [...(graph.callers.get(fn.name) || [])].filter((n) => n !== fn.name);

  // 1. Purpose and place in the system
  if (callers.length) {
    q.push({
      kind: "design",
      question: `\`${fn.name}\` (${where}) is called from ${list(callers)}. What responsibility does it take off those callers, and what would break if it were deleted?`,
      expected: `Should state its single responsibility and name what depends on it. ${callers.length} caller(s) were found, so a clear answer lists them and the behaviour each relies on.`,
    });
  } else {
    q.push({
      kind: "design",
      question: `Nothing else in the project calls \`${fn.name}\` (${where}) directly. How does it get invoked at runtime, and who or what triggers it?`,
      expected: `Should explain the entry point: a command-line flag, a button or event handler, a framework hook, or a script run by hand. If it is never invoked, they should admit that it is dead code.`,
    });
  }

  // 2. Collaboration with other parts
  if (callees.length >= 2) {
    q.push({
      kind: "design",
      question: `\`${fn.name}\` delegates to ${list(callees)}. Describe the order they run in and why the work is split this way instead of being written inline.`,
      expected: `Should walk the sequence and justify the boundaries between the pieces. This function calls ${callees.length} other function(s) from this project, so the answer should name the data passed between them.`,
    });
  }

  // 3. The author's own stated intent against what the code does
  if (fn.summary) {
    q.push({
      kind: "intent",
      question: `The comment on \`${fn.name}\` says: "${fn.summary}" Does the code fully do that? Point to a case it does not cover or handles differently.`,
      expected: `Should compare the claim with the implementation and find a real gap, such as an unhandled input or a side effect the comment leaves out. Repeating the comment back is not an answer.`,
    });
  } else {
    q.push({
      kind: "intent",
      question: `\`${fn.name}\` has no comment or docstring. In two sentences, write the documentation you would put on it, including what it returns and what it assumes about its inputs.`,
      expected: `A student who wrote it can state purpose, inputs, outputs and assumptions at once. Hesitation, or a restatement of the function name, suggests they do not know what it is for.`,
    });
  }

  // 4. Failure behaviour
  if (fn.traits && fn.traits.io && !fn.traits.handlesErrors) {
    q.push({
      kind: "robustness",
      question: `\`${fn.name}\` talks to something outside the program (a file, process, network or database) but contains no error handling. What happens when that call fails, and how should the function respond?`,
      expected: `Should identify the external call, name a realistic failure (missing file, timeout, bad exit status) and describe what the user sees today and what it should do instead.`,
    });
  } else if (fn.traits && fn.traits.handlesErrors) {
    q.push({
      kind: "robustness",
      question: `\`${fn.name}\` catches errors. Which failure is it guarding against, and why is it right to recover there rather than let the caller decide?`,
      expected: `Should name the specific exception and justify the recovery point. "In case something goes wrong" without a concrete failure is a weak answer.`,
    });
  } else {
    q.push({
      kind: "robustness",
      question: `What is the worst input you could pass to \`${fn.name}\`? Describe what it does with it and whether the result is correct, an error, or silently wrong.`,
      expected: `Should produce a concrete adversarial input (empty, boundary value, wrong type) and trace the real behaviour rather than a generic "invalid data" answer.`,
    });
  }

  // 5. Trade-offs, only when the function is genuinely hard to follow
  if (fn.length > 60 || fn.nesting >= 4 || fn.complexity >= 15) {
    q.push({
      kind: "tradeoff",
      question: `\`${fn.name}\` is one of the hardest functions to follow in this project. If you had to split it into two or three pieces, where would the seams go and what would each piece be named?`,
      expected: `Should propose cohesive boundaries and sensible names, showing they understand which parts are independent. Splitting at arbitrary line counts shows they do not.`,
    });
  }

  return q;
}

// ---------------------------------------------------------------------------
// Multiple-choice questions with an answer key derived from the code
// ---------------------------------------------------------------------------
function shuffleDeterministic(items, seed) {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function hash(str) {
  let h = 7;
  for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
  return h;
}

function makeMcq(stem, correct, distractors, explanation, seed) {
  const options = [...new Set([correct, ...distractors])].slice(0, 4);
  if (options.length < 3) return null;
  const shuffled = shuffleDeterministic(options, hash(seed));
  return {
    question: stem,
    options: shuffled.map((text, i) => ({ letter: "ABCD"[i], text })),
    answer: "ABCD"[shuffled.indexOf(correct)],
    explanation,
  };
}

function buildMcqs(functions, graph) {
  const mcqs = [];
  const used = functions.filter((f) => (graph.callers.get(f.name) || new Set()).size > 0);

  // Which function calls this one?
  for (const f of used.slice(0, 4)) {
    const callers = [...graph.callers.get(f.name)].filter((n) => n !== f.name);
    if (!callers.length) continue;
    const others = functions.map((x) => x.name).filter((n) => n !== f.name && !callers.includes(n));
    const q = makeMcq(
      `In \`${shortFile(f.file)}\`, which function calls \`${f.name}\`?`,
      callers[0],
      shuffleDeterministic(others, hash(f.name)).slice(0, 3),
      `\`${callers[0]}\` contains a call to \`${f.name}\`.`,
      `caller-${f.name}`
    );
    if (q) mcqs.push({ ...q, topic: "Call structure", about: `${f.file}:${f.line}` });
  }

  // Does this function handle failure?
  for (const f of functions.filter((x) => x.traits && x.traits.io).slice(0, 2)) {
    const handles = f.traits.handlesErrors;
    const q = makeMcq(
      `\`${f.name}\` performs input/output outside the program. How does it deal with the call failing?`,
      handles ? "It catches the error and recovers or reports it" : "It does not handle the error, so the exception reaches the caller",
      handles
        ? ["It does not handle the error", "It exits the whole program immediately", "It retries forever with no limit"]
        : ["It catches the error and recovers or reports it", "It validates the input first so failure cannot happen", "It logs the error and continues silently"],
      handles ? `The body contains a try/catch or except block.` : `No try/catch or except block appears in the function body.`,
      `io-${f.name}`
    );
    if (q) mcqs.push({ ...q, topic: "Error handling", about: `${f.file}:${f.line}` });
  }

  // How much does it delegate?
  for (const f of functions.slice(0, 6)) {
    const callees = graph.internalCalls(f);
    if (callees.length < 2) continue;
    const real = callees.length;
    const q = makeMcq(
      `How many other functions defined in this project does \`${f.name}\` call?`,
      String(real),
      [String(real + 1), String(Math.max(0, real - 1)), String(real + 3)],
      `\`${f.name}\` calls ${list(callees, 6)}.`,
      `delegate-${f.name}`
    );
    if (q) mcqs.push({ ...q, topic: "Decomposition", about: `${f.file}:${f.line}` });
  }

  // Which function is the hardest to follow?
  if (functions.length >= 4) {
    const top = [...functions].sort((a, b) => b.complexity - a.complexity);
    const q = makeMcq(
      `Which of these functions has the most branching logic (highest cyclomatic complexity) in the project?`,
      top[0].name,
      top.slice(-3).map((f) => f.name),
      `\`${top[0].name}\` has complexity ${top[0].complexity}, the highest among the functions listed.`,
      "hardest"
    );
    if (q) mcqs.push({ ...q, topic: "Code structure", about: `${top[0].file}:${top[0].line}` });
  }

  return mcqs.slice(0, MAX_MCQ);
}

// ---------------------------------------------------------------------------
async function buildVivaSheet(git, functions, { hasHistory }) {
  const graph = buildCallGraph(functions);

  const candidates = [...functions]
    .filter((f) => f.complexity >= 4 || f.length >= 30 || graph.internalCalls(f).length >= 2)
    .sort((a, b) => {
      const score = (f) => f.complexity * 2 + f.length / 10 + graph.internalCalls(f).length * 3 + (graph.callers.get(f.name) || new Set()).size * 2;
      return score(b) - score(a);
    })
    .slice(0, MAX_FUNCTIONS);

  if (!candidates.length) {
    return { available: false, reason: "No functions complex enough to build defence questions from.", items: [], mcqs: [] };
  }

  const items = [];
  for (const fn of candidates) {
    const blame = hasHistory ? await blameRange(git, fn.file, fn.line, fn.endLine || fn.line + Math.max(0, fn.length - 1)) : null;
    const callees = graph.internalCalls(fn);
    items.push({
      function: fn.name,
      file: fn.file,
      line: fn.line,
      length: fn.length,
      complexity: fn.complexity,
      nesting: fn.nesting,
      params: fn.params,
      callsInternal: callees.slice(0, 8),
      calledBy: [...(graph.callers.get(fn.name) || [])].filter((n) => n !== fn.name).slice(0, 8),
      documented: Boolean(fn.summary),
      blame,
      questions: openQuestions(fn, graph),
    });
  }

  const authorCounts = new Map();
  for (const item of items) {
    if (item.blame) authorCounts.set(item.blame.primaryAuthor, (authorCounts.get(item.blame.primaryAuthor) || 0) + 1);
  }

  const mcqs = buildMcqs(candidates, graph);

  return {
    available: true,
    items,
    mcqs,
    totalQuestions: items.reduce((s, i) => s + i.questions.length, 0),
    totalMcqs: mcqs.length,
    defendants: [...authorCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, functions]) => ({ name, functions })),
  };
}

module.exports = { buildVivaSheet };
