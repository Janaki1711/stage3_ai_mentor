const path = require("path");
const os = require("os");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const simpleGit = require("simple-git");

const { analyzeRepository } = require("./analyzer");
const { analyzeDependencies } = require("./dependencies");
const { analyzeGitHistory } = require("./gitHistory");
const { analyzeArchitecture } = require("./architecture");
const { analyzeOriginality } = require("./originality");
const { checkArchive } = require("./softwareHeritage");
const { colorFor } = require("./languages");
const { buildVivaSheet } = require("./viva");
const { computeScores } = require("./scoring");
const { parseGithubUrl, fetchRepoMetadata, fetchRepoActivity, fetchRepoLanguages, forkProvenance } = require("./github");
const { BUILT_IN, DEFAULT_WEIGHTS, validateRubric, normalizeWeights } = require("./rubric");
const { parseRoster } = require("./roster");
const store = require("./db");

const app = express();
const PORT = process.env.PORT || 4000;
const ANALYSIS_VERSION = 5;
const FULL_HISTORY_MAX_KB = 300000;

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.text({ type: "text/csv", limit: "2mb" }));

function buildHealth(metadata, activity, flags, testing, authorship) {
  const pushedAt = metadata.pushed_at || null;
  const license = metadata.license && metadata.license.spdx_id && metadata.license.spdx_id !== "NOASSERTION" ? metadata.license : null;
  return {
    license: {
      present: Boolean(license) || flags.hasLicenseFile,
      spdx: license ? license.spdx_id : null,
      name: license ? license.name : null,
    },
    createdAt: metadata.created_at || null,
    pushedAt,
    daysSincePush: pushedAt ? Math.floor((Date.now() - new Date(pushedAt).getTime()) / 86400000) : null,
    archived: Boolean(metadata.archived),
    openIssues: metadata.open_issues_count ?? null,
    commits30: authorship && authorship.available ? authorship.commits30 : null,
    commits90: authorship && authorship.available ? authorship.commits90 : null,
    contributors: authorship && authorship.available ? authorship.contributorCount : null,
    branches: authorship && authorship.available ? authorship.branches : null,
    pullRequests: activity.pullRequests,
    mergeCommits: authorship && authorship.available ? authorship.mergeCommits : null,
    hasCI: flags.hasCI,
    hasReadme: flags.hasReadme,
    hasGitignore: flags.hasGitignore,
    hasTests: testing.hasTests,
    topics: metadata.topics || [],
  };
}

