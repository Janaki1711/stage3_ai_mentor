// Language detection modelled on GitHub Linguist, so the analyzer's language
// breakdown agrees with the bar GitHub shows on a repository page.
//
// Linguist's rules that matter here:
//  - only "programming" and "markup" languages count towards the bar; data
//    (JSON, YAML) and prose (Markdown) never do;
//  - documentation, vendored and generated files are excluded;
//  - shares are measured in bytes, not lines;
//  - .h headers are C++ when their content says so.

const { isGeneratedPath } = require("./paths");

const L = (name, type, color) => ({ name, type, color });

const BY_EXTENSION = {
  ".js": L("JavaScript", "programming", "#f1e05a"),
  ".jsx": L("JavaScript", "programming", "#f1e05a"),
  ".mjs": L("JavaScript", "programming", "#f1e05a"),
  ".cjs": L("JavaScript", "programming", "#f1e05a"),
  ".ts": L("TypeScript", "programming", "#3178c6"),
  ".tsx": L("TypeScript", "programming", "#3178c6"),
  ".mts": L("TypeScript", "programming", "#3178c6"),
  ".py": L("Python", "programming", "#3572A5"),
  ".pyw": L("Python", "programming", "#3572A5"),
  ".ipynb": L("Jupyter Notebook", "programming", "#DA5B0B"),
  ".java": L("Java", "programming", "#b07219"),
  ".c": L("C", "programming", "#555555"),
  ".h": L("C", "programming", "#555555"),
  ".cpp": L("C++", "programming", "#f34b7d"),
  ".cc": L("C++", "programming", "#f34b7d"),
  ".cxx": L("C++", "programming", "#f34b7d"),
  ".c++": L("C++", "programming", "#f34b7d"),
  ".hpp": L("C++", "programming", "#f34b7d"),
  ".hh": L("C++", "programming", "#f34b7d"),
  ".hxx": L("C++", "programming", "#f34b7d"),
  ".inl": L("C++", "programming", "#f34b7d"),
  ".cs": L("C#", "programming", "#178600"),
  ".go": L("Go", "programming", "#00ADD8"),
  ".rb": L("Ruby", "programming", "#701516"),
  ".php": L("PHP", "programming", "#4F5D95"),
  ".swift": L("Swift", "programming", "#F05138"),
  ".kt": L("Kotlin", "programming", "#A97BFF"),
  ".kts": L("Kotlin", "programming", "#A97BFF"),
  ".rs": L("Rust", "programming", "#dea584"),
  ".scala": L("Scala", "programming", "#c22d40"),
  ".dart": L("Dart", "programming", "#00B4AB"),
  ".m": L("Objective-C", "programming", "#438eff"),
  ".mm": L("Objective-C++", "programming", "#6866fb"),
  ".r": L("R", "programming", "#198CE7"),
  ".jl": L("Julia", "programming", "#a270ba"),
  ".lua": L("Lua", "programming", "#000080"),
  ".pl": L("Perl", "programming", "#0298c3"),
  ".hs": L("Haskell", "programming", "#5e5086"),
  ".ex": L("Elixir", "programming", "#6e4a7e"),
  ".exs": L("Elixir", "programming", "#6e4a7e"),
  ".groovy": L("Groovy", "programming", "#4298b8"),
  ".asm": L("Assembly", "programming", "#6E4C13"),
  ".s": L("Assembly", "programming", "#6E4C13"),
  ".sh": L("Shell", "programming", "#89e051"),
  ".bash": L("Shell", "programming", "#89e051"),
  ".zsh": L("Shell", "programming", "#89e051"),
  ".ps1": L("PowerShell", "programming", "#012456"),
  ".bat": L("Batchfile", "programming", "#C1F12E"),
  ".cmd": L("Batchfile", "programming", "#C1F12E"),
  ".cmake": L("CMake", "programming", "#DA3434"),
  ".plsql": L("PLSQL", "programming", "#dad8d8"),
  ".html": L("HTML", "markup", "#e34c26"),
  ".htm": L("HTML", "markup", "#e34c26"),
  ".css": L("CSS", "markup", "#563d7c"),
  ".scss": L("SCSS", "markup", "#c6538c"),
  ".sass": L("Sass", "markup", "#a53b70"),
  ".less": L("Less", "markup", "#1d365d"),
  ".vue": L("Vue", "markup", "#41b883"),
  ".svelte": L("Svelte", "markup", "#ff3e00"),
  ".ejs": L("EJS", "markup", "#a91e50"),
  ".hbs": L("Handlebars", "markup", "#f7931e"),
  ".pug": L("Pug", "markup", "#a86454"),
  ".tex": L("TeX", "markup", "#3D6117"),
  ".sql": L("SQL", "data", "#e38c00"),
  ".json": L("JSON", "data", "#292929"),
  ".yml": L("YAML", "data", "#cb171e"),
  ".yaml": L("YAML", "data", "#cb171e"),
  ".toml": L("TOML", "data", "#9c4221"),
  ".xml": L("XML", "data", "#0060ac"),
  ".csv": L("CSV", "data", "#237346"),
  ".ini": L("INI", "data", "#d1dbe0"),
  ".md": L("Markdown", "prose", "#083fa1"),
  ".markdown": L("Markdown", "prose", "#083fa1"),
  ".rst": L("reStructuredText", "prose", "#141414"),
  ".txt": L("Text", "prose", "#cccccc"),
  ".adoc": L("AsciiDoc", "prose", "#73a0c5"),
};

