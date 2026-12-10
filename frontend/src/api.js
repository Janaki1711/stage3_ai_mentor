async function request(url, options) {
  const res = await fetch(url, options);
  const isJson = (res.headers.get("content-type") || "").includes("application/json");
  const data = isJson ? await res.json() : null;
  if (!res.ok) {
    if (res.status === 404 && !(data && data.error) && /^\/api\/(gemini|analyze\/[^/]+\/questions)/.test(url)) {
      throw new Error("The backend running on port 4000 is an older version without the Gemini feature. Stop it and start the backend from this project (stage3_ai_mentor/backend: npm start).");
    }
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  return data;
}

export function analyzeRepo(repoUrl, { weights, rubricId } = {}) {
  return request("/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoUrl, weights, rubricId }),
  });
}

export const fetchHistory = (limit = 20) => request(`/api/history?limit=${limit}`);
export const fetchAnalysisById = (id) => request(`/api/analyze/${id}`);

export const fetchRubrics = () => request("/api/rubrics");

export const saveRubric = (name, weights) =>
  request("/api/rubrics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, weights }),
  });

export const deleteRubric = (id) => request(`/api/rubrics/${id}`, { method: "DELETE" });

export const createBatch = ({ csv, rows, name, weights, rubricId }) =>
  request("/api/batches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ csv, rows, name, weights, rubricId }),
  });

export const addToBatch = (id, rows) =>
  request(`/api/batches/${id}/items`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rows }),
  });

export const retryBatch = (id) => request(`/api/batches/${id}/retry`, { method: "POST" });

export const fetchGithubStatus = () => request("/api/github/status");

export const fetchBatches = () => request("/api/batches");
export const fetchBatch = (id) => request(`/api/batches/${id}`);

export const fetchRepoChat = (id) => request(`/api/analyze/${id}/chat`);
export const sendRepoChat = (id, question, history = []) =>
  request(`/api/analyze/${id}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, history }),
  });

export const clearRepoChat = (id) => request(`/api/analyze/${id}/chat`, { method: "DELETE" });

export const fetchLlmStatus = () => request("/api/llm/status");

export const fetchFocusedViva = (id, focus, { refresh = false } = {}) =>
  request(`/api/analyze/${id}/viva/focus`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ focus, refresh }),
  });

async function readNdjsonStream(res, onEvent) {
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error((data && data.error) || `Request failed (${res.status})`);
  }
  if (!res.body) throw new Error("Streaming is unavailable in this browser.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let donePayload = null;

  const handleLine = (raw) => {
    const line = raw.trim();
    if (!line) return;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      return;
    }
    if (ev.type === "error") throw new Error(ev.error || "Streaming request failed.");
    if (ev.type === "done") donePayload = ev;
    if (onEvent) onEvent(ev);
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      handleLine(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  if (buf.trim()) handleLine(buf);
  return donePayload;
}

export async function explainRepoChatStream(id, { question, citations, messageId, history, model, notes }, { onMeta, onToken, signal } = {}) {
  const res = await fetch(`/api/analyze/${id}/chat/explain`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, citations, messageId, history, model, notes }),
    signal,
  });
  return readNdjsonStream(res, (ev) => {
    if (ev.type === "meta" && onMeta) onMeta(ev);
    else if (ev.type === "token" && onToken) onToken(ev.text || "");
  });
}

export async function tailorVivaStream(id, { refresh = false } = {}, { onMeta, onQuestion, signal } = {}) {
  const res = await fetch(`/api/analyze/${id}/viva/ai/stream`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh }),
    signal,
  });
  return readNdjsonStream(res, (ev) => {
    if (ev.type === "meta" && onMeta) onMeta(ev);
    else if (ev.type === "question" && onQuestion && ev.question) onQuestion(ev.question, ev.index);
  });
}

// ---------------------------------------------------------------------------
// Gemini (bring-your-own-key) question generator
// ---------------------------------------------------------------------------
function geminiHeaders(key) {
  const h = { "Content-Type": "application/json" };
  if (key) h["X-Gemini-Key"] = key;
  return h;
}

export const fetchGeminiStatus = () => request("/api/gemini/status");

export const checkGeminiKey = (key) =>
  request("/api/gemini/check", { method: "POST", headers: geminiHeaders(key), body: "{}" });

export const fetchLatestQuestions = (id) => request(`/api/analyze/${id}/questions/latest`);

export const fetchQuestionPrompt = (id, options) =>
  request(`/api/analyze/${id}/questions/prompt`, {
    method: "POST",
    headers: geminiHeaders(),
    body: JSON.stringify({ options }),
  });

export const generateGeminiQuestions = (id, { options, refresh = false, key, signal }) =>
  request(`/api/analyze/${id}/questions/generate`, {
    method: "POST",
    headers: geminiHeaders(key),
    body: JSON.stringify({ options, refresh }),
    signal,
  });

export const importGeminiQuestions = (id, { options, text }) =>
  request(`/api/analyze/${id}/questions/import`, {
    method: "POST",
    headers: geminiHeaders(),
    body: JSON.stringify({ options, text }),
  });
