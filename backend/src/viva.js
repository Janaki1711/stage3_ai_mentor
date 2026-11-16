// Builds an oral-defence question sheet. For the most demanding functions in
// the submission it runs git blame to find who wrote those lines, then asks
// questions grounded in facts taken from the code itself, so a student who
// wrote it can answer and one who pasted it cannot.

const MAX_FUNCTIONS = 8;

async function blameRange(git, file, startLine, endLine) {
  let out;
  try {
    out = await git.raw(["blame", "--line-porcelain", "-L", `${startLine},${endLine}`, "HEAD", "--", file]);
  } catch {
    return null;
  }
  const authors = new Map();
  let lastAuthor = null;
  let earliest = null;
  let latest = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("author ")) {
      lastAuthor = line.slice(7).trim();
      authors.set(lastAuthor, (authors.get(lastAuthor) || 0) + 1);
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

function questionsFor(fn, blame) {
  const q = [];
  const where = `${fn.file}:${fn.line}`;

  q.push({
    question: `Walk through what \`${fn.name}\` (${where}) does, step by step, and explain why it needs ${fn.complexity} separate decision branches.`,
    expected: `Should describe the function's purpose in their own words and justify each branch. Cyclomatic complexity here is ${fn.complexity}; a student who wrote it can name the cases, one who pasted it will describe the code line by line without explaining why the branches exist.`,
  });

  if (fn.nesting >= 3) {
    q.push({
      question: `This function nests control flow ${fn.nesting} levels deep. What is the innermost block doing, and how would you flatten it without changing behaviour?`,
      expected: `Should identify the innermost condition and propose a concrete refactor (early return, guard clause, or extracting a helper). Vague answers such as "use functions" suggest no real understanding.`,
    });
  }

  if (fn.params > 4) {
    q.push({
      question: `\`${fn.name}\` takes ${fn.params} parameters. Name each one, say what happens if the third is null, and explain why they were not grouped into an object.`,
      expected: `Should name the parameters from memory and describe the null path. Authors of the code know the argument order; copiers usually cannot list them.`,
    });
  }

  if (fn.length > 60) {
    q.push({
      question: `This function runs to ${fn.length} lines. Which part would you extract first, and what would you call it?`,
      expected: `Should point to a specific cohesive block and name it sensibly, showing they understand the internal structure.`,
    });
  }

  q.push({
    question: `Give an input that makes \`${fn.name}\` fail or behave unexpectedly, and say how you would fix it.`,
    expected: `Should produce a concrete edge case (empty input, boundary value, wrong type) rather than a generic "invalid data" answer.`,
  });

  return q;
}

async function buildVivaSheet(git, functions, { hasHistory }) {
  const candidates = [...functions]
    .filter((f) => f.complexity >= 4 || f.length >= 30)
    .sort((a, b) => b.complexity * 2 + b.length / 10 - (a.complexity * 2 + a.length / 10))
    .slice(0, MAX_FUNCTIONS);

  if (!candidates.length) {
    return { available: false, reason: "No functions complex enough to build defence questions from.", items: [] };
  }

  const items = [];
  for (const fn of candidates) {
    const blame = hasHistory ? await blameRange(git, fn.file, fn.line, fn.line + Math.max(0, fn.length - 1)) : null;
    items.push({
      function: fn.name,
      file: fn.file,
      line: fn.line,
      length: fn.length,
      complexity: fn.complexity,
      nesting: fn.nesting,
      params: fn.params,
      blame,
      questions: questionsFor(fn, blame),
    });
  }

  const authorCounts = new Map();
  for (const item of items) {
    if (item.blame) authorCounts.set(item.blame.primaryAuthor, (authorCounts.get(item.blame.primaryAuthor) || 0) + 1);
  }

  return {
    available: true,
    items,
    totalQuestions: items.reduce((s, i) => s + i.questions.length, 0),
    // Who should be asked to defend the hardest parts of the submission.
    defendants: [...authorCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name, functions]) => ({ name, functions })),
  };
}

module.exports = { buildVivaSheet };