const BY_FILENAME = {
  dockerfile: L("Dockerfile", "programming", "#384d54"),
  makefile: L("Makefile", "programming", "#427819"),
  gnumakefile: L("Makefile", "programming", "#427819"),
  "cmakelists.txt": L("CMake", "programming", "#DA3434"),
  rakefile: L("Ruby", "programming", "#701516"),
  gemfile: L("Ruby", "programming", "#701516"),
  jenkinsfile: L("Groovy", "programming", "#4298b8"),
};

// Languages whose source the analyzer can parse deeply (functions,
// complexity, imports). Everything else is only counted.
const ANALYZABLE = new Set([
  "JavaScript", "TypeScript", "Python", "Java", "C", "C++", "C#", "Go", "Ruby", "PHP", "Swift", "Kotlin", "Rust", "Jupyter Notebook",
]);

// Build tooling and shell scripts: real code, but not the program itself.
const SCRIPT_LANGUAGES = new Set(["Shell", "PowerShell", "Batchfile", "Dockerfile", "Makefile", "CMake"]);

// Linguist documentation.yml (root-anchored entries stay root-anchored).
const DOCUMENTATION = [
  /^[Dd]ocs?\//,
  /(^|\/)[Dd]ocumentation\//,
  /(^|\/)[Jj]avadoc\//,
  /^[Mm]an\//,
  /^[Ee]xamples\//,
  /^[Dd]emos?\//,
  /^[Ss]amples?\//,
  /(^|\/)CHANGE(S|LOG)?(\.|$)/i,
  /(^|\/)CONTRIBUTING(\.|$)/i,
  /(^|\/)COPYING(\.|$)/i,
  /(^|\/)INSTALL(\.|$)/i,
  /(^|\/)LICEN[CS]E(\.|$)/i,
  /(^|\/)README(\.|$)/i,
];