// Runs the whole pipeline for one repository and returns the saved result.
async function runAnalysis(repoUrl, { weights, skipArchive = false } = {}) {
  const parsed = parseGithubUrl(repoUrl);
  if (!parsed) {
    const err = new Error("Please provide a valid GitHub repository URL, e.g. https://github.com/owner/repo");
    err.status = 400;
    throw err;
  }

  const { owner, repo } = parsed;
  const cloneUrl = `https://github.com/${owner}/${repo}.git`;
  const tempDir = path.join(os.tmpdir(), "gh-code-analyzer", crypto.randomUUID());

  try {
    let metadata;
    try {
      metadata = await fetchRepoMetadata(owner, repo);
    } catch (metaErr) {
      const err = new Error(metaErr.message);
      err.status = 404;
      throw err;
    }

    fs.mkdirSync(tempDir, { recursive: true });
    const activityPromise = fetchRepoActivity(owner, repo);
    const languagesPromise = fetchRepoLanguages(owner, repo);

    const shallow = (metadata.size || 0) > FULL_HISTORY_MAX_KB;
    const cloneOptions = shallow ? ["--depth", "100", "--single-branch", "--no-tags"] : ["--single-branch", "--no-tags"];
    await simpleGit().clone(cloneUrl, tempDir, cloneOptions);
    const git = simpleGit(tempDir);

    const { manifestPaths, flags, internals, ...analysis } = analyzeRepository(tempDir);

    const [{ dependencies, vulnerabilities }, activity, authorship] = await Promise.all([
      analyzeDependencies(tempDir, manifestPaths),
      activityPromise,
      analyzeGitHistory(git, { shallow }),
    ]);

    const architecture = analyzeArchitecture(tempDir, {
      allRel: internals.allRel,
      importsByFile: internals.importsByFile,
      sourceFiles: internals.sourceFilePaths,
      envUsage: internals.envUsage,
      hasTests: analysis.testing.hasTests,
      hasCI: flags.hasCI,
      hasLicense: flags.hasLicenseFile || Boolean(metadata.license && metadata.license.spdx_id !== "NOASSERTION"),
      godFiles: internals.godFiles.slice(0, 8),
    });

    const originality = analyzeOriginality({
      allRel: internals.allRel,
      fileRecords: internals.fileRecords,
      fingerprintsByFile: internals.fingerprintsByFile,
      singleTouchFiles: authorship.available ? authorship.singleTouchFiles : [],
      repoUrl: metadata.html_url || cloneUrl,
      store: { findSimilar: store.findSimilar },
    });

    // Only student-written files are worth checking against the archive;
    // scaffolding matches by definition.
    const archiveTargets = internals.archiveCandidates.filter(
      (c) => !c.isTest && !originality.boilerplateSetPaths.includes(c.path)
    );
    const archive = skipArchive
      ? { available: false, checked: 0, matched: 0, matches: [], reason: "Archive lookup skipped for this run.", nearMatch: { attempted: false } }
      : await checkArchive(archiveTargets, { git, ownRepo: `${owner}/${repo}` });

    const viva = await buildVivaSheet(git, internals.functionStats, { hasHistory: authorship.available });

    analysis.testing.frameworks = dependencies.testFrameworks;
    const provenance = forkProvenance(metadata);
    const health = buildHealth(metadata, activity, flags, analysis.testing, authorship);
    const scoring = computeScores(
      { ...analysis, dependencies, vulnerabilities, health, architecture, originality, authorship, provenance, archive },
      weights
    );

    const githubLanguages = await languagesPromise;
    analysis.languages.github = githubLanguages && githubLanguages.map((l) => ({ ...l, color: colorFor(l.language) }));
    const { fingerprint, boilerplateSetPaths, ...originalityPublic } = originality;
    if (authorship.available) delete authorship.singleTouchFiles;

    const result = {
      analysisVersion: ANALYSIS_VERSION,
      repo: {
        owner,
        name: repo,
        fullName: metadata.full_name || `${owner}/${repo}`,
        description: metadata.description || "",
        stars: metadata.stargazers_count ?? 0,
        forks: metadata.forks_count ?? 0,
        defaultBranch: metadata.default_branch || "main",
        language: metadata.language || null,
        url: metadata.html_url || `https://github.com/${owner}/${repo}`,
      },
      ...analysis,
      summary: { ...analysis.summary, overallScore: scoring.overallScore, grade: scoring.grade },
      categories: scoring.categories,
      recommendations: scoring.recommendations,
      weightsUsed: weights || DEFAULT_WEIGHTS,
      dependencies,
      vulnerabilities,
      health,
      authorship,
      architecture,
      originality: originalityPublic,
      provenance,
      archive,
      viva,
    };

    const id = store.saveAnalysis({
      repoUrl: result.repo.url,
      repoName: repo,
      owner,
      defaultBranch: result.repo.defaultBranch,
      stars: result.repo.stars,
      result,
    });

    if (fingerprint.exact.length + fingerprint.structural.length) {
      try {
        store.saveFingerprint(result.repo.url, fingerprint);
      } catch (err) {
        console.error("fingerprint save failed", err.message);
      }
    }

    return { id, ...result };
  } finally {
    fs.rm(tempDir, { recursive: true, force: true }, () => {});
  }
}

app.post("/api/analyze", async (req, res) => {
  const { repoUrl, weights, rubricId } = req.body || {};
  try {
    const resolved = resolveWeights(rubricId, weights);
    const result = await runAnalysis(repoUrl, { weights: resolved.weights });
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error(err);
    const message =
      err.message && err.message.includes("not found")
        ? "Repository not found or is private. Only public repositories can be analyzed."
        : "Failed to analyze repository. " + (err.message || "");
    res.status(500).json({ error: message });
  }
});

function resolveWeights(rubricId, explicitWeights) {
  if (explicitWeights) return { weights: normalizeWeights(explicitWeights), name: "Custom" };
  if (rubricId) {
    const builtIn = BUILT_IN.find((r) => r.id === rubricId);
    if (builtIn) return { weights: normalizeWeights(builtIn.weights), name: builtIn.name };
    const saved = store.getRubric(rubricId);
    if (saved) return { weights: normalizeWeights(saved.weights), name: saved.name };
  }
  return { weights: DEFAULT_WEIGHTS, name: "Balanced (default)" };
}

