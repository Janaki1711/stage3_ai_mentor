// Distinguishes student-written code from generated scaffolding, and compares a
// submission's code fingerprint against previously analyzed repositories.


const TEMPLATES = [
  {
    name: "Create React App",
    markers: [/^src\/reportWebVitals\.[jt]sx?$/, /^src\/setupTests\.[jt]sx?$/],
    boilerplate: [/^src\/(?:reportWebVitals|setupTests|App\.test|index|serviceWorker)\.[jt]sx?$/, /^public\//],
  },
  {
    name: "Vite starter",
    markers: [/^vite\.config\.[jt]s$/],
    boilerplate: [/^src\/(?:main|vite-env\.d)\.[jt]sx?$/, /^public\//, /^index\.html$/],
  },
  {
    name: "Next.js",
    markers: [/^next\.config\.[mc]?[jt]s$/],
    boilerplate: [/^(?:pages|app)\/(?:_app|_document|layout|globals?)\.[jt]sx?$/, /^public\//],
  },
  {
    name: "Angular CLI",
    markers: [/^angular\.json$/],
    boilerplate: [/^src\/(?:main|polyfills|environments\/.*)\.ts$/, /^src\/assets\//],
  },
  {
    name: "Django",
    markers: [/^manage\.py$/],
    boilerplate: [/(?:^|\/)(?:wsgi|asgi|manage)\.py$/, /(?:^|\/)migrations\//, /(?:^|\/)admin\.py$/, /(?:^|\/)apps\.py$/],
  },
  {
    name: "Spring Initializr",
    markers: [/^mvnw$/, /^gradlew$/],
    boilerplate: [/^(?:mvnw|gradlew)(?:\.bat|\.cmd)?$/, /^gradle\/wrapper\//, /^\.mvn\//],
  },
  {
    name: "Express generator",
    markers: [/^bin\/www$/],
    boilerplate: [/^bin\/www$/, /^public\/stylesheets\//],
  },
  {
    name: "Android Studio",
    markers: [/^gradlew$/, /^app\/build\.gradle(?:\.kts)?$/],
    boilerplate: [/^gradle\/wrapper\//, /^gradlew(?:\.bat)?$/, /^app\/src\/(?:androidTest|test)\/.*ExampleInstrumented|ExampleUnit/],
  },
  {
    name: "Flutter",
    markers: [/^pubspec\.yaml$/, /^lib\/main\.dart$/],
    boilerplate: [/^(?:android|ios|web|windows|macos|linux)\//, /^test\/widget_test\.dart$/],
  },
];

// Config and tooling files that are rarely written from scratch by students.
const COMMON_BOILERPLATE = [
  /^(?:\.eslintrc|\.prettierrc|\.editorconfig|\.babelrc|\.nvmrc|\.browserslistrc)/,
  /^(?:tsconfig|jsconfig|vite\.config|webpack\.config|rollup\.config|babel\.config|jest\.config|tailwind\.config|postcss\.config|next\.config|angular|nest-cli|vue\.config)\.\w+$/,
  /^(?:Dockerfile|docker-compose\.ya?ml|Procfile|netlify\.toml|vercel\.json|\.dockerignore|\.gitattributes)$/i,
  /^\.github\//,
  /^(?:LICENSE|LICENCE|COPYING)/i,
];

function detectTemplates(allRel) {
  const relSet = allRel;
  const detected = [];
  for (const tpl of TEMPLATES) {
    const hits = tpl.markers.filter((re) => relSet.some((p) => re.test(p))).length;
    if (hits === 0) continue;
    detected.push({ name: tpl.name, confidence: hits === tpl.markers.length ? "high" : "likely", patterns: tpl.boilerplate });
  }
  return detected;
}

// Splits every file into where its lines come from. Only "source" files that
// are not starter-kit scaffolding count as student-written code; HTML, docs,
// config, vendored libraries and generated output are reported separately so
// the totals add up without inflating the student's own figure.
function classifyFiles(fileRecords, templates, singleTouchFiles) {
  const templatePatterns = templates.flatMap((t) => t.patterns);
  const untouched = new Set(singleTouchFiles || []);
  const bucket = () => ({ files: 0, lines: 0 });
  const parts = {
    effective: bucket(),
    scaffold: bucket(),
    vendored: bucket(),
    generated: bucket(),
    tests: bucket(),
    markup: bucket(),
    scripts: bucket(),
    docs: bucket(),
    data: bucket(),
  };
  let programHidden = 0;
  const boilerplateSet = new Set();
  const samples = [];
  const add = (key, f) => {
    parts[key].files++;
    parts[key].lines += f.codeLines;
  };

  for (const f of fileRecords) {
    const cat = f.category || (f.isTest ? "tests" : "source");
    const isTemplate = templatePatterns.some((re) => re.test(f.path)) || COMMON_BOILERPLATE.some((re) => re.test(f.path));

    if (cat === "generated" || cat === "vendored") {
      boilerplateSet.add(f.path);
      add(cat, f);
      if (f.type === "programming") programHidden += f.codeLines;
      continue;
    }
    if (cat === "source" && isTemplate) {
      add("scaffold", f);
      boilerplateSet.add(f.path);
      if (samples.length < 10 && f.codeLines > 0) samples.push({ path: f.path, lines: f.codeLines });
      continue;
    }
    if (cat === "source") add("effective", f);
    else if (parts[cat]) add(cat, f);
    if (isTemplate) boilerplateSet.add(f.path);
  }

  const untouchedRecords = fileRecords.filter((f) => f.category === "source" && !boilerplateSet.has(f.path) && untouched.has(f.path));

  return {
    parts,
    programHidden,
    boilerplateSet,
    boilerplateSamples: samples,
    untouchedFiles: untouchedRecords.length,
    untouchedLines: untouchedRecords.reduce((s, f) => s + f.codeLines, 0),
    untouchedSamples: untouchedRecords.sort((a, b) => b.codeLines - a.codeLines).slice(0, 8).map((f) => ({ path: f.path, lines: f.codeLines })),
  };
}

const { buildPlagiarismProfile, summarizeProfile } = require("./plagiarism");

function analyzeOriginality({
  rootDir,
  allRel,
  fileRecords,
  fingerprintsByFile,
  singleTouchFiles,
  repoUrl,
  store,
  importsByFile,
  dependencies,
  fnStats,
  naming,
  authorship,
  referenceFiles,
}) {
  const templates = detectTemplates(allRel);
  const breakdown = classifyFiles(fileRecords, templates, singleTouchFiles);

  // Fingerprint only student-written code so two CRA projects do not look identical.
  const exact = new Set();
  const structural = new Set();
  for (const [file, fp] of fingerprintsByFile) {
    if (breakdown.boilerplateSet.has(file)) continue;
    for (const h of fp.exact) if (exact.size < 6000) exact.add(h);
    for (const h of fp.structural) if (structural.size < 6000) structural.add(h);
  }
  const fingerprint = { exact: [...exact], structural: [...structural] };

  const profile = buildPlagiarismProfile({
    rootDir,
    allRel,
    fileRecords,
    boilerplateSet: breakdown.boilerplateSet,
    importsByFile: importsByFile || new Map(),
    dependencies,
    fnStats: fnStats || [],
    naming,
    authorship,
    referenceFiles: referenceFiles || [],
    exactHashes: fingerprint.exact,
    structuralHashes: fingerprint.structural,
  });

  let similar = [];
  if (store && (fingerprint.exact.length + fingerprint.structural.length >= 20 || (profile.astStream && profile.astStream.length >= 25))) {
    try {
      similar = store.findSimilar(fingerprint, repoUrl, profile);
    } catch {
      similar = [];
    }
  }

  const p = breakdown.parts;
  // Share of program code that the student wrote, against everything that
  // could have been copied in instead (templates, vendored and generated code).
  const programTotal = p.effective.lines + p.scaffold.lines + breakdown.programHidden;

  return {
    templates: templates.map((t) => ({ name: t.name, confidence: t.confidence })),
    effectiveCodeLines: p.effective.lines,
    effectiveFiles: p.effective.files,
    boilerplateLines: p.scaffold.lines,
    boilerplateFiles: p.scaffold.files,
    generatedLines: p.generated.lines,
    generatedFiles: p.generated.files,
    vendoredLines: p.vendored.lines,
    vendoredFiles: p.vendored.files,
    testLines: p.tests.lines,
    composition: [
      { key: "effective", label: "Student-written source", ...p.effective },
      { key: "tests", label: "Tests", ...p.tests },
      { key: "markup", label: "Markup & styles", ...p.markup },
      { key: "scripts", label: "Build & shell scripts", ...p.scripts },
      { key: "scaffold", label: "Starter-kit scaffolding", ...p.scaffold },
      { key: "vendored", label: "Third-party libraries", ...p.vendored },
      { key: "generated", label: "Generated code", ...p.generated },
      { key: "docs", label: "Documentation", ...p.docs },
      { key: "data", label: "Config & data", ...p.data },
    ],
    effectivePercent: programTotal ? Math.round((p.effective.lines / programTotal) * 1000) / 10 : null,
    boilerplateSamples: breakdown.boilerplateSamples,
    untouchedFiles: breakdown.untouchedFiles,
    untouchedLines: breakdown.untouchedLines,
    untouchedSamples: breakdown.untouchedSamples,
    fingerprintBlocks: fingerprint.exact.length,
    structuralBlocks: fingerprint.structural.length,
    factorSummary: summarizeProfile(profile),
    similarSubmissions: similar,
    fingerprint,
    profile,
    boilerplateSetPaths: [...breakdown.boilerplateSet],
  };
}

module.exports = { analyzeOriginality };