// A subset of Linguist vendor.yml that covers what student repos commit.
const VENDORED = [
  /(^|\/)(3rd|[Tt]hird)[-_]?[Pp]arty\//,
  /(^|\/)vendors?\//i,
  /(^|\/)extern(al)?\//,
  /^deps\//,
  /^[Dd]ependencies\//,
  /(^|\/)node_modules\//,
  /(^|\/)bower_components\//,
  /(^|\/)\.github\//,
  /(^|\/)\.vscode\//,
  /(^|\/)\.idea\//,
  /(^|\/)gradlew(\.bat)?$/,
  /(^|\/)gradle\/wrapper\//,
  /(^|\/)mvnw(\.cmd)?$/,
  /(^|\/)\.mvn\/wrapper\//,
  /(^|\/)Pods\//,
  /(^|\/)Carthage\//,
  /(^|\/)\.yarn\//,
  /(^|\/)(jquery|bootstrap|popper|lodash|underscore|moment|d3|chart|three|angular|react|vue|backbone|modernizr|normalize|font-?awesome|highlight|prism|swiper|slick|select2|datatables|leaflet)([.-][\w.-]*)?\.(js|css)$/i,
  /(^|\/)(MathJax|ckeditor|tinymce|codemirror|ace-builds|pdfjs)\//i,
  /(^|\/)config\.(guess|sub)$/,
  /(^|\/)configure$/,
];

// Minified bundles are never hand-written: Linguist treats files with very
// long lines as vendored, and so do we. A "/*!" banner is NOT a reliable signal
// (Express and many first-party projects use one), so it is not checked.
function looksMinified(sample) {
  if (!sample) return false;
  const lines = sample.split("\n", 12);
  return lines.some((l) => l.length > 1000);
}

