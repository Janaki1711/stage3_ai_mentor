const { classifyContribution } = require("./paths");

const API = "https://api.github.com";

let tokenCursor = 0;

function configuredTokens() {
  const pool = String(process.env.GITHUB_TOKENS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (pool.length) return pool;
  return process.env.GITHUB_TOKEN ? [process.env.GITHUB_TOKEN.trim()] : [];
}

function nextGithubToken() {
  const tokens = configuredTokens();
  if (!tokens.length) return null;
  const tok = tokens[tokenCursor % tokens.length];
  tokenCursor = (tokenCursor + 1) % tokens.length;
  return tok;
}

function parseGithubUrl(input) {
  const trimmed = (input || "").trim();
  const match = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:$|[#?])/
  );
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

async function ghGet(pathname, { etag, token } = {}) {
  const headers = { "User-Agent": "github-code-analyzer", Accept: "application/vnd.github+json" };
  const auth = token || nextGithubToken();
  if (auth) headers.Authorization = `Bearer ${auth}`;
  if (etag) headers["If-None-Match"] = etag;
  return fetch(`${API}${pathname}`, { headers, signal: AbortSignal.timeout(10000) });
}

/**
 * Fetches GitHub JSON with conditional ETag caching so 304 responses spend
 * zero rate-limit quota, and rotates tokens if GITHUB_TOKENS is configured.
 */
async function ghGetCachedJson(pathname, cache) {
  const cached = cache && cache.get ? cache.get(`gh:${pathname}`) : null;
  const tokens = configuredTokens();
  const attempts = Math.max(1, tokens.length);
  let lastRes = null;

  for (let i = 0; i < attempts; i++) {
    const token = tokens.length ? nextGithubToken() : null;
    const res = await ghGet(pathname, { etag: cached ? cached.etag : undefined, token });
    lastRes = res;
    if (res.status === 304 && cached) return { ok: true, status: 304, data: cached.body, headers: res.headers };
    if (res.status === 403 || res.status === 429) continue;
    if (!res.ok) return { ok: false, status: res.status, data: null, headers: res.headers };
    const data = await res.json();
    const newEtag = res.headers.get("etag");
    if (cache && cache.set && newEtag) cache.set(`gh:${pathname}`, newEtag, data);
    return { ok: true, status: res.status, data, headers: res.headers };
  }

  return { ok: false, status: lastRes ? lastRes.status : 403, data: cached ? cached.body : null, cachedFallback: Boolean(cached) };
}

async function fetchRepoMetadata(owner, repo, cache) {
  let result;
  try {
    result = await ghGetCachedJson(`/repos/${owner}/${repo}`, cache);
  } catch {
    const err = new Error("Could not reach the GitHub API. Check your connection and try again.");
    err.networkError = true;
    throw err;
  }
  if (result.status === 404) throw new Error("Repository not found. Check the URL and that the repo is public.");
  if (result.status === 403 || result.status === 429) {
    if (result.cachedFallback && result.data) return { ...result.data, _fromCache: true };
    const err = new Error("GitHub API rate limit reached. Set a GITHUB_TOKEN environment variable or try again later.");
    err.rateLimited = true;
    throw err;
  }
  if (!result.ok) throw new Error(`GitHub API error (status ${result.status}).`);
  return result.data;
}

// Number of items for a paginated list endpoint requested with per_page=1.
async function countItems(pathname) {
  const res = await ghGet(pathname);
  if (!res.ok) return null;
  const link = res.headers.get("link");
  const last = link && link.match(/[?&]page=(\d+)>;\s*rel="last"/);
  if (last) return parseInt(last[1], 10);
  const body = await res.json();
  return Array.isArray(body) ? body.length : null;
}

// Commit counts, contributors and branches now come from the local clone, so
// this costs minimal API calls and keeps the unauthenticated hourly limit usable.
async function fetchRepoActivity(owner, repo) {
  const pulls = await Promise.allSettled([countItems(`/repos/${owner}/${repo}/pulls?state=all&per_page=1`)]);
  return { pullRequests: pulls[0].status === "fulfilled" ? pulls[0].value : null };
}

// The language bar GitHub shows on the repository page, as byte shares. Fetched
// so the dashboard can show both side by side.
async function fetchRepoLanguages(owner, repo, cache) {
  try {
    const res = await ghGetCachedJson(`/repos/${owner}/${repo}/languages`, cache);
    if (!res.ok || !res.data) return null;
    const bytes = res.data;
    const total = Object.values(bytes).reduce((s, n) => s + n, 0);
    if (!total) return [];
    return Object.entries(bytes)
      .map(([language, b]) => ({ language, bytes: b, percent: Math.round((b / total) * 1000) / 10 }))
      .sort((a, b) => b.bytes - a.bytes);
  } catch {
    return null;
  }
}

// GitHub permanently records a fork, so a submission that started as someone
// else's finished project cannot hide it.
function forkProvenance(metadata) {
  const name = (r) => (r && r.full_name ? r.full_name : null);
  return {
    isFork: Boolean(metadata.fork),
    parent: name(metadata.parent),
    parentUrl: metadata.parent ? metadata.parent.html_url : null,
    parentPushedAt: metadata.parent ? metadata.parent.pushed_at : null,
    source: name(metadata.source),
    sourceUrl: metadata.source ? metadata.source.html_url : null,
    sourceOwner: metadata.source && metadata.source.owner ? metadata.source.owner.login : null,
    sourceCreatedAt: metadata.source ? metadata.source.created_at : null,
    forksOfThis: metadata.forks_count ?? 0,
    createdAt: metadata.created_at || null,
    isTemplate: Boolean(metadata.is_template),
    generatedFromTemplate: name(metadata.template_repository),
  };
}

// Fetches commits and file diffs added on a fork since diverging from its
// parent repository using GitHub's cross-repo three-dot compare endpoint.
async function fetchForkContribution(metadata, cache) {
  if (!metadata || !metadata.fork || !metadata.parent || !metadata.parent.full_name) return null;
  const parentFull = metadata.parent.full_name;
  const parentBranch = metadata.parent.default_branch || "main";
  const forkOwner = metadata.owner && metadata.owner.login;
  const forkBranch = metadata.default_branch || "main";
  if (!forkOwner) return null;

  try {
    const res = await ghGetCachedJson(
      `/repos/${parentFull}/compare/${encodeURIComponent(parentBranch)}...${encodeURIComponent(forkOwner)}:${encodeURIComponent(forkBranch)}`,
      cache
    );
    if (!res.ok || !res.data) return null;
    const d = res.data;
    const files = Array.isArray(d.files) ? d.files : [];
    let totalAdditions = 0;
    let totalDeletions = 0;
    let codeAdditions = 0;
    let codeDeletions = 0;
    let docsConfigAdditions = 0;
    let filesAdded = 0;
    let filesModified = 0;
    let filesRemoved = 0;
    const topChangedFiles = [];

    for (const f of files) {
      const add = f.additions || 0;
      const del = f.deletions || 0;
      const kind = classifyContribution(f.filename);
      totalAdditions += add;
      totalDeletions += del;
      if (f.status === "added") filesAdded++;
      else if (f.status === "removed") filesRemoved++;
      else filesModified++;

      if (kind === "code") {
        codeAdditions += add;
        codeDeletions += del;
        topChangedFiles.push({ path: f.filename, status: f.status || "modified", additions: add, deletions: del, kind });
      } else {
        docsConfigAdditions += add;
      }
    }

    topChangedFiles.sort((a, b) => b.additions - a.additions);
    return {
      available: true,
      method: "compare-api",
      status: d.status || "diverged",
      commitsAhead: d.ahead_by ?? (Array.isArray(d.commits) ? d.commits.length : 0),
      commitsBehind: d.behind_by ?? 0,
      mergeBaseSha: d.merge_base_commit ? d.merge_base_commit.sha : null,
      filesChanged: files.length,
      filesAdded,
      filesModified,
      filesRemoved,
      totalAdditions,
      totalDeletions,
      codeAdditions,
      codeDeletions,
      docsConfigAdditions,
      topChangedFiles: topChangedFiles.slice(0, 12),
    };
  } catch {
    return null;
  }
}

module.exports = {
  parseGithubUrl, fetchRepoMetadata, fetchRepoActivity, fetchRepoLanguages,
  fetchForkContribution, forkProvenance, nextGithubToken, ghGet, configuredTokens,
};
