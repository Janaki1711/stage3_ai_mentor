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
