const path = require("path");
const os = require("os");
const fs = require("fs");
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const simpleGit = require("simple-git");

for (const envCandidate of [path.join(__dirname, "..", ".env"), path.join(__dirname, "..", "..", ".env")]) {
  if (fs.existsSync(envCandidate) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envCandidate);
    } catch {
      // ignore malformed optional .env
    }
  }
}

const { analyzeRepository } = require("./analyzer");
const { analyzeDependencies } = require("./dependencies");
const { analyzeGitHistory, analyzePostForkLocal } = require("./gitHistory");
const { analyzeArchitecture } = require("./architecture");
const { analyzeOriginality } = require("./originality");
const { checkArchive } = require("./softwareHeritage");
const { colorFor } = require("./languages");
const { repairGarbledUtf16String, cleanProseText } = require("./paths");
const { buildVivaSheet, generateFocusedViva, refreshProjectViva, streamFocusedVivaAi } = require("./viva");
const { computeScores } = require("./scoring");
const { parseGithubUrl, fetchRepoMetadata, fetchRepoActivity, fetchRepoLanguages, fetchForkContribution, forkProvenance, ghGet, configuredTokens } = require("./github");
const { extractCodeChunks, buildSearchText } = require("./chunker");
const { detectArchitectureStyle } = require("./architectureStyle");
const { extractCodeFacts } = require("./codeFacts");
const { indexChunkEmbeddings, warmRagModels, embedTexts } = require("./rag");
const { buildOnboardingReport } = require("./onboarding");
const { checkOllamaStatus, warmOllamaModel } = require("./llm");
const { answerRepoQuestion, streamAiExplanation } = require("./chat");
const { BUILT_IN, DEFAULT_WEIGHTS, validateRubric, normalizeWeights } = require("./rubric");
const { parseRoster, normalizeRows } = require("./roster");
const { AI_STUDIO_KEY_URL, resolveGeminiKey, checkGeminiKey, modelCascade } = require("./gemini");
const { CATEGORIES: QUESTION_CATEGORIES, normalizeOptions, optionsKey, buildQuestionPrompt, generateQuestions, importQuestions } = require("./geminiQuestions");
const store = require("./db");

const app = express();
const PORT = process.env.PORT || 4000;
const ANALYSIS_VERSION = 8;
const FULL_HISTORY_MAX_KB = 300000;
const CLONE_TIMEOUT_MS = 120000;
const TEMP_ROOT = path.join(os.tmpdir(), "gh-code-analyzer");

function cleanupStaleTempDirs() {
  try {
    if (!fs.existsSync(TEMP_ROOT)) return;
    const cutoff = Date.now() - 3600000;
    for (const name of fs.readdirSync(TEMP_ROOT)) {
      const p = path.join(TEMP_ROOT, name);
      try {
        if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // ignore active or unreadable entries
      }
    }
  } catch {
    // non-fatal cleanup
  }
}
cleanupStaleTempDirs();

// How many repositories are analyzed at the same time (clone + analysis). Each run
// is mostly waiting on git and the GitHub API, so two at once roughly halves a
// class run without overloading a laptop CPU.
const ANALYSIS_CONCURRENCY = Math.max(1, Math.min(4, parseInt(process.env.ANALYSIS_CONCURRENCY, 10) || 2));
let activeAnalyses = 0;
const analysisWaiters = [];
async function serializeAnalysis(task) {
  if (activeAnalyses >= ANALYSIS_CONCURRENCY) await new Promise((resolve) => analysisWaiters.push(resolve));
  activeAnalyses++;
  try {
    return await task();
  } finally {
    activeAnalyses--;
    const next = analysisWaiters.shift();
    if (next) next();
  }
}