const CPP_HINTS = [
  /^\s*#\s*include\s*<(cstdint|cstdio|cstdlib|cstring|cmath|string|vector|map|set|list|array|bitset|queue|deque|stack|forward_list|unordered_map|unordered_set|memory|algorithm|functional|utility|tuple|optional|variant|iostream|istream|ostream|sstream|fstream|thread|mutex|chrono)>/m,
  /^\s*template\s*</m,
  /^[ \t]*(class|struct)\s+\w+\s*(final\s*)?[:{]/m,
  /^[ \t]*(using\s+)?namespace\s+\w+/m,
  /^[ \t]*(private|public|protected):\s*$/m,
  /\bstd::\w+/,
  /\b(nullptr|constexpr|noexcept|static_cast|dynamic_cast|reinterpret_cast)\b/,
];
const OBJC_HINTS = /^\s*(@interface|@implementation|@protocol|@end|#import\s)/m;

// Reads linguist-* overrides a student may have set in .gitattributes, which
// GitHub honours and so must we.
function parseLinguistAttributes(text) {
  const rules = [];
  if (!text) return rules;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const [pattern, ...attrs] = line.split(/\s+/);
    const rule = { re: globToRegex(pattern) };
    for (const a of attrs) {
      const m = a.match(/^(-|!)?linguist-(vendored|documentation|generated|detectable)(?:=(true|false))?$/);
      if (m) rule[m[2]] = !(m[1] || m[3] === "false");
      const lang = a.match(/^linguist-language=(.+)$/);
      if (lang) rule.language = lang[1].replace(/-/g, " ");
    }
    if (Object.keys(rule).length > 1) rules.push(rule);
  }
  return rules;
}

function globToRegex(glob) {
  let g = glob.replace(/^\//, "");
  const anchored = glob.startsWith("/") || g.includes("/");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        re += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if ("\\.+^$()|{}[]".includes(ch)) re += "\\" + ch;
    else re += ch;
  }
  if (g.endsWith("/")) re += ".*";
  return new RegExp((anchored ? "^" : "(^|/)") + re + "(/.*)?$");
}

function attributeOverrides(rules, relPath) {
  const out = {};
  for (const r of rules) if (r.re.test(relPath)) Object.assign(out, r, { re: undefined });
  return out;
}

function detectLanguage(relPath, sample, context) {
  const base = relPath.split("/").pop();
  const lower = base.toLowerCase();
  if (BY_FILENAME[lower]) return BY_FILENAME[lower];
  if (lower.startsWith("dockerfile")) return BY_FILENAME.dockerfile;
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return null;
  const ext = lower.slice(dot);
  const lang = BY_EXTENSION[ext];
  if (!lang) return null;

  if (ext === ".h" && sample) {
    if (OBJC_HINTS.test(sample)) return BY_EXTENSION[".m"];
    if (CPP_HINTS.some((re) => re.test(sample))) return BY_EXTENSION[".cpp"];
    // A plain prototype header in a project with no C sources is a C++ header.
    if (context && context.cppSources > 0 && context.cSources === 0) return BY_EXTENSION[".cpp"];
  }
  return lang;
}

function isDocumentationPath(relPath) {
  return DOCUMENTATION.some((re) => re.test(relPath));
}

function isVendoredPath(relPath, sample) {
  if (VENDORED.some((re) => re.test(relPath))) return true;
  if (/\.min\.(js|css)$/i.test(relPath)) return true;
  if (/\.(js|css)$/i.test(relPath) && looksMinified(sample)) return true;
  return false;
}

// Repository context needed to resolve ambiguous headers.
function repoContext(allRel) {
  let cSources = 0;
  let cppSources = 0;
  for (const p of allRel) {
    if (/\.c$/i.test(p)) cSources++;
    else if (/\.(cpp|cc|cxx|c\+\+|hpp|hh|hxx)$/i.test(p)) cppSources++;
  }
  return { cSources, cppSources };
}

// Turns a notebook's code cells into plain source the analyzer can parse.
function notebookSource(text) {
  try {
    const nb = JSON.parse(text);
    const cells = Array.isArray(nb.cells) ? nb.cells : [];
    const kernel = ((nb.metadata && (nb.metadata.kernelspec || nb.metadata.language_info)) || {});
    const langName = String(kernel.language || kernel.name || "python").toLowerCase();
    const code = cells
      .filter((c) => c.cell_type === "code")
      .map((c) => (Array.isArray(c.source) ? c.source.join("") : String(c.source || "")))
      // Shell escapes and magics are not Python.
      .map((s) => s.split("\n").filter((l) => !/^\s*[!%]/.test(l)).join("\n"))
      .join("\n\n");
    return { code, language: langName.includes("python") ? "Python" : null };
  } catch {
    return null;
  }
}

// Byte shares the way GitHub computes them.
function linguistBreakdown(records) {
  const bytes = new Map();
  for (const r of records) {
    if (!r.lang || !(r.lang.type === "programming" || r.lang.type === "markup")) continue;
    if (r.vendored || r.documentation || r.generated) continue;
    const cur = bytes.get(r.lang.name) || { language: r.lang.name, color: r.lang.color, bytes: 0, files: 0 };
    cur.bytes += r.sizeBytes;
    cur.files++;
    bytes.set(r.lang.name, cur);
  }
  const total = [...bytes.values()].reduce((s, b) => s + b.bytes, 0);
  return [...bytes.values()]
    .map((b) => ({ ...b, percent: total ? Math.round((b.bytes / total) * 1000) / 10 : 0 }))
    .sort((a, b) => b.bytes - a.bytes);
}

function languageByName(languageName) {
  if (!languageName) return null;
  const target = String(languageName).trim().toLowerCase();
  for (const l of [...Object.values(BY_EXTENSION), ...Object.values(BY_FILENAME)]) {
    if (l.name.toLowerCase() === target) return l;
  }
  return null;
}

function colorFor(languageName) {
  const found = languageByName(languageName);
  return found ? found.color : "#8792a5";
}

module.exports = {
  detectLanguage,
  isDocumentationPath,
  isVendoredPath,
  isGeneratedPath,
  repoContext,
  notebookSource,
  linguistBreakdown,
  parseLinguistAttributes,
  attributeOverrides,
  languageByName,
  colorFor,
  ANALYZABLE,
  SCRIPT_LANGUAGES,
};
