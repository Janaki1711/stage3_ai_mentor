const fs = require("fs");
const path = require("path");

const { preprocess, computeFunctionMetrics, analyzeNaming } = require("./codeMetrics");
const { DuplicationDetector, normalizeCodeLines } = require("./duplication");
const {
  isTestFile, extractTodos, collectExports, findUnusedExports, findUnusedImports, findUnusedFunctions, countTestEvidence,
} = require("./hygiene");
const { scanSecrets, scanFilename } = require("./secrets");
const { scanPatterns, checkStructure, summarizeFindings } = require("./patterns");
const { extractImports } = require("./architecture");
const { isUtf16Buffer, decodeTextBuffer, readTextFileSync } = require("./paths");
const {
  detectLanguage, isDocumentationPath, isVendoredPath, isGeneratedPath, repoContext, notebookSource, linguistBreakdown,
  parseLinguistAttributes, attributeOverrides, languageByName, ANALYZABLE, SCRIPT_LANGUAGES,
} = require("./languages");

// Export-based unused-code detection only makes sense where modules declare
// exports explicitly; every other language uses "never referenced anywhere".
const EXPORT_LANGUAGES = new Set(["JavaScript", "TypeScript"]);

const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", "vendor", "venv", ".venv", "__pycache__",
  "coverage", ".cache", "target", "out", ".idea", ".vscode", "bower_components", ".ipynb_checkpoints",
]);

const BINARY_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".bmp", ".pdf", ".zip", ".gz", ".tar", ".tgz", ".7z", ".jar",
  ".class", ".exe", ".dll", ".so", ".dylib", ".woff", ".woff2", ".ttf", ".eot", ".otf", ".mp3", ".mp4", ".mov",
  ".avi", ".wav", ".psd", ".bin", ".pyc", ".o", ".a", ".wasm", ".sqlite", ".db", ".pkl", ".h5", ".pt", ".onnx", ".npy",
]);

