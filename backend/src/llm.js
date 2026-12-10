// Local 100% offline LLM bridge via Ollama (http://127.0.0.1:11434).
// Automatically selects an installed code-capable model when available and
// fails fast when Ollama is not running so core static analysis never stalls.

const { resolveOllamaUrl } = require("./rag");

const PREFERRED_MODELS = [
  "qwen2.5-coder:1.5b",
  "qwen2.5-coder:3b",
  "qwen2.5-coder:7b",
  "qwen2.5-coder",
  "qwen3:1.7b",
  "qwen3:4b",
  "qwen3:8b",
  "llama3.2:1b",
  "llama3.2:3b",
  "llama3.2",
  "deepseek-r1:7b",
];

function pickModel(installed) {
  if (process.env.OLLAMA_MODEL) {
    const exact = installed.find((m) => m === process.env.OLLAMA_MODEL || m.startsWith(`${process.env.OLLAMA_MODEL}:`));
    if (exact) return exact;
    return process.env.OLLAMA_MODEL;
  }
  for (const pref of PREFERRED_MODELS) {
    const hit = installed.find((m) => m === pref || m.startsWith(pref));
    if (hit) return hit;
  }
  const nonEmbed = installed.find((m) => !/embed|minilm|bge/i.test(m));
  return nonEmbed || installed[0] || null;
}

async function checkOllamaStatus() {
  const url = resolveOllamaUrl();
  try {
    const res = await fetch(`${url}/api/tags`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { available: false, url, reason: `Ollama returned HTTP ${res.status}`, models: [], selectedModel: null };
    const body = await res.json();
    const models = (body.models || []).map((m) => m.name).filter(Boolean);
    const selectedModel = pickModel(models);
    if (!selectedModel) {
      return {
        available: false,
        url,
        models,
        selectedModel: null,
        reason: "Ollama is running, but no chat/code model is pulled yet (run: ollama pull qwen2.5-coder:3b).",
      };
    }
    return { available: true, url, models, selectedModel };
  } catch {
    return {
      available: false,
      url,
      models: [],
      selectedModel: null,
      reason: "Local Ollama service is not running (start Ollama with a local model such as qwen2.5-coder:3b).",
    };
  }
}

function buildOllamaOptions({ numCtx, numPredict, temperature = 0.2, repeatPenalty, repeatLastN, topP }) {
  const opts = {
    temperature,
    num_ctx: numCtx,
    num_predict: numPredict,
  };
  if (typeof repeatPenalty === "number") opts.repeat_penalty = repeatPenalty;
  if (typeof repeatLastN === "number") opts.repeat_last_n = repeatLastN;
  if (typeof topP === "number") opts.top_p = topP;
  return opts;
}

async function chatWithOllama(messages, { model, timeoutMs = 120000, json = false, numPredict = 500, numCtx = 3072, temperature = 0.2, repeatPenalty, topP } = {}) {
  const status = await checkOllamaStatus();
  if (!status.available) {
    const err = new Error(status.reason);
    err.offlineUnavailable = true;
    throw err;
  }
  const activeModel = model || status.selectedModel;
  const body = {
    model: activeModel,
    messages,
    stream: false,
    keep_alive: "30m",
    options: buildOllamaOptions({ numCtx, numPredict, temperature, repeatPenalty, topP }),
  };
  if (json) body.format = "json";

  const res = await fetch(`${status.url}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ollama error (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }
  const data = await res.json();
  return {
    model: activeModel,
    content: (data.message && data.message.content) || "",
  };
}

async function streamChatWithOllama(messages, { model, timeoutMs = 120000, numPredict = 280, numCtx = 2048, temperature = 0.2, repeatPenalty, repeatLastN, topP, signal } = {}, onToken) {
  const status = await checkOllamaStatus();
  if (!status.available) {
    const err = new Error(status.reason);
    err.offlineUnavailable = true;
    throw err;
  }
  const activeModel = model || status.selectedModel;
  const body = {
    model: activeModel,
    messages,
    stream: true,
    keep_alive: "30m",
    options: buildOllamaOptions({ numCtx, numPredict, temperature, repeatPenalty, repeatLastN, topP }),
  };

  const timeoutSig = AbortSignal.timeout(timeoutMs);
  const combined = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

  const res = await fetch(`${status.url}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: combined,
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(`Ollama error (HTTP ${res.status}): ${text.slice(0, 160)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let full = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const chunk = JSON.parse(line);
        const delta = chunk && chunk.message && chunk.message.content;
        if (delta) {
          full += delta;
          if (onToken) onToken(delta);
        }
      } catch {
        // wait for valid JSON line
      }
    }
  }
  if (buf.trim()) {
    try {
      const tail = JSON.parse(buf.trim());
      const delta = tail && tail.message && tail.message.content;
      if (delta) {
        full += delta;
        if (onToken) onToken(delta);
      }
    } catch {
      // ignore trailing fragment
    }
  }

  return { model: activeModel, content: full.trim() };
}

function parseJsonSafely(text) {
  const clean = String(text || "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  try {
    return JSON.parse(clean);
  } catch {
    const start = clean.indexOf("{");
    const end = clean.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(clean.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractPartialJsonObjects(text) {
  const clean = String(text || "").trim();
  const objs = [];
  let inStr = false;
  let escape = false;
  let depth = 0;
  let start = -1;
  // Wait for first '[' if wrapped in {"items": [...]} so we collect element objects, not the outer wrapper.
  const arrStart = clean.indexOf("[");
  const scanFrom = arrStart !== -1 ? arrStart + 1 : 0;

  for (let i = scanFrom; i < clean.length; i++) {
    const ch = clean[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      if (depth > 0) depth--;
      if (depth === 0 && start !== -1) {
        try {
          objs.push(JSON.parse(clean.slice(start, i + 1)));
        } catch {
          // skip malformed fragment
        }
        start = -1;
      }
    }
  }
  return objs;
}

async function warmOllamaModel() {
  if (process.env.DISABLE_OLLAMA_WARMUP === "1") return;
  try {
    const status = await checkOllamaStatus();
    if (!status.available || !status.selectedModel) return;
    await fetch(`${status.url}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: status.selectedModel,
        messages: [],
        keep_alive: "30m",
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // non-fatal warmup if Ollama is busy or offline
  }
}

module.exports = { checkOllamaStatus, chatWithOllama, streamChatWithOllama, warmOllamaModel, parseJsonSafely, extractPartialJsonObjects };
