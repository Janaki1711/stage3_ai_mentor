// Google Gemini bridge (bring-your-own-key).
//
// The API key comes from the person using the app: they create a free key in
// Google AI Studio (https://aistudio.google.com/apikey), paste it into the
// frontend, and the browser sends it with each request in the
// `X-Gemini-Key` header. The server never stores or logs it. A server-wide
// key can be set with the GEMINI_API_KEY environment variable instead.

const API_BASE = "https://generativelanguage.googleapis.com/v1beta";
const AI_STUDIO_KEY_URL = "https://aistudio.google.com/apikey";

// Same cascade ProjectGate uses: when one model is overloaded or out of quota,
// the next is tried. GEMINI_MODEL (comma-separated) overrides the list.
const DEFAULT_MODELS = ["gemini-3.5-flash", "gemini-3.6-flash", "gemini-3.8-flash", "gemini-flash-latest"];

function modelCascade() {
  const fromEnv = String(process.env.GEMINI_MODEL || "")
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_MODELS;
}

function isPlausibleKey(key) {
  const s = String(key || "").trim();
  return s.length >= 25 && s.length <= 200 && /^[A-Za-z0-9_\-.]+$/.test(s);
}

/** Key from the request header, else the server's GEMINI_API_KEY, else null. */
function resolveGeminiKey(req) {
  const fromHeader = req && req.get ? req.get("x-gemini-key") : "";
  if (fromHeader && isPlausibleKey(fromHeader)) return { key: fromHeader.trim(), source: "user" };
  if (process.env.GEMINI_API_KEY && isPlausibleKey(process.env.GEMINI_API_KEY)) {
    return { key: process.env.GEMINI_API_KEY.trim(), source: "server" };
  }
  return null;
}

function geminiError(message, status, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

/** Short, human reason from Google's error body (quota per minute/day, invalid key...). */
function summarizeGoogleError(code, text) {
  let body = null;
  try {
    body = (JSON.parse(text) || {}).error;
  } catch {
    // non-JSON body
  }
  if (!body) return `HTTP ${code}`;
  let quota = null;
  let retry = "";
  for (const d of body.details || []) {
    const type = String(d["@type"] || "");
    if (/QuotaFailure/.test(type) && d.violations && d.violations.length) quota = d.violations[0];
    if (/RetryInfo/.test(type) && d.retryDelay) retry = String(d.retryDelay).replace(/\.\d+s$/, "s");
  }
  if (quota) {
    const id = String(quota.quotaId || quota.quotaMetric || "");
    const per = /PerMinute/i.test(id) ? "per-minute" : /PerDay/i.test(id) ? "per-day" : "quota";
    return `${per} limit reached${retry ? `, retry in ${retry}` : ""}`;
  }
  return String(body.message || `HTTP ${code}`).split("\n")[0].slice(0, 160);
}

/**
 * One generateContent call with model fallback.
 * Returns { text, model, usage: { promptTokens, outputTokens, totalTokens }, tried }.
 */
async function generateWithGemini(key, { system, prompt, responseSchema, temperature = 0.6, maxOutputTokens = 8192, timeoutMs = 90000, signal } = {}) {
  if (!key) throw geminiError("No Gemini API key. Add your key from Google AI Studio in AI settings.", 401, { needsKey: true });

  const generationConfig = { temperature, maxOutputTokens };
  if (responseSchema) {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseSchema = responseSchema;
  }
  const baseBody = {
    contents: [{ role: "user", parts: [{ text: prompt }] }],
    generationConfig,
  };
  if (system) baseBody.systemInstruction = { parts: [{ text: system }] };

  const tried = [];
  for (const model of modelCascade()) {
    // Thinking off first (faster, cheaper); some models refuse that, so retry once with defaults.
    for (const thinkingOff of [true, false]) {
      const body = thinkingOff
        ? { ...baseBody, generationConfig: { ...generationConfig, thinkingConfig: { thinkingBudget: 0 } } }
        : baseBody;
      const timeoutSig = AbortSignal.timeout(timeoutMs);
      const combined = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;

      let res;
      try {
        res = await fetch(`${API_BASE}/models/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(body),
          signal: combined,
        });
      } catch (err) {
        if (signal && signal.aborted) throw err;
        tried.push(`${model}: network/timeout`);
        break; // next model
      }

      const text = await res.text();
      if (res.ok) {
        let data = {};
        try {
          data = JSON.parse(text);
        } catch {
          tried.push(`${model}: unreadable response`);
          break;
        }
        const cand = (data.candidates || [])[0] || {};
        const out = ((cand.content && cand.content.parts) || []).map((p) => p.text || "").join("");
        if (!out.trim()) {
          tried.push(`${model}: empty (${cand.finishReason || "no text"})`);
          break;
        }
        const u = data.usageMetadata || {};
        return {
          text: out,
          model,
          finishReason: cand.finishReason || null,
          usage: {
            promptTokens: u.promptTokenCount || 0,
            outputTokens: u.candidatesTokenCount || 0,
            totalTokens: u.totalTokenCount || 0,
          },
          tried,
        };
      }

      const reason = summarizeGoogleError(res.status, text);
      // Key problems will not improve on another model: stop right away.
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api key/i.test(text))) {
        throw geminiError(`Gemini rejected the API key (${reason}). Check the key in AI settings.`, 401, { needsKey: true });
      }
      if (res.status === 400 && thinkingOff && /thinking/i.test(text)) continue; // same model, default thinking
      tried.push(`${model}: ${reason}`);
      break; // 404 (model unavailable), 429 (quota), 5xx (overloaded): next model
    }
  }
  const quotaHit = tried.some((t) => /limit reached/.test(t));
  throw geminiError(
    `All Gemini models failed (${tried.join("; ")}).${quotaHit ? " Your free-tier quota may be used up; wait a minute or use another key." : ""}`,
    quotaHit ? 429 : 502,
    { tried }
  );
}

/** Cheap validity check: list one model with the key. */
async function checkGeminiKey(key) {
  if (!key) return { ok: false, reason: "No key provided." };
  try {
    const res = await fetch(`${API_BASE}/models?pageSize=50`, {
      headers: { "x-goog-api-key": key },
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, reason: summarizeGoogleError(res.status, text) };
    let models = [];
    try {
      models = (JSON.parse(text).models || [])
        .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
        .map((m) => String(m.name || "").replace(/^models\//, ""));
    } catch {
      // ignore
    }
    const cascade = modelCascade();
    const preferred = cascade.find((m) => models.includes(m)) || null;
    return { ok: true, preferredModel: preferred, availableCount: models.length };
  } catch {
    return { ok: false, reason: "Could not reach Google's Gemini API from the server." };
  }
}

module.exports = { AI_STUDIO_KEY_URL, resolveGeminiKey, generateWithGemini, checkGeminiKey, modelCascade, isPlausibleKey };
