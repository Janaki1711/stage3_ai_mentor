// Shared path classification and safe text decoding used across analyzer modules
// so "what counts as student-written code" and UTF-8/UTF-16 decoding stay consistent.
const fs = require("fs");

const GENERATED_DIR = /(?:^|\/)(?:node_modules|bower_components|vendor|venv|\.venv|virtualenv|__pycache__|dist|build|out|target|coverage|\.next|\.nuxt|\.cache|\.parcel-cache|migrations|site-packages|third_party|external|libs?\/vendor)\//i;

const GENERATED_FILE = /(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|npm-shrinkwrap\.json|poetry\.lock|Pipfile\.lock|composer\.lock|Cargo\.lock|Gemfile\.lock|go\.sum|\.min\.(?:js|css)|\.bundle\.js|\.chunk\.js|\.map|\.pb\.(?:cc|cpp|c|h|hpp|go|js|ts|swift)|_pb2\.py|_pb2_grpc\.py|\.generated\.[\w]+|\.g\.dart|\.freezed\.dart|(?:^|\/)onnxruntime_[\w.]+\.h)$/i;

// Artifacts that should never be committed to a student repository.
const ARTIFACT_RULES = [
  { re: /(?:^|\/)node_modules\//, label: "node_modules/", kind: "dependencies" },
  { re: /(?:^|\/)bower_components\//, label: "bower_components/", kind: "dependencies" },
  { re: /(?:^|\/)(?:venv|\.venv|virtualenv|env)\/(?:bin|lib|Scripts|Include)\//i, label: "Python virtualenv", kind: "dependencies" },
  { re: /(?:^|\/)__pycache__\//, label: "__pycache__/", kind: "build output" },
  { re: /\.pyc$/, label: "*.pyc", kind: "build output" },
  { re: /(?:^|\/)(?:dist|build|out)\//, label: "build output folder", kind: "build output" },
  { re: /(?:^|\/)target\/(?:classes|test-classes)\//, label: "target/classes", kind: "build output" },
  { re: /\.class$/, label: "*.class", kind: "build output" },
  { re: /(?:^|\/)coverage\//, label: "coverage/", kind: "build output" },
  { re: /(?:^|\/)\.idea\//, label: ".idea/", kind: "editor config" },
  { re: /(?:^|\/)\.vscode\//, label: ".vscode/", kind: "editor config" },
  { re: /(?:^|\/)\.DS_Store$/, label: ".DS_Store", kind: "OS junk" },
  { re: /(?:^|\/)Thumbs\.db$/i, label: "Thumbs.db", kind: "OS junk" },
  { re: /(?:^|\/)\.env(?:\.(?!example|sample|template|dist)[\w.-]+)?$/, label: ".env", kind: "secrets" },
  { re: /\.(?:log)$/i, label: "*.log", kind: "logs" },
  { re: /\.(?:zip|rar|7z|tar|tgz|gz)$/i, label: "archive", kind: "archive" },
  { re: /\.(?:exe|dll|so|dylib|jar|war)$/i, label: "binary", kind: "binary" },
];

const BOT_RE = /\[bot\]|^(?:dependabot|github-actions|renovate|greenkeeper|snyk-bot|semantic-release|imgbot|allcontributors|codecov|mergify|stale)(?:\[bot\])?$/i;

const CODE_EXT = /\.(?:js|jsx|mjs|cjs|ts|tsx|vue|svelte|py|java|c|h|cpp|hpp|cc|cs|go|rb|php|swift|kt|kts|rs|scala|dart|m|mm|sql|sh|bash|ps1|r|jl|pl|lua|ex|exs|clj|hs)$/i;
const DOC_EXT = /\.(?:md|markdown|rst|txt|adoc|pdf|docx?|odt|ipynb)$/i;
const STYLE_EXT = /\.(?:css|scss|sass|less|styl)$/i;
const MARKUP_EXT = /\.(?:html?|xml|svg|ejs|hbs|pug|jinja2?|twig)$/i;
const CONFIG_EXT = /\.(?:json|ya?ml|toml|ini|cfg|conf|properties|env|lock|gradle|plist)$/i;
const CONFIG_NAME = /(?:^|\/)(?:\.[\w.-]+rc|\.gitignore|\.gitattributes|\.editorconfig|Dockerfile|Makefile|Procfile|LICENSE|CODEOWNERS|[\w.-]*\.config\.[\w]+)$/i;

// Groups a path for contribution reporting: writing application code is a
// different kind of work from editing a README or a config file.
function classifyContribution(relPath) {
  if (CODE_EXT.test(relPath)) return "code";
  if (DOC_EXT.test(relPath)) return "docs";
  if (STYLE_EXT.test(relPath)) return "style";
  if (MARKUP_EXT.test(relPath)) return "markup";
  if (CONFIG_EXT.test(relPath) || CONFIG_NAME.test(relPath)) return "config";
  return "other";
}

function isGeneratedPath(relPath) {
  return GENERATED_DIR.test(relPath) || GENERATED_FILE.test(relPath);
}

function classifyArtifact(relPath) {
  for (const rule of ARTIFACT_RULES) {
    if (rule.re.test(relPath)) return { label: rule.label, kind: rule.kind };
  }
  return null;
}

function isBotAuthor(name, email) {
  return BOT_RE.test(String(name || "").trim()) || BOT_RE.test(String(email || "").split("@")[0]);
}

function detectUtf16Encoding(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return "utf16le";
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return "utf16be";
  const sampleLen = Math.min(buffer.length - (buffer.length % 2), 512);
  if (sampleLen < 8) return null;
  let oddZero = 0;
  let evenZero = 0;
  const pairs = sampleLen / 2;
  for (let i = 0; i < sampleLen; i += 2) {
    if (buffer[i + 1] === 0 && buffer[i] !== 0) oddZero++;
    if (buffer[i] === 0 && buffer[i + 1] !== 0) evenZero++;
  }
  if (oddZero / pairs > 0.3 && evenZero === 0) return "utf16le";
  if (evenZero / pairs > 0.3 && oddZero === 0) return "utf16be";
  return null;
}

function isUtf16Buffer(buffer) {
  return detectUtf16Encoding(buffer) !== null;
}

function decodeTextBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) return String(buffer || "");
  const enc = detectUtf16Encoding(buffer);
  if (enc === "utf16le") {
    const start = buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe ? 2 : 0;
    const end = buffer.length - ((buffer.length - start) % 2);
    return buffer.subarray(start, end).toString("utf16le").replace(/^\uFEFF/, "").replace(/\u0000/g, "");
  }
  if (enc === "utf16be") {
    const start = buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff ? 2 : 0;
    const evenLen = (buffer.length - start) - ((buffer.length - start) % 2);
    const swapped = Buffer.from(buffer.subarray(start, start + evenLen));
    if (swapped.length >= 2) swapped.swap16();
    return swapped.toString("utf16le").replace(/^\uFEFF/, "").replace(/\u0000/g, "");
  }
  const utf8Start = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  return buffer.subarray(utf8Start).toString("utf8").replace(/^\uFEFF/, "").replace(/\u0000/g, "");
}

function readTextFileSync(filePath) {
  return decodeTextBuffer(fs.readFileSync(filePath));
}

function repairGarbledUtf16String(text) {
  const raw = String(text || "");
  if (!raw || !/\u0000|\uFFFD/.test(raw)) return raw;
  return raw
    .replace(/\u0000/g, "")
    .replace(/[\uFFFD\u0590-\u08FF]+/g, "")
    .replace(/^[\s#=_,;:<>~-]+(?=[A-Za-z0-9])/g, "")
    .replace(/\r/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

const HTML_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  mdash: "-",
  ndash: "-",
  times: "×",
};

function decodeHtmlAndTags(text) {
  return String(text || "")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/?(?:p|div|span|strong|em|b|i|code|h\d|a|img|ul|ol|li|pre)\b[^>]*>/gi, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, code) => {
      const low = code.toLowerCase();
      if (HTML_ENTITIES[low]) return HTML_ENTITIES[low];
      if (low.startsWith("#x")) return String.fromCodePoint(parseInt(low.slice(2), 16) || 32);
      if (low.startsWith("#")) return String.fromCodePoint(parseInt(low.slice(1), 10) || 32);
      return m;
    });
}

function stripLatexMath(text) {
  const convert = (expr) =>
    String(expr || "")
      .replace(/\\times\b/g, "×")
      .replace(/\\cdot\b/g, "·")
      .replace(/\\div\b/g, "/")
      .replace(/\\pm\b/g, "±")
      .replace(/\\le(?:q)?\b/g, "<=")
      .replace(/\\ge(?:q)?\b/g, ">=")
      .replace(/\\neq\b/g, "!=")
      .replace(/\\approx\b/g, "~")
      .replace(/\\(?:rightarrow|to)\b/g, "->")
      .replace(/\^\s*\\circ\b/g, " deg")
      .replace(/\\%/g, "%")
      .replace(/\\(?:text|mathbf|mathrm|mathit|textit|textbf)\{([^}]*)\}/g, "$1")
      .replace(/\\frac\{([^}]*)\}\{([^}]*)\}/g, "$1/$2")
      .replace(/\\[a-zA-Z]+/g, "")
      .replace(/[{}]/g, "")
      .replace(/\s+/g, " ")
      .trim();

  return String(text || "")
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => convert(inner))
    .replace(/\$(?!\d+(?:\.\d+)?(?:\s+[A-Za-z]|[,.;!?)]|$))([^$\n]{1,100}?)\$/g, (m, inner) => {
      if (/[\\^_=<>]|(?:\d\s*[+\-*/]\s*\d)/.test(inner)) return convert(inner);
      return m;
    })
    .replace(/\\times\b/g, "×")
    .replace(/\\cdot\b/g, "·")
    .replace(/\\le(?:q)?\b/g, "<=")
    .replace(/\\ge(?:q)?\b/g, ">=")
    .replace(/\^\s*\\circ\b/g, " deg");
}

function stripDanglingListEnd(str) {
  return String(str || "")
    .replace(/\s+\d+\.\s+[^.!?]{0,48}$/, "")
    .replace(/(?:\s+\d+\.|\s*[,;:\-–—&(]+)\s*$/, "")
    .replace(/\s+(?:a|an|the|and|or|of|in|on|for|with|using|from|to|at|by|as)$/i, "")
    .replace(/[,;:\-–—&\s]+$/, "")
    .trim();
}

function cleanProseText(text, maxLen = 0, { ellipsis = true } = {}) {
  let s = repairGarbledUtf16String(text);
  if (!s) return "";
  s = stripLatexMath(decodeHtmlAndTags(s))
    .replace(/\r/g, " ")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!maxLen || s.length <= maxLen) {
    if (s.length > 160 && !/[.!?)]$/.test(s) && /\s+\d+\.\s+[^.!?]{0,48}$/.test(s)) {
      const trimmed = stripDanglingListEnd(s);
      return trimmed && ellipsis ? `${trimmed}...` : trimmed || s;
    }
    return s;
  }

  const sub = s.slice(0, maxLen + 1);
  // 1. Prefer complete sentence ending (ignoring numbered list items like "1. " or decimals)
  let bestSentenceEnd = -1;
  for (const m of sub.matchAll(/(?<![0-9A-Z])[.!?](?=\s|$)/g)) {
    if (m.index >= Math.floor(maxLen * 0.45) && m.index + 1 <= maxLen) {
      bestSentenceEnd = m.index + 1;
    }
  }
  if (bestSentenceEnd > 0) return sub.slice(0, bestSentenceEnd).trim();

  // 2. Fall back cleanly to whole-word boundary without trailing list numbers or hanging words
  const floorEnd = Math.min(maxLen, sub.length);
  const lastSpace = sub.slice(0, floorEnd).lastIndexOf(" ");
  let clipped = (lastSpace >= Math.floor(maxLen * 0.4) ? sub.slice(0, lastSpace) : sub.slice(0, floorEnd)).trim();
  clipped = stripDanglingListEnd(clipped);
  return clipped && ellipsis ? `${clipped}...` : clipped;
}

module.exports = {
  isGeneratedPath,
  classifyArtifact,
  isBotAuthor,
  classifyContribution,
  isUtf16Buffer,
  decodeTextBuffer,
  readTextFileSync,
  repairGarbledUtf16String,
  cleanProseText,
};
