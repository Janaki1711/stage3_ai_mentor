async function request(url, options) {
  const res = await fetch(url, options);
  const isJson = (res.headers.get("content-type") || "").includes("application/json");
  const data = isJson ? await res.json() : null;
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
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

export const createBatch = ({ csv, name, weights, rubricId }) =>
  request("/api/batches", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ csv, name, weights, rubricId }),
  });

export const fetchBatches = () => request("/api/batches");
export const fetchBatch = (id) => request(`/api/batches/${id}`);

export const fetchRepoChat = (id) => request(`/api/analyze/${id}/chat`);
export const sendRepoChat = (id, question) =>
  request(`/api/analyze/${id}/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });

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

export async function explainRepoChatStream(id, { question, citations, messageId }, { onMeta, onToken, signal } = {}) {
  const res = await fetch(`/api/analyze/${id}/chat/explain`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question, citations, messageId }),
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