async function cloneRepository(cloneUrl, tempDir, shallow) {
  const baseArgs = shallow ? ["--depth", "100", "--single-branch", "--no-tags"] : ["--single-branch", "--no-tags"];
  const gitClient = () =>
    simpleGit({ timeout: { block: CLONE_TIMEOUT_MS } })
      .env("GIT_TERMINAL_PROMPT", "0")
      .env("GIT_LFS_SKIP_SMUDGE", "1");
  try {
    await gitClient().clone(cloneUrl, tempDir, [...baseArgs, "--filter=blob:limit=2m"]);
  } catch (err) {
    // Retry without partial-clone filter if git or remote rejects --filter,
    // cleaning partial checkout first.
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.mkdirSync(tempDir, { recursive: true });
    if (/filter/i.test(err.message || "")) {
      await gitClient().clone(cloneUrl, tempDir, baseArgs);
    } else {
      throw err;
    }
  }
}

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

// Lightweight reference-repo profiler for fork parents and GitHub near-match hits
// so 17-Factor JPlag comparison runs automatically even if the source repo was
// never manually analyzed before.
async function indexExternalReferenceRepo(repoUrl, httpCache) {
  const parsed = parseGithubUrl(repoUrl);
  if (!parsed) return false;
  const { owner, repo } = parsed;
  const cloneUrl = `https://github.com/${owner}/${repo}.git`;
  const tempDir = path.join(TEMP_ROOT, `ref-${crypto.randomUUID()}`);
  try {
    const metadata = await fetchRepoMetadata(owner, repo, httpCache);
    if ((metadata.size || 0) > 150000) return false;
    fs.mkdirSync(tempDir, { recursive: true });
    await cloneRepository(cloneUrl, tempDir, true);
    const git = simpleGit(tempDir);
    const { internals, ...analysis } = analyzeRepository(tempDir);
    const authorship = await analyzeGitHistory(git, { shallow: true });
    const originality = analyzeOriginality({
      rootDir: tempDir,
      allRel: internals.allRel,
      fileRecords: internals.fileRecords,
      fingerprintsByFile: internals.fingerprintsByFile,
      singleTouchFiles: authorship.available ? authorship.singleTouchFiles : [],
      repoUrl: metadata.html_url || cloneUrl,
      store: null,
      importsByFile: internals.importsByFile,
      dependencies: { packagesList: [] },
      fnStats: internals.functionStats,
      naming: analysis.naming,
      authorship,
      referenceFiles: internals.referenceFiles,
    });
    const canonicalUrl = metadata.html_url || `https://github.com/${owner}/${repo}`;
    if (originality.fingerprint.exact.length + originality.fingerprint.structural.length) {
      store.saveFingerprint(canonicalUrl, originality.fingerprint);
    }
    if (originality.profile) {
      store.saveProfile(canonicalUrl, owner, repo, originality.profile);
    }
    return true;
  } catch {
    return false;
  } finally {
    fs.rm(tempDir, { recursive: true, force: true }, () => {});
  }
}

// Runs the whole pipeline for one repository and returns the saved result.
function runAnalysis(repoUrl, opts = {}) {
  return serializeAnalysis(() => executeAnalysis(repoUrl, opts));
}

