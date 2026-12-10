// Detects a project's architecture style (monolith, separate frontend + backend,
// microservices, serverless / backend-as-a-service) from its files, manifests and
// code, so the viva's architecture question has a checked answer instead of a
// guess by the language model.

const STYLES = {
  monolith: "Monolith (one application)",
  "client-server": "Separate frontend + one backend API (client–server)",
  microservices: "Microservices",
  serverless: "Serverless / backend-as-a-service",
};

const MANIFEST_RE = /(?:^|\/)(package\.json|requirements\.txt|pyproject\.toml|setup\.py|pom\.xml|build\.gradle(?:\.kts)?|go\.mod|Cargo\.toml|composer\.json|Gemfile|[^/]+\.csproj|CMakeLists\.txt|Makefile)$/i;
const IGNORE_DIR_RE = /(^|\/)(node_modules|vendor|dist|build|\.next|out|venv|\.venv|env|examples?|samples?|docs?|tests?|__tests__|e2e|scripts|\.github)(\/|$)/i;
const COMPOSE_RE = /(?:^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/i;
const INFRA_IMAGES = /^(postgres|mysql|mariadb|mongo|redis|rabbitmq|kafka|zookeeper|nginx|traefik|elasticsearch|minio|adminer|pgadmin|mailhog|localstack|memcached|prometheus|grafana|keycloak)/i;

const FRONTEND_DIR = /^(frontend|client|web|webapp|ui|app-ui|site|dashboard|mobile)$/i;
const BACKEND_DIR = /^(backend|server|api|services?|app-server)$|[-_]?(service|svc|api|server)$/i;
const FRONTEND_CODE = /\bfrom\s+["'](react|react-dom|vue|svelte|@angular\/core|next(?:\/[\w-]+)?)["']|require\(["'](react|vue)["']\)|\bReactDOM\b|createApp\(|<template>/;
const BACKEND_CODE = /\b(express\(\)|from\s+fastapi\s+import|FastAPI\(|Flask\(__name__\)|from\s+django|@SpringBootApplication|@RestController|NestFactory|new\s+Koa\(|http\.createServer|app\.listen\(|uvicorn\.run|gin\.Default\(|http\.HandleFunc|actix_web|WebApplication\.CreateBuilder)/;
const SERVER_RENDER = /\b(render_template\(|res\.render\(|TemplateResponse\(|return\s+render\(request|@Controller\b[\s\S]{0,200}return\s+"\w+"|ModelAndView)\b/;
const BAAS_CODE = /\b(from\s+supabase\s+import|import\s+firebase_admin|createClient\(\s*[\w.]*SUPABASE|from\s+["']@supabase\/supabase-js["']|supabase\s*\.\s*from\(|initializeApp\(|from\s+["']firebase\/|getFirestore\(|from\s+["']@aws-amplify)/;
const QUEUE_CODE = /\b(amqplib|kafkajs|from\s+kafka\s+import|import\s+pika|pika\.|celery|bullmq|new\s+Queue\(|nats\.connect|@nestjs\/microservices|grpc\.|@grpc\/|import\s+grpc|socket\.io|redis\.publish|\.subscribe\()/;
const HTTP_CALL = /\b(fetch\(|axios[.(]|requests\.(get|post|put|delete)\(|httpx\.|RestTemplate|WebClient|http\.Get\()/;
const LAYER_DIRS = ["controllers", "routes", "routers", "api", "services", "models", "schemas", "views", "templates", "repositories", "repository", "middleware", "handlers", "components", "pages", "utils"];
const ENTRY_NAMES = /(^|\/)(main\.(py|go|rs|java|kt|c|cpp|cs|ts|js)|app\.(py|js|ts)|server\.(js|ts|py)|index\.(js|ts)|run\.py|manage\.py|wsgi\.py|asgi\.py|Program\.cs|Application\.java|src\/main\.(tsx|jsx|ts|js)|app\/layout\.(tsx|jsx)|pages\/_app\.(tsx|jsx|js))$/i;

/** Service names from a docker-compose file that build application code (databases and proxies excluded). */
function composeAppServices(text) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex((l) => /^services:\s*$/.test(l));
  if (start === -1) return [];
  const services = [];
  let current = null;
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\S/.test(l)) break; // next top-level key
    const name = l.match(/^ {2}([\w.-]+):\s*$/) || l.match(/^\t([\w.-]+):\s*$/);
    if (name) {
      current = { name: name[1], build: false, image: "" };
      services.push(current);
      continue;
    }
    if (!current) continue;
    if (/^\s+build:/.test(l)) current.build = true;
    const img = l.match(/^\s+image:\s*["']?([^"'\s]+)/);
    if (img) current.image = img[1];
  }
  return services.filter((s) => s.build || (s.image && !INFRA_IMAGES.test(s.image.split("/").pop()))).map((s) => s.name);
}

/**
 * files: every relative path in the repo (or the indexed ones for older reports)
 * chunks: indexed code { file, code }
 * readFile(rel): optional, returns file text (used for docker-compose at analysis time)
 */
function detectArchitectureStyle({ files = [], chunks = [], readFile = null, entryPoints = [] } = {}) {
  const allFiles = [...new Set(files.filter(Boolean))];
  const code = new Map();
  for (const c of chunks) {
    if (!c || !c.file || c.kind === "docs") continue;
    code.set(c.file, (code.get(c.file) || "") + "\n" + String(c.code || ""));
  }
  const codeUnder = (dir) => {
    let s = "";
    for (const [f, t] of code) if (dir === "" || f.startsWith(`${dir}/`)) s += t;
    return s;
  };
  const evidence = [];

  // Deployable units: folders with their own manifest (package.json, requirements.txt, pom.xml, ...).
  const unitDirs = new Set();
  for (const f of allFiles) {
    const m = f.match(MANIFEST_RE);
    if (!m || IGNORE_DIR_RE.test(f)) continue;
    const dir = f.slice(0, f.length - m[1].length).replace(/\/$/, "");
    unitDirs.add(dir);
  }
  // A root manifest next to sub-units is usually a workspace file, not an app.
  if (unitDirs.size > 1 && unitDirs.has("")) {
    const rootCode = [...code.keys()].some((f) => !f.includes("/") && /\.(js|ts|py|go|java|rb|php|cs|cpp|c)$/.test(f));
    if (!rootCode) unitDirs.delete("");
  }

  const parts = [];
  for (const dir of [...unitDirs].sort()) {
    const name = dir.split("/").pop() || "(root)";
    const src = codeUnder(dir);
    const filesHere = allFiles.filter((f) => (dir === "" ? true : f.startsWith(`${dir}/`)));
    const feCode = FRONTEND_CODE.test(src) || filesHere.some((f) => /\.(jsx|tsx|vue|svelte)$/.test(f));
    const beCode = BACKEND_CODE.test(src);
    let role = "application";
    if (FRONTEND_DIR.test(name)) role = "frontend";
    else if (BACKEND_DIR.test(name)) role = "backend";
    else if (beCode && feCode) role = "fullstack"; // e.g. Next.js with API routes, Django with templates
    else if (beCode) role = "backend";
    else if (feCode) role = "frontend";
    const entry =
      entryPoints.find((e) => dir === "" || e.startsWith(`${dir}/`)) ||
      filesHere.filter((f) => ENTRY_NAMES.test(f) && !IGNORE_DIR_RE.test(f)).sort((a, b) => a.length - b.length)[0] ||
      null;
    parts.push({ name, folder: dir ? `${dir}/` : "(root)", role, entry });
  }
  if (!parts.length) {
    const entry = entryPoints[0] || allFiles.filter((f) => ENTRY_NAMES.test(f)).sort((a, b) => a.length - b.length)[0] || null;
    parts.push({ name: "(root)", folder: "(root)", role: "application", entry });
  }

  const allCode = [...code.values()].join("\n");
  const backends = parts.filter((p) => p.role === "backend");
  const frontends = parts.filter((p) => p.role === "frontend");

  // docker-compose services (only readable at analysis time).
  let composeServices = [];
  const composeFile = allFiles.find((f) => COMPOSE_RE.test(f) && !IGNORE_DIR_RE.test(f));
  if (composeFile && readFile) {
    try {
      composeServices = composeAppServices(readFile(composeFile));
    } catch {
      composeServices = [];
    }
  }
  const usesQueue = QUEUE_CODE.test(allCode);
  const gateway = allFiles.some((f) => /(^|\/)(api-?gateway|gateway)(\/|$)/i.test(f));
  const usesBaas = BAAS_CODE.test(allCode);
  const serverlessDir = allFiles.find((f) => /(^|\/)(netlify\/functions|supabase\/functions|functions\/src|api\/[\w-]+\.(js|ts))|(^|\/)serverless\.ya?ml$|(^|\/)firebase\.json$/i.test(f));
  const serverRendered = SERVER_RENDER.test(allCode) || allFiles.some((f) => /(^|\/)templates\/[^/]+\.(html|jinja2?|ejs|hbs)$|\.(ejs|hbs|jsp|php|erb)$/i.test(f));
  const httpCalls = HTTP_CALL.test(allCode);

  let style;
  let confidence;
  if (backends.length >= 3 || composeServices.length >= 3 || (backends.length >= 2 && (usesQueue || gateway || composeServices.length >= 2))) {
    style = "microservices";
    confidence = composeServices.length >= 2 || usesQueue || gateway ? "high" : "medium";
    evidence.push(`${Math.max(backends.length, composeServices.length)} separately deployable services: ${(composeServices.length >= backends.length ? composeServices : backends.map((b) => b.folder)).join(", ")}`);
    if (composeFile) evidence.push(`${composeFile} runs ${composeServices.length} application services`);
    if (usesQueue) evidence.push("services talk through a message queue / RPC library");
    if (gateway) evidence.push("an API gateway folder");
  } else if (backends.length >= 1 && frontends.length >= 1) {
    style = "client-server";
    confidence = backends.length === 1 ? "high" : "medium";
    evidence.push(`frontend in ${frontends.map((p) => p.folder).join(", ")} and backend in ${backends.map((p) => p.folder).join(", ")}, each with its own manifest`);
    if (httpCalls) evidence.push("the frontend calls the backend over HTTP");
  } else if (!backends.length && (usesBaas || serverlessDir)) {
    style = "serverless";
    confidence = usesBaas && !BACKEND_CODE.test(allCode) ? "high" : "medium";
    if (usesBaas) evidence.push("the app talks directly to a hosted backend (Supabase / Firebase / Amplify) with no server of its own");
    if (serverlessDir) evidence.push(`serverless functions or config: ${serverlessDir}`);
  } else {
    style = "monolith";
    confidence = parts.length <= 1 ? "high" : "medium";
    if (serverRendered) evidence.push("pages are rendered by the server (templates) in the same application");
    evidence.push(parts.length <= 1 ? `one application${parts[0] && parts[0].entry ? ` started from ${parts[0].entry}` : ""}` : `one main application (${parts.map((p) => p.folder).join(", ")})`);
  }

  const communication = [];
  if (style !== "monolith" && httpCalls) communication.push("REST / HTTP calls");
  if (/socket\.io|new WebSocket\(|websockets?\b/i.test(allCode)) communication.push("WebSockets");
  if (usesQueue) communication.push("message queue / RPC");
  if (usesBaas) communication.push("hosted database client (Supabase/Firebase)");
  if (style === "monolith") communication.push("direct function calls inside one program");

  const dirNames = new Set(allFiles.flatMap((f) => f.split("/").slice(0, -1).map((d) => d.toLowerCase())));
  const layers = LAYER_DIRS.filter((d) => dirNames.has(d));

  return {
    style,
    label: STYLES[style],
    confidence,
    evidence,
    parts,
    communication,
    layers,
    alsoUsesBaas: style !== "serverless" && usesBaas,
    serverRendered,
  };
}

/** Plain-text block for prompts. */
function architectureText(a) {
  if (!a) return "";
  const lines = [
    `Detected style: ${a.label} (confidence: ${a.confidence})${a.alsoUsesBaas ? "; the backend also uses a hosted database service (Supabase/Firebase)" : ""}`,
    `Evidence: ${a.evidence.join("; ")}`,
    `Parts: ${a.parts.map((p) => `${p.folder} [${p.role}]${p.entry ? ` entry ${p.entry}` : ""}`).join("; ")}`,
  ];
  if (a.communication.length) lines.push(`How the parts communicate: ${a.communication.join(", ")}`);
  if (a.layers.length) lines.push(`Layer folders: ${a.layers.join(", ")}`);
  lines.push(`The four style choices to use in an architecture MCQ: ${Object.values(STYLES).join(" | ")}`);
  return lines.join("\n");
}

module.exports = { detectArchitectureStyle, architectureText, ARCHITECTURE_STYLES: STYLES };