const MANIFEST_FILE = /^(?:package\.json|package-lock\.json|requirements[\w.-]*\.txt|pyproject\.toml|setup\.py|setup\.cfg|Pipfile|environment\.ya?ml)$/i;

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SECRET_SCAN_BYTES = 1024 * 1024;
const MAX_FILES = 8000;
const LONG_FUNCTION_LINES = 50;
const HIGH_COMPLEXITY = 10;
const DEEP_NESTING = 4;
const MANY_PARAMS = 5;
const GOD_FILE_LINES = 500;
// Only treat a project as needing a committed .env example when it actually
// loads a .env file, not merely when it reads process.env.NODE_ENV.
const ENV_USAGE = /\bdotenv\b|load_dotenv|\.env\b.*(?:config|load)|require\(["']dotenv/i;

const CATEGORIES = ["source", "tests", "markup", "scripts", "docs", "data", "vendored", "generated"];

const r1 = (n) => Math.round(n * 10) / 10;
const r2 = (n) => Math.round(n * 100) / 100;

function walkDirectory(rootDir) {
  const files = [];
  (function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  })(rootDir);
  return files;
}

function median(sorted) {
  if (!sorted.length) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function functionMaintainability(length, complexity) {
  const loc = Math.max(length, 1);
  const volume = loc * 8;
  const mi = ((171 - 5.2 * Math.log(volume) - 0.23 * complexity - 16.2 * Math.log(loc)) * 100) / 171;
  return Math.max(0, mi);
}

function readEntryFiles(rootDir, allRel) {
  const entries = new Set();
  try {
    const pkg = JSON.parse(readTextFileSync(path.join(rootDir, "package.json")));
    const add = (p) => typeof p === "string" && entries.add(p.replace(/^\.\//, ""));
    add(pkg.main);
    add(pkg.module);
    if (typeof pkg.bin === "string") add(pkg.bin);
    else if (pkg.bin && typeof pkg.bin === "object") Object.values(pkg.bin).forEach(add);
  } catch {
    // no root package.json
  }
  for (const rel of allRel) {
    if (/^(?:[^/]+\/){0,2}index\.[cm]?[jt]sx?$/.test(rel)) entries.add(rel);
  }
  return entries;
}

// Decides what a file is for: the student's program, its tests, supporting
// markup, build scripts, or material that is not student code at all.
function categorize({ lang, documentation, vendored, generated, isTest, docsAreSource }) {
  if (generated) return "generated";
  if (vendored) return "vendored";
  if (lang.type === "prose") return "docs";
  if (lang.type === "data") return "data";
  if (documentation && !(docsAreSource && lang.type === "programming")) return "docs";
  if (lang.type === "markup") return isTest ? "tests" : "markup";
  if (SCRIPT_LANGUAGES.has(lang.name)) return "scripts";
  return isTest ? "tests" : "source";
}

function analyzeRepository(rootDir) {
  const allAbs = walkDirectory(rootDir);
  const truncated = allAbs.length > MAX_FILES;
  const files = truncated ? allAbs.slice(0, MAX_FILES) : allAbs;
  const allRel = files.map((f) => path.relative(rootDir, f).replace(/\\/g, "/"));

  let attrRules = [];
  try {
    attrRules = parseLinguistAttributes(readTextFileSync(path.join(rootDir, ".gitattributes")));
  } catch {
    // no .gitattributes
  }
  const langContext = repoContext(allRel);

  // When every program file lives under docs/ or examples/ (a tutorial repo, or
  // a student who put their app in demo/), those files are the source after all.
  const isProgramExt = (p) => /\.(py|ipynb|js|jsx|ts|tsx|java|c|cc|cpp|cxx|h|hpp|cs|go|rb|php|swift|kt|rs)$/i.test(p);
  const docsAreSource = !allRel.some((p) => isProgramExt(p) && !isDocumentationPath(p) && !isVendoredPath(p)) &&
    allRel.some((p) => isProgramExt(p) && isDocumentationPath(p));

  const languageStats = {};
  const fileReports = [];
  const linguistRecords = [];
  const composition = Object.fromEntries(CATEGORIES.map((c) => [c, { files: 0, lines: 0, bytes: 0 }]));
  const fnStats = [];
  const functionDefs = [];
  const todoItems = [];
  const secretFindings = [];
  const exportsList = [];
  const exportSources = [];
  const referenceFiles = [];
  const namingByLang = {};
  const shortNameCounts = {};
  const dup = new DuplicationDetector();
  const testing = { testFiles: 0, testLines: 0, sourceFiles: 0, sourceLines: 0 };
  const manifestPaths = [];
  const patternFindings = [];
  const structuralIssues = [];
  const importsByFile = new Map();
  const declarations = new Map();
  const sourceFilePaths = [];
  const godFiles = [];
  const unusedImports = [];
  const archiveCandidates = [];
  const testEvidence = { cases: 0, assertions: 0, suites: 0 };
  let magicNumbers = 0;
  let longParamCount = 0;
  let envUsage = false;
  let gitattributesHidden = 0;

  let totalFiles = 0;
  let analyzedFiles = 0;
  let skippedFiles = 0;
  let totalBytes = 0;

  for (let fi = 0; fi < files.length; fi++) {
    const abs = files[fi];
    const rel = allRel[fi];
    totalFiles++;

    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      skippedFiles++;
      continue;
    }
    totalBytes += stat.size;

    const base = path.basename(rel);
    if (MANIFEST_FILE.test(base) || /(^|\/)requirements\/[\w.-]+\.txt$/i.test(rel)) manifestPaths.push(rel);

    const isTest = isTestFile(rel);
    const sensitive = scanFilename(rel, isTest);
    if (sensitive) secretFindings.push(sensitive);

    const ext = path.extname(abs).toLowerCase();
    if (BINARY_EXT.has(ext) || stat.size > MAX_FILE_BYTES) {
      skippedFiles++;
      continue;
    }

    let buffer;
    try {
      buffer = fs.readFileSync(abs);
    } catch {
      skippedFiles++;
      continue;
    }
    if (!isUtf16Buffer(buffer) && buffer.subarray(0, 8000).includes(0)) {
      skippedFiles++;
      continue;
    }
    const text = decodeTextBuffer(buffer);
    if (stat.size <= MAX_SECRET_SCAN_BYTES) secretFindings.push(...scanSecrets(rel, text, isTest));

    const attrs = attributeOverrides(attrRules, rel);
    let lang = (attrs.language && languageByName(attrs.language)) || detectLanguage(rel, text.slice(0, 6000), langContext);
    if (!lang || attrs.detectable === false) {
      if (attrs.detectable === false && isProgramExt(rel)) gitattributesHidden++;
      skippedFiles++;
      continue;
    }
    analyzedFiles++;

    const documentation = attrs.documentation ?? isDocumentationPath(rel);
    const vendored = attrs.vendored ?? isVendoredPath(rel, text);
    const generated = attrs.generated ?? isGeneratedPath(rel);
    if ((attrs.vendored === true || attrs.generated === true) && isProgramExt(rel) && !isGeneratedPath(rel) && !isVendoredPath(rel, text)) {
      gitattributesHidden++;
    }
    const category = categorize({ lang, documentation, vendored, generated, isTest, docsAreSource });
    linguistRecords.push({ lang, vendored, documentation, generated, sizeBytes: stat.size });

    // Notebooks are analyzed through their code cells.
    let analysisText = text;
    let analysisLanguage = lang.name;
    let virtual = false;
    if (lang.name === "Jupyter Notebook") {
      const nb = notebookSource(text);
      if (nb && nb.language) {
        analysisText = nb.code;
        analysisLanguage = nb.language;
        virtual = true;
      } else analysisLanguage = null;
    }

    const deep = ANALYZABLE.has(lang.name) && analysisLanguage && (category === "source" || category === "tests");

    let report;
    if (deep) {
      const rawLines = analysisText.split(/\r\n|\r|\n/);
      const lines = preprocess(analysisText, analysisLanguage);
      let blank = 0;
      let comment = 0;
      let code = 0;
      for (const l of lines) {
        if (l.kind === "blank") blank++;
        else if (l.kind === "comment") comment++;
        else code++;
      }

      const fm = computeFunctionMetrics(lines, analysisLanguage);
      const functionCount = fm.functions.length;
      const complexity = fm.fileDecisions + Math.max(functionCount, 1);

      if (isTest) {
        testing.testFiles++;
        testing.testLines += code;
        const ev = countTestEvidence(lines);
        testEvidence.cases += ev.cases;
        testEvidence.assertions += ev.assertions;
        testEvidence.suites += ev.suites;
      } else {
        testing.sourceFiles++;
        testing.sourceLines += code;
        for (const f of fm.functions) {
          if (f.iife) continue;
          fnStats.push({
            file: rel, language: analysisLanguage, virtual, name: f.name, line: f.line, endLine: f.endLine, length: f.length,
            complexity: f.complexity, nesting: f.nesting, params: f.params, calls: f.calls, summary: f.summary, traits: f.traits,
          });
          if (f.params > MANY_PARAMS) longParamCount++;
          const prev = rawLines[f.line - 2] || "";
          functionDefs.push({
            file: rel, name: f.name, line: f.line, language: analysisLanguage,
            annotated: /^\s*@/.test(prev),
            override: /\b(override|virtual|abstract)\b/.test(rawLines[f.line - 1] || ""),
          });
        }
        if (code > GOD_FILE_LINES) godFiles.push({ path: rel, codeLines: code, functions: functionCount });
      }

      const pat = scanPatterns(rel, rawLines, lines, analysisLanguage, isTest);
      patternFindings.push(...pat.findings);
      magicNumbers += pat.magicNumbers;
      const structural = checkStructure(rel, lines, analysisLanguage);
      if (structural) structuralIssues.push(structural);
      if (!envUsage && lines.some((l) => l.kind === "code" && ENV_USAGE.test(l.code))) envUsage = true;

      importsByFile.set(rel, { language: analysisLanguage, specs: extractImports(rawLines, lines, analysisLanguage) });
      const decl = analysisText.match(/^\s*(?:package|namespace)\s+([\w.]+)/m);
      if (decl) declarations.set(rel, decl[1]);
      sourceFilePaths.push(rel);
      referenceFiles.push({ path: rel, abs, text: analysisText });
      unusedImports.push(...findUnusedImports(rel, rawLines, lines, analysisLanguage));
      archiveCandidates.push({ path: rel, abs, codeLines: code, isTest, language: analysisLanguage });

      const naming = analyzeNaming(lines, analysisLanguage);
      const nb = (namingByLang[analysisLanguage] ||= { camel: 0, snake: 0, pascal: 0, constant: 0, neutral: 0, short: 0, total: 0 });
      for (const k of Object.keys(nb)) nb[k] += naming.counts[k];
      for (const [n, c] of Object.entries(naming.shortNames)) shortNameCounts[n] = (shortNameCounts[n] || 0) + c;

      todoItems.push(...extractTodos(rel, lines));

      if (EXPORT_LANGUAGES.has(analysisLanguage)) {
        exportsList.push(...collectExports(rel, lines, analysisLanguage));
        exportSources.push({ path: rel, abs, language: analysisLanguage });
      }

      if (!isTest) dup.addFile(rel, normalizeCodeLines(lines), analysisLanguage);

      report = {
        path: rel, language: lang.name, type: lang.type, category, sizeBytes: stat.size, isTest,
        totalLines: lines.length, blankLines: blank, commentLines: comment, codeLines: code,
        functionCount, cyclomaticComplexity: complexity, maxNesting: fm.deepestNesting,
      };
    } else {
      const lines = text.split(/\r\n|\r|\n/);
      const blank = lines.filter((l) => l.trim() === "").length;
      report = {
        path: rel, language: lang.name, type: lang.type, category, sizeBytes: stat.size, isTest,
        totalLines: lines.length, blankLines: blank, commentLines: 0, codeLines: lines.length - blank,
        functionCount: 0, cyclomaticComplexity: 0, maxNesting: 0,
      };
    }

    composition[category].files++;
    composition[category].lines += report.codeLines;
    composition[category].bytes += stat.size;

    // The language chart describes the student's own code: source, tests,
    // markup and scripts. Docs, data, vendored and generated files stay out.
    if (["source", "tests", "markup", "scripts"].includes(category)) {
      const bucket = (languageStats[lang.name] ||= {
        language: lang.name, type: lang.type, color: lang.color, files: 0, totalLines: 0, codeLines: 0, commentLines: 0,
        blankLines: 0, functionCount: 0, complexitySum: 0, bytes: 0,
      });
      bucket.files++;
      bucket.totalLines += report.totalLines;
      bucket.codeLines += report.codeLines;
      bucket.commentLines += report.commentLines;
      bucket.blankLines += report.blankLines;
      bucket.functionCount += report.functionCount;
      bucket.complexitySum += report.cyclomaticComplexity;
      bucket.bytes += stat.size;
    }
    fileReports.push(report);
  }

  // ---- Aggregates ---------------------------------------------------------
  const analyzable = (f) => ANALYZABLE.has(f.language) && (f.category === "source" || f.category === "tests");
  const deepReports = fileReports.filter(analyzable);
  const totalCodeLines = deepReports.reduce((s, f) => s + f.codeLines, 0);
  const totalCommentLines = deepReports.reduce((s, f) => s + f.commentLines, 0);
  const totalBlankLines = deepReports.reduce((s, f) => s + f.blankLines, 0);
  const totalFunctions = deepReports.reduce((s, f) => s + f.functionCount, 0);
  const totalComplexity = deepReports.reduce((s, f) => s + f.cyclomaticComplexity, 0);
  const codeLanguageFiles = deepReports.length;

  const languageBreakdown = Object.values(languageStats).sort((a, b) => b.codeLines - a.codeLines);
  const totalLinesAll = fileReports.reduce((s, f) => s + f.totalLines, 0);
  const commentRatio = totalCodeLines + totalCommentLines > 0 ? totalCommentLines / (totalCodeLines + totalCommentLines) : 0;

  // Functions
  const lengths = fnStats.map((f) => f.length).sort((a, b) => a - b);
  const sum = (arr, key) => arr.reduce((s, x) => s + x[key], 0);
  const nFn = fnStats.length;
  let miWeighted = 0;
  let miWeight = 0;
  for (const f of fnStats) {
    miWeighted += functionMaintainability(f.length, f.complexity) * f.length;
    miWeight += f.length;
  }
  const maintainabilityIndex = miWeight ? r1(miWeighted / miWeight) : null;
  const publicFn = (f) => ({ file: f.file, name: f.name, line: f.line, length: f.length, complexity: f.complexity, nesting: f.nesting, params: f.params });
  const pick = (cmp) => [...fnStats].sort(cmp).slice(0, 10).map(publicFn);

  const functions = {
    analyzed: nFn,
    avgLength: nFn ? r1(sum(fnStats, "length") / nFn) : 0,
    medianLength: median(lengths),
    maxLength: lengths.length ? lengths[lengths.length - 1] : 0,
    longCount: fnStats.filter((f) => f.length > LONG_FUNCTION_LINES).length,
    longThreshold: LONG_FUNCTION_LINES,
    avgComplexity: nFn ? r2(sum(fnStats, "complexity") / nFn) : 0,
    maxComplexity: nFn ? Math.max(...fnStats.map((f) => f.complexity)) : 0,
    highComplexityCount: fnStats.filter((f) => f.complexity > HIGH_COMPLEXITY).length,
    complexityThreshold: HIGH_COMPLEXITY,
    avgNesting: nFn ? r2(sum(fnStats, "nesting") / nFn) : 0,
    deepestNesting: nFn ? Math.max(...fnStats.map((f) => f.nesting)) : 0,
    deepCount: fnStats.filter((f) => f.nesting >= DEEP_NESTING).length,
    nestingThreshold: DEEP_NESTING,
    longParamCount,
    paramThreshold: MANY_PARAMS,
    maxParams: nFn ? Math.max(...fnStats.map((f) => f.params || 0)) : 0,
    longest: pick((a, b) => b.length - a.length),
    mostComplex: pick((a, b) => b.complexity - a.complexity),
    deepest: pick((a, b) => b.nesting - a.nesting || b.length - a.length),
    lengthDistribution: [
      { bucket: "1-10", count: fnStats.filter((f) => f.length <= 10).length },
      { bucket: "11-25", count: fnStats.filter((f) => f.length > 10 && f.length <= 25).length },
      { bucket: "26-50", count: fnStats.filter((f) => f.length > 25 && f.length <= 50).length },
      { bucket: "51-100", count: fnStats.filter((f) => f.length > 50 && f.length <= 100).length },
      { bucket: "100+", count: fnStats.filter((f) => f.length > 100).length },
    ],
  };

  // Naming
  const namingTotals = { camel: 0, snake: 0, pascal: 0, constant: 0, neutral: 0, short: 0, total: 0 };
  let consistentNames = 0;
  let mixedBase = 0;
  for (const c of Object.values(namingByLang)) {
    for (const k of Object.keys(namingTotals)) namingTotals[k] += c[k];
    consistentNames += Math.max(c.camel, c.snake);
    mixedBase += c.camel + c.snake;
  }
  const naming = {
    totalNames: namingTotals.total,
    camelCase: namingTotals.camel,
    snakeCase: namingTotals.snake,
    pascalCase: namingTotals.pascal,
    constants: namingTotals.constant,
    consistencyPercent: mixedBase ? r1((consistentNames / mixedBase) * 100) : null,
    dominantStyle: namingTotals.camel === 0 && namingTotals.snake === 0 ? null : namingTotals.camel >= namingTotals.snake ? "camelCase" : "snake_case",
    shortNameCount: namingTotals.short,
    shortNamePercent: namingTotals.total ? r1((namingTotals.short / namingTotals.total) * 100) : 0,
    shortNameExamples: Object.entries(shortNameCounts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([name, count]) => ({ name, count })),
    byLanguage: Object.entries(namingByLang)
      .map(([language, c]) => ({ language, camelCase: c.camel, snakeCase: c.snake, pascalCase: c.pascal, constants: c.constant }))
      .sort((a, b) => b.camelCase + b.snakeCase - (a.camelCase + a.snakeCase))
      .slice(0, 6),
  };

  // TODO markers
  const markerCounts = { TODO: 0, FIXME: 0, HACK: 0, XXX: 0 };
  const perFile = {};
  for (const t of todoItems) {
    markerCounts[t.marker]++;
    perFile[t.file] = (perFile[t.file] || 0) + 1;
  }
  const priority = { FIXME: 0, HACK: 1, XXX: 2, TODO: 3 };
  const todos = {
    total: todoItems.length,
    densityPer1kLines: totalCodeLines ? r2((todoItems.length / totalCodeLines) * 1000) : 0,
    byMarker: Object.entries(markerCounts).map(([marker, count]) => ({ marker, count })),
    topFiles: Object.entries(perFile).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([file, count]) => ({ file, count })),
    items: [...todoItems].sort((a, b) => priority[a.marker] - priority[b.marker]).slice(0, 15),
  };

  // Tests
  const flags = {
    hasReadme: allRel.some((p) => /^readme(?:\.|$)/i.test(p)),
    hasLicenseFile: allRel.some((p) => /^(?:license|licence|copying)(?:\.|$)/i.test(p)),
    hasGitignore: allRel.includes(".gitignore"),
    hasCI: allRel.some((p) => /^\.github\/workflows\/|^\.circleci\/|^\.gitlab-ci\.yml$|^\.travis\.yml$|^Jenkinsfile$|^azure-pipelines\.yml$/.test(p)),
    gitattributesHidden,
  };
  const testResult = {
    ...testing,
    evidence: testEvidence,
    assertionsPerCase: testEvidence.cases ? r2(testEvidence.assertions / testEvidence.cases) : 0,
    hasTests: testing.testFiles > 0,
    testToSourceRatioPercent: testing.sourceLines ? r1((testing.testLines / testing.sourceLines) * 100) : null,
    hasCI: flags.hasCI,
  };

  // Duplication
  const duplication = dup.result();

  // Unused code (heuristic): exports for JS/TS, never-referenced functions for every language
  const entryFiles = readEntryFiles(rootDir, allRel);
  const { candidates, unused } = findUnusedExports(exportsList, exportSources, entryFiles);
  const exportedNames = new Set(exportsList.map((e) => `${e.file}:${e.name}`));
  const unusedFns = findUnusedFunctions(
    functionDefs.filter((d) => !exportedNames.has(`${d.file}:${d.name}`)),
    referenceFiles
  );
  const importFiles = new Set(unusedImports.map((i) => i.file));
  const deadItems = [
    ...unused.map((e) => ({ file: e.file, name: e.name, line: e.line, kind: e.kind, language: e.language })),
    ...unusedFns.unused.map((f) => ({ file: f.file, name: f.name, line: f.line, kind: "function", language: f.language })),
  ];
  const deadCandidates = candidates + unusedFns.candidates;
  const deadCode = {
    candidates: deadCandidates,
    unusedCount: deadItems.length,
    unusedPercent: deadCandidates ? r1((deadItems.length / deadCandidates) * 100) : 0,
    items: deadItems.slice(0, 25),
    byLanguage: Object.entries(
      deadItems.reduce((m, d) => ((m[d.language || "Other"] = (m[d.language || "Other"] || 0) + 1), m), {})
    ).map(([language, count]) => ({ language, count })),
    unusedImportCount: unusedImports.length,
    unusedImportFiles: importFiles.size,
    unusedImports: unusedImports.slice(0, 20),
    deadIndexPer1kLines: totalCodeLines ? r2(((deadItems.length + unusedImports.length) / totalCodeLines) * 1000) : 0,
  };

  // Secrets
  const severityRank = { high: 0, medium: 1, low: 2 };
  secretFindings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  const secrets = {
    total: secretFindings.length,
    high: secretFindings.filter((s) => s.severity === "high").length,
    medium: secretFindings.filter((s) => s.severity === "medium").length,
    low: secretFindings.filter((s) => s.severity === "low").length,
    filesAffected: new Set(secretFindings.map((s) => s.file)).size,
    findings: secretFindings.slice(0, 40),
  };

  manifestPaths.sort((a, b) => a.split("/").length - b.split("/").length);

  const sourceLines = composition.source.lines;
  const studentAuthored = ["source", "tests", "markup", "scripts"];

  return {
    summary: {
      totalFiles,
      analyzedFiles,
      skippedFiles,
      truncated,
      totalBytes,
      totalLines: totalLinesAll,
      totalCodeLines,
      sourceCodeLines: sourceLines,
      testCodeLines: composition.tests.lines,
      totalCommentLines,
      totalBlankLines,
      totalFunctions,
      avgComplexityPerFile: codeLanguageFiles ? r2(totalComplexity / codeLanguageFiles) : 0,
      avgFunctionsPerFile: codeLanguageFiles ? r2(totalFunctions / codeLanguageFiles) : 0,
      avgComplexityPerFunction: functions.avgComplexity,
      commentRatioPercent: r2(commentRatio * 100),
      maintainabilityIndex,
    },
    languageBreakdown,
    languages: {
      computed: linguistBreakdown(linguistRecords),
      github: null,
      headerContext: langContext,
    },
    composition,
    largestFiles: fileReports
      .filter((f) => studentAuthored.includes(f.category))
      .sort((a, b) => b.codeLines - a.codeLines)
      .slice(0, 10),
    mostComplexFiles: fileReports
      .filter((f) => ANALYZABLE.has(f.language) && f.category === "source")
      .sort((a, b) => b.cyclomaticComplexity - a.cyclomaticComplexity)
      .slice(0, 10),
    functions,
    duplication,
    naming,
    todos,
    testing: testResult,
    deadCode,
    secrets,
    flags,
    manifestPaths,
    robustness: summarizeFindings(patternFindings, structuralIssues, {
      magicNumbers,
      magicNumberDensity: totalCodeLines ? r2((magicNumbers / totalCodeLines) * 1000) : 0,
      longParamCount,
      paramThreshold: MANY_PARAMS,
      godFiles: godFiles.sort((a, b) => b.codeLines - a.codeLines).slice(0, 8),
      godFileCount: godFiles.length,
      godFileThreshold: GOD_FILE_LINES,
    }),
    internals: {
      allRel,
      importsByFile,
      declarations,
      sourceFilePaths,
      envUsage,
      fingerprintsByFile: dup.fingerprints,
      fileRecords: fileReports.map((f) => ({
        path: f.path, codeLines: f.codeLines, isTest: f.isTest, language: f.language, type: f.type, category: f.category,
      })),
      godFiles,
      archiveCandidates,
      functionStats: fnStats,
      referenceFiles: referenceFiles.map((f) => ({ path: f.path, text: f.text })),
    },
  };
}

module.exports = { analyzeRepository };
