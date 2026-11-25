const API = "https://api.github.com";

function parseGithubUrl(input) {
  const trimmed = (input || "").trim();
  const match = trimmed.match(
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?(?:$|[#?])/
  );
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
}

async function ghGet(pathname) {
  const headers = { "User-Agent": "github-code-analyzer", Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return fetch(`${API}${pathname}`, { headers, signal: AbortSignal.timeout(10000) });
}

async function fetchRepoMetadata(owner, repo) {
  let res;
  try {
    res = await ghGet(`/repos/${owner}/${repo}`);
  } catch {
    throw new Error("Could not reach the GitHub API. Check your connection and try again.");
  }
  if (res.status === 404) throw new Error("Repository not found. Check the URL and that the repo is public.");
  if (res.status === 403 || res.status === 429) {
    throw new Error("GitHub API rate limit reached. Set a GITHUB_TOKEN environment variable or try again later.");
  }
  if (!res.ok) throw new Error(`GitHub API error (status ${res.status}).`);
  return res.json();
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
// this costs a single API call and keeps the unauthenticated hourly limit usable.
async function fetchRepoActivity(owner, repo) {
  const pulls = await Promise.allSettled([countItems(`/repos/${owner}/${repo}/pulls?state=all&per_page=1`)]);
  return { pullRequests: pulls[0].status === "fulfilled" ? pulls[0].value : null };
}

// The language bar GitHub shows on the repository page, as byte shares. Fetched
// so the dashboard can show both side by side.
async function fetchRepoLanguages(owner, repo) {
  try {
    const res = await ghGet(`/repos/${owner}/${repo}/languages`);
    if (!res.ok) return null;
    const bytes = await res.json();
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

module.exports = { parseGithubUrl, fetchRepoMetadata, fetchRepoActivity, fetchRepoLanguages, forkProvenance };