async function executeAnalysis(repoUrl, { weights, skipArchive = false, skipEmbeddings = false } = {}) {
  const parsed = parseGithubUrl(repoUrl);
  if (!parsed) {
    const err = new Error("Please provide a valid GitHub repository URL, e.g. https://github.com/owner/repo");
    err.status = 400;
    throw err;
  }

  const { owner, repo } = parsed;
  const cloneUrl = `https://github.com/${owner}/${repo}.git`;
  const tempDir = path.join(TEMP_ROOT, crypto.randomUUID());
  const httpCache = { get: store.getHttpCache, set: store.setHttpCache };

  try {
    let metadata;
    let rateLimited = false;
    try {
      metadata = await fetchRepoMetadata(owner, repo, httpCache);
    } catch (metaErr) {
      if (metaErr.rateLimited) {
        rateLimited = true;
        metadata = {
          full_name: `${owner}/${repo}`,
          description: "",
          html_url: `https://github.com/${owner}/${repo}`,
          default_branch: "main",
          size: 0,
          _rateLimited: true,
        };
      } else {
        const err = new Error(metaErr.message);
        err.status = metaErr.networkError ? 503 : 404;
        throw err;
      }
    }

    fs.mkdirSync(tempDir, { recursive: true });
    const activityPromise = rateLimited ? Promise.resolve({ pullRequests: null }) : fetchRepoActivity(owner, repo);
    const languagesPromise = rateLimited ? Promise.resolve(null) : fetchRepoLanguages(owner, repo, httpCache);

    const shallow = (metadata.size || 0) > FULL_HISTORY_MAX_KB;
    await cloneRepository(cloneUrl, tempDir, shallow);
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
      rootDir: tempDir,
      allRel: internals.allRel,
      fileRecords: internals.fileRecords,
      fingerprintsByFile: internals.fingerprintsByFile,
      singleTouchFiles: authorship.available ? authorship.singleTouchFiles : [],
      repoUrl: metadata.html_url || cloneUrl,
      store: { findSimilar: store.findSimilar },
      importsByFile: internals.importsByFile,
      dependencies,
      fnStats: internals.functionStats,
      naming: analysis.naming,
      authorship,
      referenceFiles: internals.referenceFiles,
    });

    // Only student-written files are worth checking against the archive;
    // scaffolding matches by definition.
    const archiveTargets = internals.archiveCandidates.filter(
      (c) => !c.isTest && !originality.boilerplateSetPaths.includes(c.path)
    );
    const archive = skipArchive
      ? { available: false, checked: 0, matched: 0, matches: [], reason: "Archive lookup skipped for this run.", nearMatch: { attempted: false } }
      : await checkArchive(archiveTargets, { git, ownRepo: `${owner}/${repo}` });

    const llmStatus = await checkOllamaStatus();
    const rawChunks = extractCodeChunks(tempDir, {
      allRel: internals.allRel,
      fileRecords: internals.fileRecords,
      fnStats: internals.functionStats,
      readmeFile: architecture.readme && architecture.readme.file,
    });
    // Exact endpoint/class counts from the full files (chunks are clipped), used as the answer key for code-fact questions.
    let codeFacts = null;
    try {
      codeFacts = extractCodeFacts(tempDir, internals.fileRecords);
    } catch (err) {
      console.error("code facts scan failed:", err.message);
    }
    const githubLanguages = await languagesPromise;
    analysis.languages.github = githubLanguages && githubLanguages.map((l) => ({ ...l, color: colorFor(l.language) }));

    const onboarding = await buildOnboardingReport(tempDir, {
      metadata,
      allRel: internals.allRel,
      summary: analysis.summary,
      languages: analysis.languages.computed,
      architecture,
      originality,
      chunks: rawChunks,
      llmStatus,
    });
    // Monolith / frontend + backend / microservices / serverless, with the evidence (for viva questions).
    try {
      architecture.style = detectArchitectureStyle({
        files: internals.allRel,
        chunks: rawChunks,
        entryPoints: onboarding.entryPoints || [],
        readFile: (rel) => fs.readFileSync(path.join(tempDir, rel), "utf8").slice(0, 20000),
      });
    } catch (err) {
      console.error("architecture style detection failed:", err.message);
    }

    analysis.testing.frameworks = dependencies.testFrameworks;
    const provenance = forkProvenance(metadata);
    if (provenance.isFork) {
      let postFork = rateLimited ? null : await fetchForkContribution(metadata, httpCache);
      if (!postFork) {
        postFork = await analyzePostForkLocal(git, {
          createdAt: provenance.createdAt,
          sourceOwner: provenance.sourceOwner,
        });
      }
      if (postFork) {
        const denom = Math.max(1, analysis.summary.sourceCodeLines || analysis.summary.totalCodeLines || 0);
        postFork.codeSharePercent = denom ? Math.min(100, Math.round((postFork.codeAdditions / denom) * 1000) / 10) : 0;
        provenance.postFork = postFork;
      }
    }

    // If this repo is a fork or GitHub near-match pointed to external source
    // repo(s) not yet indexed locally, index them so 17-Factor JPlag runs
    // directly against the actual source project.
    if (!skipArchive && !rateLimited) {
      const ownCanonical = (metadata.html_url || `https://github.com/${owner}/${repo}`).toLowerCase();
      const refCandidates = [
        provenance.sourceUrl,
        provenance.parentUrl,
        ...(archive.nearMatch && archive.nearMatch.candidates ? archive.nearMatch.candidates.slice(0, 2).map((c) => c.url) : []),
      ].filter((u, idx, arr) => u && u.toLowerCase() !== ownCanonical && arr.indexOf(u) === idx);

      let indexedAny = false;
      for (const refUrl of refCandidates.slice(0, 2)) {
        if (!store.hasProfile(refUrl)) {
          if (await indexExternalReferenceRepo(refUrl, httpCache)) indexedAny = true;
        }
      }
      if (indexedAny && originality.profile) {
        originality.similarSubmissions = store.findSimilar(
          originality.fingerprint,
          metadata.html_url || cloneUrl,
          originality.profile
        );
      }
    }

    const viva = await buildVivaSheet(git, internals.functionStats, {
      hasHistory: authorship.available,
      rootDir: tempDir,
      repoName: metadata.full_name || `${owner}/${repo}`,
      description: metadata.description || "",
      languages: analysis.languages.computed,
      dependencies,
      testing: analysis.testing,
      authorship,
      provenance,
      originality,
      onboarding,
      architecture,
      robustness: analysis.robustness,
      vulnerabilities,
      chunks: rawChunks,
      referenceFiles: internals.referenceFiles,
      llmStatus,
    });
    // Class runs skip the slow search indexing; it is done the first time someone opens Code Chat.
    const embeddedChunks = skipEmbeddings ? rawChunks : await indexChunkEmbeddings(rawChunks);
    const health = buildHealth(metadata, activity, flags, analysis.testing, authorship);
    const scoring = computeScores(
      { ...analysis, flags, dependencies, vulnerabilities, health, architecture, originality, authorship, provenance, archive },
      weights
    );

    const { fingerprint, profile, boilerplateSetPaths, ...originalityPublic } = originality;
    if (authorship.available) {
      delete authorship.singleTouchFiles;
      delete authorship.commitHashes;
      delete authorship.commitSubjects;
    }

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
      onboarding,
      codeFacts,
      chunksIndexed: embeddedChunks.length,
    };

    const id = store.saveAnalysis({
      repoUrl: result.repo.url,
      repoName: repo,
      owner,
      defaultBranch: result.repo.defaultBranch,
      stars: result.repo.stars,
      result,
    });

    try {
      store.saveCodeChunks(id, embeddedChunks);
    } catch (err) {
      console.error("code chunk save failed", err.message);
    }

    if (fingerprint.exact.length + fingerprint.structural.length) {
      try {
        store.saveFingerprint(result.repo.url, fingerprint);
      } catch (err) {
        console.error("fingerprint save failed", err.message);
      }
    }

    if (profile) {
      try {
        store.saveProfile(result.repo.url, owner, repo, profile);
      } catch (err) {
        console.error("profile save failed", err.message);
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
// Parallel workers per class run; each takes the next ticked repository.
const BATCH_CONCURRENCY = ANALYSIS_CONCURRENCY;

function batchSummary(result) {
  return {
    codeLines: result.summary.totalCodeLines,
    effectiveLines: result.originality.effectiveCodeLines,
    contributors: result.authorship.available ? result.authorship.contributorCount : null,
    commits: result.authorship.available ? result.authorship.commitsAnalyzed : null,
    deletionPercent: result.authorship.available && result.authorship.churn ? result.authorship.churn.deletionPercent : null,
    atomicPercent: result.authorship.available && result.authorship.granularity ? result.authorship.granularity.atomicPercent : null,
    testRatio: result.testing.testToSourceRatioPercent,
    testCases: result.testing.evidence ? result.testing.evidence.cases : 0,
    isFork: result.provenance.isFork,
    postForkPercent: result.provenance.postFork && result.provenance.postFork.available ? result.provenance.postFork.codeSharePercent : null,
    archiveMatches: result.archive.available ? result.archive.matched : null,
    topOverlap: result.originality.similarSubmissions.length ? result.originality.similarSubmissions[0] : null,
    categories: result.categories.map((c) => ({ key: c.key, score: c.score })),
  };
}

async function processBatch(batchId, weights) {
  if (running.has(batchId)) return;
  running.add(batchId);
  const worker = async () => {
    for (;;) {
      const item = store.claimNextItem(batchId);
      if (!item) return;
      const started = Date.now();
      try {
        const result = await runAnalysis(item.repo_url, { weights, skipEmbeddings: true });
        store.updateBatchItem(item.id, {
          status: "done",
          analysis_id: result.id,
          score: result.summary.overallScore,
          grade: result.summary.grade,
          summary_json: JSON.stringify({ ...batchSummary(result), seconds: Math.round((Date.now() - started) / 1000) }),
        });
      } catch (err) {
        store.updateBatchItem(item.id, { status: "failed", error: (err.message || "Analysis failed").slice(0, 300) });
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: BATCH_CONCURRENCY }, worker));
    store.setBatchStatus(batchId, "complete");
  } finally {
    running.delete(batchId);
  }
  // Items added while the last workers were finishing.
  if (store.nextPendingItem(batchId)) processBatch(batchId, weights).catch((err) => console.error("batch failed", err));
}

function rowsFromRequest(body) {
  if (Array.isArray(body.rows)) return normalizeRows(body.rows);
  return parseRoster(body.csv || "");
}

app.post("/api/batches", (req, res) => {
  const { name, rubricId, weights } = req.body || {};
  const parsed = rowsFromRequest(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  if (!parsed.rows.length) return res.status(400).json({ error: "No valid GitHub repository links were selected." });

  const resolved = resolveWeights(rubricId, weights);
  const batchId = store.createBatch({ name, rubricName: resolved.name, weights: resolved.weights, rows: parsed.rows });
  processBatch(batchId, resolved.weights).catch((err) => console.error("batch failed", err));
  res.json({ id: batchId, total: parsed.rows.length, skipped: parsed.skipped, rubric: resolved.name });
});

// Add more ticked repositories to an existing class run.
app.post("/api/batches/:id/items", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Class run not found." });
  const parsed = rowsFromRequest(req.body || {});
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const added = store.addBatchItems(batch.id, parsed.rows);
  processBatch(batch.id, batch.weights).catch((err) => console.error("batch failed", err));
  res.json({ id: batch.id, added, skipped: parsed.skipped, alreadyIn: parsed.rows.length - added });
});

app.post("/api/batches/:id/retry", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Class run not found." });
  const requeued = store.requeueFailedItems(batch.id);
  if (requeued) processBatch(batch.id, batch.weights).catch((err) => console.error("batch failed", err));
  res.json({ id: batch.id, requeued });
});

