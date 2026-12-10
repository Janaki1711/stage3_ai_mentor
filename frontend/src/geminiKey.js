// The user's own Gemini API key lives only in this browser (localStorage) and
// is sent to our backend per request in the X-Gemini-Key header. The backend
// does not store it.

const KEY_STORAGE = "gca.geminiKey";
const USAGE_STORAGE = "gca.geminiUsage";

export const AI_STUDIO_KEY_URL = "https://aistudio.google.com/apikey";
export const AI_STUDIO_CHAT_URL = "https://aistudio.google.com/prompts/new_chat";

export function getGeminiKey() {
  try {
    return localStorage.getItem(KEY_STORAGE) || "";
  } catch {
    return "";
  }
}

export function setGeminiKey(key) {
  try {
    if (key) localStorage.setItem(KEY_STORAGE, key.trim());
    else localStorage.removeItem(KEY_STORAGE);
  } catch {
    // storage blocked: the key works for this session only
  }
}

export function maskKey(key) {
  if (!key) return "";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

export function looksLikeGeminiKey(key) {
  const s = String(key || "").trim();
  return s.length >= 25 && /^[A-Za-z0-9_\-.]+$/.test(s);
}

/** Running totals for this browser: requests, questions and tokens used with the key. */
export function getUsage() {
  try {
    return { requests: 0, questions: 0, promptTokens: 0, outputTokens: 0, ...JSON.parse(localStorage.getItem(USAGE_STORAGE) || "{}") };
  } catch {
    return { requests: 0, questions: 0, promptTokens: 0, outputTokens: 0 };
  }
}

export function recordUsage(result) {
  if (!result || result.cached || !result.usage) return getUsage();
  const u = getUsage();
  const next = {
    requests: u.requests + 1,
    questions: u.questions + (result.questions ? result.questions.length : 0),
    promptTokens: u.promptTokens + (result.usage.promptTokens || 0),
    outputTokens: u.outputTokens + (result.usage.outputTokens || 0),
  };
  try {
    localStorage.setItem(USAGE_STORAGE, JSON.stringify(next));
  } catch {
    // ignore
  }
  return next;
}

export function resetUsage() {
  try {
    localStorage.removeItem(USAGE_STORAGE);
  } catch {
    // ignore
  }
  return getUsage();
}