// ---------------------------------------------------------------------------
// Rubrics
// ---------------------------------------------------------------------------
app.get("/api/rubrics", (req, res) => {
  res.json({ builtIn: BUILT_IN, saved: store.listRubrics(), defaults: DEFAULT_WEIGHTS });
});

app.post("/api/rubrics", (req, res) => {
  const check = validateRubric(req.body || {});
  if (!check.ok) return res.status(400).json({ error: check.error });
  const id = store.saveRubric(check.name, check.weights);
  res.json({ id, name: check.name, weights: check.weights });
});

app.delete("/api/rubrics/:id", (req, res) => {
  if (!store.deleteRubric(req.params.id)) return res.status(404).json({ error: "Rubric not found." });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Batch classroom runs
// ---------------------------------------------------------------------------
const running = new Set();

async function processBatch(batchId, weights) {
  if (running.has(batchId)) return;
  running.add(batchId);
  try {
    for (;;) {
      const item = store.nextPendingItem(batchId);
      if (!item) break;
      store.updateBatchItem(item.id, { status: "running" });
      try {
        const result = await runAnalysis(item.repo_url, { weights });
        store.updateBatchItem(item.id, {
          status: "done",
          analysis_id: result.id,
          score: result.summary.overallScore,
          grade: result.summary.grade,
          summary_json: JSON.stringify({
            codeLines: result.summary.totalCodeLines,
            effectiveLines: result.originality.effectiveCodeLines,
            contributors: result.authorship.available ? result.authorship.contributorCount : null,
            commits: result.authorship.available ? result.authorship.commitsAnalyzed : null,
            deletionPercent: result.authorship.available && result.authorship.churn ? result.authorship.churn.deletionPercent : null,
            atomicPercent: result.authorship.available && result.authorship.granularity ? result.authorship.granularity.atomicPercent : null,
            testRatio: result.testing.testToSourceRatioPercent,
            testCases: result.testing.evidence ? result.testing.evidence.cases : 0,
            isFork: result.provenance.isFork,
            archiveMatches: result.archive.available ? result.archive.matched : null,
            topOverlap: result.originality.similarSubmissions.length ? result.originality.similarSubmissions[0] : null,
            categories: result.categories.map((c) => ({ key: c.key, score: c.score })),
          }),
        });
      } catch (err) {
        store.updateBatchItem(item.id, { status: "failed", error: (err.message || "Analysis failed").slice(0, 300) });
      }
    }
    store.setBatchStatus(batchId, "complete");
  } finally {
    running.delete(batchId);
  }
}

app.post("/api/batches", (req, res) => {
  const { csv, name, rubricId, weights } = req.body || {};
  const parsed = parseRoster(csv || "");
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!parsed.rows.length) return res.status(400).json({ error: "No valid GitHub repository URLs were found in that file." });

  const resolved = resolveWeights(rubricId, weights);
  const batchId = store.createBatch({ name, rubricName: resolved.name, weights: resolved.weights, rows: parsed.rows });
  processBatch(batchId, resolved.weights).catch((err) => console.error("batch failed", err));
  res.json({ id: batchId, total: parsed.rows.length, skipped: parsed.skipped, rubric: resolved.name });
});

app.get("/api/batches", (req, res) => res.json(store.listBatches()));

app.get("/api/batches/:id", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Batch not found." });
  res.json(batch);
});

app.get("/api/batches/:id/export.csv", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Batch not found." });
  const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const header = ["student", "identifier", "repo_url", "status", "score", "grade", "code_lines", "student_written_lines", "commits", "contributors", "deletion_percent", "atomic_percent", "test_cases", "is_fork", "archive_matches", "error"];
  const lines = [header.join(",")];
  for (const i of batch.items) {
    const s = i.summary || {};
    lines.push([i.student, i.identifier, i.repoUrl, i.status, i.score, i.grade, s.codeLines, s.effectiveLines, s.commits, s.contributors, s.deletionPercent, s.atomicPercent, s.testCases, s.isFork, s.archiveMatches, i.error].map(esc).join(","));
  }
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", `attachment; filename="batch-${batch.id}-results.csv"`);
  res.send(lines.join("\n"));
});

app.get("/api/history", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 100);
  res.json(store.listAnalyses(limit));
});

app.get("/api/analyze/:id", (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  res.json({ id: row.id, ...row.result });
});

app.get("/api/health", (req, res) => res.json({ status: "ok" }));

app.listen(PORT, () => {
  console.log(`GitHub Code Analyzer backend running on http://localhost:${PORT}`);
});