// GitHub API quota, so the class page can warn before a big run.
app.get("/api/github/status", async (req, res) => {
  const tokens = configuredTokens().length;
  try {
    const r = await ghGet("/rate_limit");
    const data = r.ok ? await r.json() : null;
    const core = data && data.resources && data.resources.core;
    res.json({
      tokens,
      limit: core ? core.limit : null,
      remaining: core ? core.remaining : null,
      resetAt: core ? new Date(core.reset * 1000).toISOString() : null,
      concurrency: ANALYSIS_CONCURRENCY,
    });
  } catch (err) {
    res.json({ tokens, limit: null, remaining: null, resetAt: null, concurrency: ANALYSIS_CONCURRENCY, error: err.message });
  }
});

app.get("/api/batches", (req, res) => res.json(store.listBatches()));

app.get("/api/batches/:id", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Batch not found." });
  const pairs = batch.status === "complete" ? store.compareBatchPairs(req.params.id) : [];
  res.json({ ...batch, pairs });
});

app.get("/api/batches/:id/plagiarism-matrix", (req, res) => {
  const batch = store.getBatch(req.params.id);
  if (!batch) return res.status(404).json({ error: "Batch not found." });
  res.json({ batchId: batch.id, pairs: store.compareBatchPairs(req.params.id) });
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

function sanitizeAnalysisPayload(result) {
  if (!result || !result.onboarding) return result;
  const nextOnboarding = { ...result.onboarding };
  let changed = false;
  if (nextOnboarding.purpose) {
    const cleaned = cleanProseText(nextOnboarding.purpose, 360);
    if (cleaned !== nextOnboarding.purpose) {
      nextOnboarding.purpose = cleaned;
      changed = true;
    }
  }
  if (Array.isArray(nextOnboarding.keyFlows)) {
    const cleanedFlows = nextOnboarding.keyFlows.map((f) => cleanProseText(f, 180)).filter(Boolean);
    if (JSON.stringify(cleanedFlows) !== JSON.stringify(nextOnboarding.keyFlows)) {
      nextOnboarding.keyFlows = cleanedFlows;
      changed = true;
    }
  }
  return changed ? { ...result, onboarding: nextOnboarding } : result;
}

app.get("/api/analyze/:id", (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const baseResult = sanitizeAnalysisPayload(row.result);
  const chunks = store.getCodeChunks(row.id);
  const upgradedViva = refreshProjectViva(baseResult, chunks, baseResult !== row.result);
  const payload = upgradedViva ? { ...baseResult, viva: upgradedViva } : baseResult;
  res.json({ id: row.id, ...payload });
});

app.get("/api/llm/status", async (req, res) => {
  res.json(await checkOllamaStatus());
});

// Reports from class runs are saved without search vectors; build them on first use.
const embeddingJobs = new Map();
function ensureChunkEmbeddings(analysisId, chunks) {
  if (!chunks.length || process.env.DISABLE_EMBEDDINGS === "1") return Promise.resolve(chunks);
  if (chunks.some((c) => c.embedding && c.embedding.byteLength >= 16)) return Promise.resolve(chunks);
  if (!embeddingJobs.has(analysisId)) {
    const job = (async () => {
      const embedded = await embedTexts(chunks.map((c) => buildSearchText(c)));
      if (!embedded || !embedded.vectors || embedded.vectors.length !== chunks.length) return chunks;
      const rows = chunks.map((c, i) => ({ id: c.id, embedding: Buffer.from(new Float32Array(embedded.vectors[i]).buffer) }));
      store.setChunkEmbeddings(rows);
      return chunks.map((c, i) => ({ ...c, embedding: rows[i].embedding }));
    })()
      .catch((err) => {
        console.error("lazy embedding failed", err.message);
        return chunks;
      })
      .finally(() => embeddingJobs.delete(analysisId));
    embeddingJobs.set(analysisId, job);
  }
  return embeddingJobs.get(analysisId);
}

app.get("/api/analyze/:id/chat", async (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const chunks = store.getCodeChunks(row.id);
  ensureChunkEmbeddings(row.id, chunks); // start indexing in the background while the page loads
  const llmStatus = await checkOllamaStatus();
  const messages = store.getChatMessages(row.id).map((m) => ({
    ...m,
    content: repairGarbledUtf16String(m.content),
  }));
  res.json({
    messages,
    chunksCount: chunks.length,
    hasEmbeddings: chunks.some((c) => c.embedding && c.embedding.byteLength >= 16),
    llmStatus,
  });
});

app.post("/api/analyze/:id/chat", async (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const question = (req.body && req.body.question) || "";
  const history = (req.body && req.body.history) || [];
  try {
    const chunks = await ensureChunkEmbeddings(row.id, store.getCodeChunks(row.id));
    const reply = await answerRepoQuestion({ analysisId: row.id, result: row.result, chunks, question, history });
    let messageId = null;
    if (reply.citations && reply.citations.length) {
      store.saveChatMessage(row.id, "user", String(question).trim());
      messageId = store.saveChatMessage(row.id, "assistant", reply.answer, reply.citations);
    }
    res.json({ ...reply, messageId });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error("chat failed", err);
    res.status(500).json({ error: err.message || "Chat failed." });
  }
});

app.delete("/api/analyze/:id/chat", (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  res.json({ cleared: store.clearChatMessages(row.id) });
});

function initNdjsonStream(res) {
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });

  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  return {
    ac,
    writeEvent: (obj) => {
      if (!res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
    },
  };
}

app.post("/api/analyze/:id/chat/explain", async (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const { question, citations, messageId, history, model, notes } = req.body || {};
  const { ac, writeEvent } = initNdjsonStream(res);

  try {
    const reply = await streamAiExplanation({
      result: row.result,
      chunks: store.getCodeChunks(row.id),
      question,
      citations,
      history,
      model: typeof model === "string" ? model : null,
      notes: typeof notes === "string" ? notes : "",
      signal: ac.signal,
      onMeta: (meta) => writeEvent({ type: "meta", ...meta }),
      onToken: (text) => writeEvent({ type: "token", text }),
    });
    if (messageId && reply.content) {
      store.updateChatMessageAi(messageId, reply.content, reply.model);
    }
    writeEvent({ type: "done", content: reply.content, model: reply.model, unknownNames: reply.unknownNames || [] });
    res.end();
  } catch (err) {
    if (err.name === "AbortError") {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error("chat explain failed", err);
    writeEvent({ type: "error", error: err.message || "AI explanation failed." });
    if (!res.writableEnded) res.end();
  }
});

app.post("/api/analyze/:id/viva/ai/stream", async (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const { refresh = false } = req.body || {};
  const cacheKey = "v10:ai";
  const { ac, writeEvent } = initNdjsonStream(res);

  try {
    if (!refresh) {
      const cached = store.getVivaFocusCache(row.id, cacheKey);
      if (cached && Array.isArray(cached.questions) && cached.questions.length) {
        writeEvent({ type: "meta", focus: "ai", sourceLabel: cached.sourceLabel, cached: true });
        cached.questions.forEach((question, index) => writeEvent({ type: "question", index, question }));
        writeEvent({ type: "done", ...cached, cached: true });
        res.end();
        return;
      }
    }

    const chunks = store.getCodeChunks(row.id);
    const out = await streamFocusedVivaAi({
      result: row.result,
      chunks,
      signal: ac.signal,
      onMeta: (meta) => writeEvent({ type: "meta", ...meta }),
      onQuestion: (question, index) => writeEvent({ type: "question", index, question }),
    });
    if (!ac.signal.aborted && out && Array.isArray(out.questions) && out.questions.length) {
      store.setVivaFocusCache(row.id, cacheKey, out);
    }
    writeEvent({ type: "done", ...out, cached: false });
    res.end();
  } catch (err) {
    if (err.name === "AbortError") {
      if (!res.writableEnded) res.end();
      return;
    }
    console.error("viva ai stream failed", err);
    writeEvent({ type: "error", error: err.message || "Failed to stream viva questions." });
    if (!res.writableEnded) res.end();
  }
});

app.post("/api/analyze/:id/viva/focus", async (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  const { focus = "default", refresh = false } = req.body || {};
  const cleanFocus = String(focus).toLowerCase();
  const cacheKey = `v10:${cleanFocus}`;
  try {
    if (cleanFocus !== "default" && !refresh) {
      const cached = store.getVivaFocusCache(row.id, cacheKey);
      if (cached) return res.json({ ...cached, cached: true });
    }
    const chunks = store.getCodeChunks(row.id);
    const out = await generateFocusedViva({ result: row.result, chunks, focus: cleanFocus });
    if (cleanFocus !== "default") {
      store.setVivaFocusCache(row.id, cacheKey, out);
    }
    res.json({ ...out, cached: false });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error("viva focus failed", err);
    res.status(500).json({ error: err.message || "Failed to generate focused viva questions." });
  }
});

// ---------------------------------------------------------------------------
// Gemini (bring-your-own-key) code-grounded question generator
// ---------------------------------------------------------------------------
const GEMINI_LATEST_KEY = "gemini:latest";

app.get("/api/gemini/status", (req, res) => {
  res.json({
    serverKey: Boolean(process.env.GEMINI_API_KEY),
    keyUrl: AI_STUDIO_KEY_URL,
    models: modelCascade(),
    categories: Object.entries(QUESTION_CATEGORIES).map(([id, description]) => ({ id, description })),
  });
});

app.post("/api/gemini/check", async (req, res) => {
  const resolved = resolveGeminiKey(req);
  if (!resolved) return res.status(400).json({ ok: false, reason: "That does not look like a Gemini API key (they start with \"AIza\")." });
  res.json({ ...(await checkGeminiKey(resolved.key)), keySource: resolved.source });
});

function loadAnalysisWithChunks(req, res) {
  const row = store.getAnalysisById(req.params.id);
  if (!row) {
    res.status(404).json({ error: "Analysis not found." });
    return null;
  }
  const chunks = store.getCodeChunks(row.id) || [];
  if (!chunks.length) {
    res.status(409).json({ error: "This report has no stored source code. Click Re-analyze to index the code first." });
    return null;
  }
  return { row, chunks };
}

app.get("/api/analyze/:id/questions/latest", (req, res) => {
  const row = store.getAnalysisById(req.params.id);
  if (!row) return res.status(404).json({ error: "Analysis not found." });
  res.json(store.getVivaFocusCache(row.id, GEMINI_LATEST_KEY) || null);
});

app.post("/api/analyze/:id/questions/prompt", (req, res) => {
  const loaded = loadAnalysisWithChunks(req, res);
  if (!loaded) return;
  const built = buildQuestionPrompt(loaded.row.result, loaded.chunks, (req.body || {}).options);
  res.json({ prompt: built.fullText, stats: built.stats, options: built.options });
});

app.post("/api/analyze/:id/questions/generate", async (req, res) => {
  const loaded = loadAnalysisWithChunks(req, res);
  if (!loaded) return;
  const { options: rawOptions, refresh = false } = req.body || {};
  const options = normalizeOptions(rawOptions);
  const cacheKey = optionsKey(options);
  if (!refresh) {
    const cached = store.getVivaFocusCache(loaded.row.id, cacheKey);
    if (cached && Array.isArray(cached.questions) && cached.questions.length) {
      store.setVivaFocusCache(loaded.row.id, GEMINI_LATEST_KEY, cached);
      return res.json({ ...cached, cached: true });
    }
  }
  const resolved = resolveGeminiKey(req);
  if (!resolved) {
    return res.status(401).json({ error: "Add your Gemini API key in AI settings (free from Google AI Studio), or use Copy prompt.", needsKey: true });
  }
  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });
  try {
    const out = await generateQuestions({ result: loaded.row.result, chunks: loaded.chunks, options, key: resolved.key, signal: ac.signal });
    if (!out.questions.length) return res.status(502).json({ error: "Gemini returned no usable questions. Try again or change the settings." });
    store.setVivaFocusCache(loaded.row.id, cacheKey, out);
    store.setVivaFocusCache(loaded.row.id, GEMINI_LATEST_KEY, out);
    res.json({ ...out, cached: false });
  } catch (err) {
    if (ac.signal.aborted) return;
    console.error("gemini question generation failed:", err.message);
    res.status(err.status || 500).json({ error: err.message || "Gemini request failed.", needsKey: Boolean(err.needsKey) });
  }
});

app.post("/api/analyze/:id/questions/import", (req, res) => {
  const loaded = loadAnalysisWithChunks(req, res);
  if (!loaded) return;
  const { options, text } = req.body || {};
  try {
    const out = importQuestions({ result: loaded.row.result, chunks: loaded.chunks, options, text });
    store.setVivaFocusCache(loaded.row.id, GEMINI_LATEST_KEY, out);
    res.json(out);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.get("/api/health", (req, res) => res.json({ status: "ok" }));

app.listen(PORT, () => {
  console.log(`GitHub Code Analyzer backend running on http://localhost:${PORT}`);
  // Class runs interrupted by a restart carry on where they stopped.
  for (const b of store.interruptedBatches()) {
    console.log(`resuming class run ${b.id}`);
    processBatch(b.id, b.weights).catch((err) => console.error("batch failed", err));
  }
  warmRagModels();
  warmOllamaModel();
});
