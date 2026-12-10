import { useEffect, useRef, useState } from "react";
import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Card, DataTable, Kpi, ProgressBar, Section, StatLine, chartAxis, chartTooltip, fmt } from "../ui";
import { fetchFocusedViva, tailorVivaStream } from "../../api";

const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "-");

function InlineCodeText({ text }) {
  const parts = String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((p, i) => {
    if (p.startsWith("**") && p.endsWith("**")) {
      return <strong key={i}>{p.slice(2, -2)}</strong>;
    }
    if (p.startsWith("`") && p.endsWith("`")) {
      return <code key={i} className="inline-code">{p.slice(1, -1)}</code>;
    }
    return <span key={i}>{p}</span>;
  });
}

// ---------------------------------------------------------------------------
// Provenance: forks, templates and post-fork contribution
// ---------------------------------------------------------------------------
export function Provenance({ data }) {
  const p = data.provenance;
  if (!p) return null;
  const pf = p.postFork;
  const pfTone = !pf || !pf.available ? undefined : pf.codeSharePercent >= 25 ? "success" : pf.codeSharePercent >= 5 ? "warning" : "danger";

  return (
    <Section id="sec-provenance" title="Provenance" description="Where this repository came from, and how much real work was added after forking.">
      <div className="grid grid-4">
        <Kpi label="Fork of another repo" value={p.isFork ? "Yes" : "No"} tone={p.isFork ? "danger" : "success"} hint={p.isFork ? p.source || p.parent : "independent repository"} />
        <Kpi label="Created from template" value={p.generatedFromTemplate ? "Yes" : "No"} tone={p.generatedFromTemplate ? "warning" : "success"} hint={p.generatedFromTemplate || undefined} />
        <Kpi label="Repository created" value={shortDate(p.createdAt)} />
        <Kpi label="Forks of this repo" value={fmt(p.forksOfThis)} />
      </div>

      {p.isFork ? (
        <Card title="Fork chain & post-fork contribution" badge={pf && pf.available ? <Badge tone={pfTone}>{pf.codeSharePercent}% written post-fork</Badge> : undefined}>
          <div className="notice notice-danger" style={{ marginBottom: 12 }}>
            This submission is a fork. Original parent files are excluded from post-fork contribution metrics below.
          </div>
          <StatLine label="Forked directly from" value={p.parentUrl ? <a href={p.parentUrl} target="_blank" rel="noreferrer">{p.parent}</a> : p.parent || "unknown"} />
          <StatLine label="Original source project" value={p.sourceUrl ? <a href={p.sourceUrl} target="_blank" rel="noreferrer">{p.source}</a> : p.source || "unknown"} />
          <StatLine label="Original author" value={p.sourceOwner || "unknown"} />
          <StatLine label="Original created" value={shortDate(p.sourceCreatedAt)} />

          {pf && pf.available && (
            <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
              <div className="kpi-label" style={{ marginBottom: 8 }}>Work added after forking ({pf.method === "compare-api" ? "exact diff vs parent" : "after fork date"})</div>
              <div className="grid grid-4" style={{ marginBottom: 12 }}>
                <Kpi
                  label="Post-fork commits"
                  value={fmt(pf.commitsAhead)}
                  hint={pf.commitsBehind !== null ? `${fmt(pf.commitsBehind)} behind parent` : undefined}
                  info={{ what: "Commits added on this fork after it split from the parent repository.", good: "Zero means the student cloned/forked without making any new commits." }}
                />
                <Kpi
                  label="Post-fork code added"
                  value={`+${fmt(pf.codeAdditions)}`}
                  hint={`-${fmt(pf.codeDeletions)} deleted`}
                  info={{ what: "Source code lines added after forking (excluding README, docs, and config edits).", good: "Compare with repository size to see real coding effort." }}
                />
                <Kpi
                  label="Code added post-fork"
                  value={`${pf.codeSharePercent}%`}
                  tone={pfTone}
                  hint="of current source code"
                  info={{ what: "Share of this submission's current source code written after forking.", good: "Near 0% means almost all code belongs to the upstream author." }}
                />
                <Kpi
                  label="Post-fork docs edits"
                  value={`+${fmt(pf.docsConfigAdditions)}`}
                  hint={`${fmt(pf.filesChanged)} file(s) touched`}
                  info={{ what: "Non-code lines added after forking (README, docs, config).", good: "High doc edits with zero code additions indicates cosmetic-only changes." }}
                />
              </div>
              <ProgressBar value={pf.codeSharePercent} tone={pfTone} />
              {pf.topChangedFiles && pf.topChangedFiles.length > 0 && (
                <div style={{ marginTop: 12 }}>
                  <div className="kpi-label" style={{ marginBottom: 6 }}>Source files added or edited after forking</div>
                  <DataTable
                    columns={[
                      { key: "path", label: "File", path: true },
                      { key: "status", label: "Change", render: (f) => <Badge tone={f.status === "added" ? "success" : "info"}>{f.status}</Badge> },
                      { key: "additions", label: "Added", num: true, render: (f) => `+${fmt(f.additions)}` },
                      { key: "deletions", label: "Deleted", num: true, render: (f) => `-${fmt(f.deletions)}` },
                    ]}
                    rows={pf.topChangedFiles}
                    limit={5}
                  />
                </div>
              )}
            </div>
          )}
        </Card>
      ) : (
        <Card>
          <div className="table-empty">This repository is not a fork and was not generated from a template.</div>
        </Card>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Public archive lookup: exact matches (Software Heritage) and edited copies
// ---------------------------------------------------------------------------
export function ArchiveMatch({ data }) {
  const a = data.archive;
  if (!a) return null;
  const near = a.nearMatch || { attempted: false };

  return (
    <Section
      id="sec-archive"
      title="Public archive lookup"
      description="Each source file is checked against Software Heritage, a public archive of over 250 million repositories. Files with no exact match are then searched on GitHub in case the code was edited."
    >
      {!a.available ? (
        <Card>
          <div className="notice notice-warning">{a.reason || "The archive lookup was not available for this run."}</div>
        </Card>
      ) : (
        <>
          <div className="grid grid-4">
            <Kpi label="Files checked" value={fmt(a.checked)} hint={`${fmt(a.skipped)} too small to check`} />
            <Kpi label="Found in archive" value={fmt(a.matched)} hint="exact copies" tone={a.matched ? (a.matchedLinePercent >= 30 ? "danger" : "warning") : "success"} />
            <Kpi
              label="Possible sources of edited code"
              value={near.attempted ? fmt((near.candidates || []).length) : "n/a"}
              hint={near.attempted ? `${near.filesSearched} file(s), ${near.queries} searches` : "search not run"}
              tone={near.candidates && near.candidates.length ? "warning" : near.attempted ? "success" : undefined}
              info={{
                what: "Repositories on GitHub that contain several of the same distinctive lines as this submission's files, even though no file matches exactly. This is how copied code that was lightly edited is found.",
                good: "Zero is expected for original work. A repository sharing 2 or more distinctive lines is a lead worth comparing by hand.",
              }}
            />
            <Kpi label="Share of checked code" value={`${a.matchedLinePercent || 0}%`} hint={`${fmt(a.matchedLines || 0)} of ${fmt(a.checkedLines || 0)} lines`} />
          </div>

          <div className="notice notice-info" style={{ marginBottom: 12 }}>
            <strong>
              <a href={a.serviceUrl || "https://www.softwareheritage.org/"} target="_blank" rel="noreferrer">
                Software Heritage
              </a>{" "}
              API Status:
            </strong>{" "}
            Connected (checked {fmt(a.checked)} source file(s), {a.matched ? `${fmt(a.matched)} exact match(es)` : "0 exact byte-for-byte matches"}
            {a.rateLimitRemaining !== null && a.rateLimitRemaining !== undefined ? ` · ${a.rateLimitRemaining} requests remaining this hour` : ""}).
            {!a.matched && !near.attempted && " Newly created student repos or edited files will not match exact archive hashes—configure GITHUB_TOKEN in backend/.env to also scan edited copies on GitHub."}
          </div>

          <Card
            title="Exact copies found in the archive"
            subtitle="An exact byte-for-byte match of the file content somewhere in the archive."
            collapsible
            defaultOpen={a.matched > 0}
            badge={<Badge tone={a.matched ? "warning" : "success"}>{a.matched} found</Badge>}
          >
            <DataTable
              columns={[
                { key: "path", label: "File", path: true },
                { key: "language", label: "Language" },
                { key: "codeLines", label: "Lines", num: true },
                { key: "bytes", label: "Bytes", num: true, render: (m) => fmt(m.bytes) },
                { key: "swhid", label: "Matched SWHID", render: (m) => <span className="mono" style={{ fontSize: 11 }}>{m.swhid}</span> },
                { key: "archiveUrl", label: "Evidence", render: (m) => <a href={m.archiveUrl} target="_blank" rel="noreferrer">Open in archive</a> },
              ]}
              rows={a.matches}
              empty="No file in this submission is an exact copy of anything in the public archive."
            />
            <p className="footnote">
              An exact match needs the file to be identical to the last character. Adding a space, a comment or renaming one variable changes it completely, so a clean result
              here does not rule out an edited copy; the search below covers that case.
            </p>
          </Card>

          <Card
            title="Edited copies: repositories sharing distinctive lines"
            subtitle="Long, unusual lines from files with no exact match were searched on GitHub as exact phrases."
            collapsible
            defaultOpen={Boolean(near.candidates && near.candidates.length)}
            badge={near.attempted ? <Badge tone={near.candidates && near.candidates.length ? "warning" : "success"}>{(near.candidates || []).length} found</Badge> : <Badge>not run</Badge>}
          >
            {!near.attempted ? (
              <div className="notice notice-info">{near.reason || "Near-match search was not run."}</div>
            ) : (
              <>
                {near.reason && <div className="notice notice-warning">{near.reason} Results below are partial.</div>}
                <DataTable
                  columns={[
                    { key: "repo", label: "Repository", render: (c) => <a href={c.url} target="_blank" rel="noreferrer">{c.repo}</a> },
                    { key: "matchedLines", label: "Shared lines", num: true },
                    { key: "matchedFiles", label: "In your files", path: true, render: (c) => c.matchedFiles.join(", ") },
                    { key: "example", label: "Example", render: (c) => <a href={c.example} target="_blank" rel="noreferrer">View file</a> },
                  ]}
                  rows={near.candidates}
                  empty="No other repository shares distinctive lines with this submission."
                />
              </>
            )}
            <p className="footnote">
              Common libraries, widely copied snippets and the student's own earlier public work will also appear. Open the example file and compare it with the submission
              before drawing a conclusion. GitHub limits code search to 10 requests a minute, so only the largest unmatched files are searched.
            </p>
          </Card>
        </>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Code churn
// ---------------------------------------------------------------------------
const CHURN_VERDICT = {
  healthy: { tone: "success", text: "Normal pattern: code was written, revised and deleted." },
  low: { tone: "warning", text: "Little code was ever revised or removed." },
  "very-low": { tone: "danger", text: "Almost nothing was ever deleted, which is unusual for code written incrementally." },
  "no-deletions": { tone: "danger", text: "Nothing was ever deleted. Code written through genuine problem-solving is normally rewritten along the way." },
};

export function Churn({ data }) {
  const a = data.authorship;
  if (!a || !a.available || !a.churn) return null;
  const c = a.churn;
  const verdict = CHURN_VERDICT[c.verdict] || CHURN_VERDICT.healthy;

  return (
    <Section
      id="sec-churn"
      title="Code churn"
      description="Additions against deletions. Writing real code means making mistakes, rewriting and throwing work away; a history of pure additions suggests finished code was pasted in."
    >
      <div className="grid grid-4">
        <Kpi label="Lines added" value={fmt(c.insertions)} />
        <Kpi label="Lines deleted" value={fmt(c.deletions)} tone={verdict.tone} />
        <Kpi label="Deletion rate" value={`${c.deletionPercent}%`} hint="deleted as a share of added" tone={verdict.tone} />
        <Kpi label="Commits that delete code" value={`${c.commitsWithDeletionsPercent}%`} hint={`${fmt(c.rewriteCommits)} substantial rewrites`} />
      </div>

      <Card title="Churn verdict" action={<Badge tone={verdict.tone}>{c.verdict.replace("-", " ")}</Badge>}>
        <p style={{ margin: "0 0 12px", color: "var(--muted)" }}>{verdict.text}</p>
        <ProgressBar value={Math.min(100, c.deletionPercent * 3)} tone={verdict.tone} />
        <p className="footnote">A deletion rate above roughly 25% of added lines is typical of incremental development.</p>
      </Card>

      {c.points.length > 0 && (
        <Card title="Additions and deletions per commit" subtitle="Green above the line is code added, red below is code removed.">
          <div style={{ height: 240 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={c.points} stackOffset="sign" margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="date" {...chartAxis} tickLine={false} minTickGap={40} />
                <YAxis {...chartAxis} tickLine={false} axisLine={false} />
                <Tooltip {...chartTooltip} formatter={(v, n) => [Math.abs(v), n === "removed" ? "Deleted" : "Added"]} />
                <ReferenceLine y={0} stroke="#cfd7e3" />
                <Bar dataKey="added" stackId="churn" fill="#1c9d5e" isAnimationActive={false} />
                <Bar dataKey="removed" stackId="churn" fill="#d4504f" isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}

      <Card title="Churn by author">
        <DataTable
          columns={[
            { key: "name", label: "Author" },
            { key: "insertions", label: "Added", num: true, render: (r) => fmt(r.insertions) },
            { key: "deletions", label: "Deleted", num: true, render: (r) => fmt(r.deletions) },
            { key: "deletionRatio", label: "Deletion rate", num: true, render: (r) => `${Math.round(r.deletionRatio * 1000) / 10}%` },
          ]}
          rows={c.byAuthor}
        />
      </Card>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Commit granularity
// ---------------------------------------------------------------------------
export function Granularity({ data }) {
  const a = data.authorship;
  if (!a || !a.available || !a.granularity || !a.granularity.analyzed) return null;
  const g = a.granularity;

  return (
    <Section
      id="sec-granularity"
      title="Commit granularity"
      description="Good practice breaks work into small, logical commits. A whole project arriving in one commit called 'final project' is the opposite."
    >
      <div className="grid grid-4">
        <Kpi label="Small focused commits" value={`${g.atomicPercent}%`} hint={`${fmt(g.atomicCommits)} of ${fmt(g.analyzed)}`} tone={g.atomicPercent >= 60 ? "success" : g.atomicPercent >= 30 ? "warning" : "danger"} />
        <Kpi label="Median commit size" value={`${fmt(g.medianCommitSize)} lines`} hint={`mean ${fmt(g.meanCommitSize)}`} />
        <Kpi label="Files per commit" value={g.avgFilesPerCommit} hint="average" />
        <Kpi label="Oversized commits" value={fmt(g.hugeCommits)} hint="over 600 lines or 30 files" tone={g.hugeCommits > 3 ? "warning" : undefined} />
      </div>

      {g.singleDump && (
        <div className="notice notice-danger">
          One commit carries {g.largestCommit.share}% of all changes in this repository. That is the signature of a project dumped in at once rather than developed step by step.
        </div>
      )}

      <div className="grid grid-2">
        <Card title="Commit size distribution" subtitle="Lines changed per commit">
          <div style={{ height: 220 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={g.sizeDistribution} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="bucket" {...chartAxis} tickLine={false} />
                <YAxis {...chartAxis} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...chartTooltip} cursor={{ fill: "#f1f5f9" }} />
                <Bar dataKey="count" name="Commits" fill="#2563eb" radius={[4, 4, 0, 0]} isAnimationActive={false} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>

        <Card title="Largest single commit">
          <div className="big-number">{g.largestCommit.share}%</div>
          <div className="card-sub" style={{ marginBottom: 12 }}>of all changes in the repository</div>
          <StatLine label="Message" value={<span className="mono">{g.largestCommit.subject || "(no message)"}</span>} />
          <StatLine label="Author" value={g.largestCommit.author} />
          <StatLine label="Date" value={shortDate(g.largestCommit.date)} />
          <StatLine label="Size" value={`+${fmt(g.largestCommit.added)} / -${fmt(g.largestCommit.removed)} across ${fmt(g.largestCommit.files)} files`} />
        </Card>
      </div>
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Viva sheet: project-first questions, project MCQs, and optional code drill-down
// ---------------------------------------------------------------------------
const KIND_LABEL = { design: "Design", intent: "Intent", robustness: "Failure", tradeoff: "Trade-off" };
const VIVA_FOCUS_MODES = [
  { id: "default", label: "Project Questions (10)" },
  { id: "ai", label: "Tailor 10 with AI (Ollama)" },
];

export function Viva({ data }) {
  const v = data.viva;
  const [revealed, setRevealed] = useState({});
  const [focus, setFocus] = useState("default");
  const [focusCache, setFocusCache] = useState({});
  const [focusBusy, setFocusBusy] = useState("");
  const [focusError, setFocusError] = useState("");
  const abortRef = useRef(null);

  useEffect(() => () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, [data?.id]);

  if (!v) return null;

  const baseQuestions = (v.projectQuestions && v.projectQuestions.length ? v.projectQuestions : v.scenarios) || [];
  const repoCache = focusCache.repoId === data?.id ? focusCache : {};
  const activeSlice = focus !== "default" ? repoCache[focus] : null;
  const streamQuestions = activeSlice && Array.isArray(activeSlice.questions) ? activeSlice.questions : [];
  const effectiveFocus = activeSlice || focusBusy ? focus : "default";
  const isWaitingFirst = Boolean(focusBusy) && streamQuestions.length === 0;
  const projectQuestions = streamQuestions.length > 0 ? streamQuestions : baseQuestions;
  const activeSourceLabel = (activeSlice && activeSlice.sourceLabel) || v.aiModel || "Repo-specific (10)";

  function stopFocusStream() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setFocusBusy("");
  }

  async function selectFocus(nextFocus, { refresh = false } = {}) {
    setFocusError("");
    if (nextFocus === "default") {
      stopFocusStream();
      setFocus("default");
      return;
    }
    if (!refresh && repoCache[nextFocus] && repoCache[nextFocus].questions && repoCache[nextFocus].questions.length) {
      setFocus(nextFocus);
      return;
    }
    if (!data.id) return;

    stopFocusStream();
    const repoId = data.id;
    const ac = new AbortController();
    abortRef.current = ac;
    setFocusBusy(nextFocus);
    setFocus(nextFocus);

    if (nextFocus === "ai") {
      try {
        const donePayload = await tailorVivaStream(
          repoId,
          { refresh },
          {
            signal: ac.signal,
            onMeta: ({ sourceLabel }) => {
              setFocusCache((prev) => {
                const base = prev.repoId === repoId ? prev : { repoId };
                return {
                  ...base,
                  repoId,
                  ai: { focus: "ai", sourceLabel: sourceLabel || "Ollama streaming", questions: [] },
                };
              });
            },
            onQuestion: (q) => {
              setFocusCache((prev) => {
                const base = prev.repoId === repoId ? prev : { repoId };
                const prevAi = base.ai || { focus: "ai", sourceLabel: "Ollama streaming", questions: [] };
                return {
                  ...base,
                  repoId,
                  ai: { ...prevAi, questions: [...prevAi.questions, q] },
                };
              });
            },
          }
        );
        if (donePayload && Array.isArray(donePayload.questions)) {
          setFocusCache((prev) => {
            const base = prev.repoId === repoId ? prev : { repoId };
            return { ...base, repoId, ai: donePayload };
          });
        }
      } catch (err) {
        if (err.name !== "AbortError") {
          setFocusError(err.message);
        }
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
        setFocusBusy("");
      }
      return;
    }

    try {
      const res = await fetchFocusedViva(repoId, nextFocus, { refresh });
      setFocusCache((prev) => {
        const base = prev.repoId === repoId ? prev : { repoId };
        return { ...base, repoId, [nextFocus]: res };
      });
    } catch (err) {
      setFocusError(err.message);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setFocusBusy("");
    }
  }

  const mcqs = v.mcqs || [];
  const allShown = mcqs.length > 0 && mcqs.every((_, i) => revealed[i]);
  const toggleAll = () => {
    const next = {};
    if (!allShown) mcqs.forEach((_, i) => { next[i] = true; });
    setRevealed(next);
  };
  const topAuthor = v.defendants && v.defendants.length
    ? v.defendants[0].name
    : data.authorship && data.authorship.contributors && data.authorship.contributors.length
      ? data.authorship.contributors[0].name
      : "n/a";

  return (
    <Section
      id="sec-viva"
      title="Oral defence sheet"
      description="Project-level viva questions tailored to the repository's actual domain, workflow, weak spots, and ownership."
    >
      {!v.available ? (
        <Card>
          <div className="table-empty">{v.reason}</div>
        </Card>
      ) : (
        <>
          <div className="grid grid-4">
            <Kpi
              label="Project questions"
              value={fmt(projectQuestions.length)}
              hint={activeSlice ? `focus: ${effectiveFocus}` : "domain & risk tailored"}
            />
            <Kpi
              label="Project components"
              value={fmt(v.componentCount || (v.items && v.items.length) || 0)}
              hint="modules & layers covered"
            />
            <Kpi label="Comprehension MCQs" value={fmt(v.totalMcqs || mcqs.length || 0)} hint="answer key hidden by default" />
            <Kpi
              label="Primary contributor"
              value={topAuthor}
              hint={v.defendants && v.defendants.length ? `wrote ${v.defendants[0].functions} key functions` : undefined}
            />
          </div>

          {baseQuestions.length > 0 ? (
            <Card
              title="Project viva questions (10)"
              subtitle="10 project-specific oral defence questions grounded in this repository's actual features, architecture, data model, risks, and tests."
              collapsible
              defaultOpen
              badge={<Badge tone={effectiveFocus === "ai" || v.aiModel ? "info" : "success"}>{activeSourceLabel}</Badge>}
            >
              <div className="notice notice-info" style={{ marginBottom: 12 }}>
                <span>
                  These questions are built from templates filled with names from the analysis, so several will read alike across projects. For questions
                  written from this repository&apos;s actual code, each tied to a quoted line, use the Gemini generator.
                </span>
                <a className="btn btn-sm" href="#sec-gemini" style={{ textDecoration: "none", color: "#fff", flexShrink: 0 }}>
                  AI questions →
                </a>
              </div>
              {data.id && (
                <div className="chips" style={{ marginBottom: 12, alignItems: "center" }}>
                  {VIVA_FOCUS_MODES.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`prompt-chip ${effectiveFocus === m.id ? "prompt-chip-active" : ""}`}
                      disabled={Boolean(focusBusy) && m.id !== "default"}
                      onClick={() => selectFocus(m.id)}
                    >
                      {focusBusy === m.id ? `${m.label}...` : m.label}
                    </button>
                  ))}
                  {effectiveFocus === "ai" && activeSlice && !focusBusy && (
                    <button
                      type="button"
                      className="link-btn"
                      style={{ marginLeft: 4 }}
                      onClick={() => selectFocus("ai", { refresh: true })}
                    >
                      Regenerate AI
                    </button>
                  )}
                </div>
              )}
              {focusBusy && (
                <div className="notice notice-info" style={{ marginBottom: 10, justifyContent: "space-between", alignItems: "center" }}>
                  <span>
                    <span className="spinner" />
                    {isWaitingFirst
                      ? "Retrieving code context and warming Ollama for question 1 of 10..."
                      : `Streaming repo-specific questions (${streamQuestions.length} of 10 ready)...`}
                  </span>
                  <button type="button" className="link-btn" onClick={stopFocusStream}>
                    Stop
                  </button>
                </div>
              )}
              {focusError && <div className="notice notice-warning" style={{ marginBottom: 10 }}>{focusError}</div>}
              <ol className={`viva-list ${isWaitingFirst ? "viva-loading" : ""}`}>
                {projectQuestions.map((s, i) => (
                  <li key={`${focus}-${i}`}>
                    <div className="viva-question">
                      <span className="kind-tag">{s.topic || s.title || "Project"}</span>
                      <InlineCodeText text={s.question} />
                    </div>
                    {(s.focusArea || s.focusFile || s.author) && (
                      <div className="footnote" style={{ marginTop: 2 }}>
                        {s.focusArea || s.focusFile}
                        {s.author ? ` • ask ${s.author}` : ""}
                      </div>
                    )}
                    <div className="viva-expected"><strong>Looking for:</strong> <InlineCodeText text={s.expected} /></div>
                  </li>
                ))}
              </ol>
            </Card>
          ) : (
            <Card>
              <div className="notice notice-info">
                This saved report predates project-level viva generation. Click <strong>Re-analyze</strong> at the top to generate project-level viva questions.
              </div>
            </Card>
          )}

          <Card
            title="Project comprehension MCQs"
            subtitle="Quick checks on project folders, runtime entry points, libraries, and tests. Answers stay hidden until revealed."
            collapsible
            defaultOpen={false}
            badge={<Badge tone="info">{v.totalMcqs || mcqs.length || 0}</Badge>}
            info={{
              what: "Each question verifies real understanding of this repository's structure, stack, entry points, or test suite.",
              good: "Have the student pick an answer first, then click Reveal answer to grade.",
            }}
          >
            {mcqs.length === 0 ? (
              <div className="table-empty">Not enough project metadata to build multiple-choice questions.</div>
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={toggleAll}>
                    {allShown ? "Hide all answers" : "Reveal all answers"}
                  </button>
                </div>
                {mcqs.map((m, i) => {
                  const shown = Boolean(revealed[i]);
                  return (
                    <div key={i} className="mcq">
                      <div className="mcq-stem">
                        <span className="kind-tag">{m.topic}</span>
                        {i + 1}. <InlineCodeText text={m.question} />
                      </div>
                      {m.options.map((o) => (
                        <div key={o.letter} className={`mcq-option ${shown && o.letter === m.answer ? "mcq-correct" : ""}`}>
                          <span className="letter">{o.letter}</span>
                          <span>{o.text}</span>
                        </div>
                      ))}
                      <div className="mcq-answer">
                        {shown ? (
                          <div>
                            <strong>Answer: {m.answer}</strong> — <InlineCodeText text={m.explanation} /> <span className="mono">{m.about}</span>{" "}
                            <button type="button" className="link-btn" onClick={() => setRevealed((r) => ({ ...r, [i]: false }))}>Hide</button>
                          </div>
                        ) : (
                          <button type="button" className="link-btn" onClick={() => setRevealed((r) => ({ ...r, [i]: true }))}>
                            Reveal answer
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </Card>

          {(v.defendants.length > 0 || (v.items && v.items.length > 0)) && (
            <Card
              title="Code-level drill-down (optional authorship check)"
              subtitle="Specific complex functions with git blame authors and source snippets. Expand only if you want to verify code authorship."
              collapsible
              defaultOpen={false}
              badge={<Badge>{(v.items || []).length} functions</Badge>}
            >
              {v.defendants.length > 0 && (
                <div style={{ marginBottom: 14 }}>
                  <DataTable
                    columns={[
                      { key: "name", label: "Contributor" },
                      { key: "functions", label: "Key functions authored", num: true },
                    ]}
                    rows={v.defendants}
                  />
                </div>
              )}

              {(v.items || []).map((item) => (
                <Card
                  key={`${item.file}:${item.line}`}
                  title={item.function}
                  subtitle={`${item.file}:${item.line} — ${item.length} lines, complexity ${item.complexity}`}
                  collapsible
                  defaultOpen={false}
                  badge={item.blame ? <Badge tone="info">{item.blame.primaryAuthor} ({item.blame.authorShare}%)</Badge> : <Badge>author unknown</Badge>}
                >
                  {item.blame && (
                    <p className="footnote" style={{ marginTop: 0, marginBottom: 12 }}>
                      Written {item.blame.firstWritten}, last changed {item.blame.lastTouched}. Contributors to these lines:{" "}
                      {item.blame.authors.map((a) => `${a.name} (${a.lines})`).join(", ")}.
                    </p>
                  )}
                  {item.snippet && (
                    <details style={{ marginBottom: 12 }}>
                      <summary className="link-btn" style={{ marginBottom: 6 }}>
                        View function source ({item.file}:{item.snippet.startLine}-{item.snippet.endLine})
                      </summary>
                      <pre className="code-preview">{item.snippet.code}</pre>
                    </details>
                  )}
                  <ol className="viva-list">
                    {item.questions.map((q, i) => (
                      <li key={i}>
                        <div className="viva-question">
                          <span className="kind-tag">{KIND_LABEL[q.kind] || q.kind}</span>
                          <InlineCodeText text={q.question} />
                        </div>
                        <div className="viva-expected"><strong>Looking for:</strong> <InlineCodeText text={q.expected} /></div>
                      </li>
                    ))}
                  </ol>
                </Card>
              ))}
            </Card>
          )}
        </>
      )}
    </Section>
  );
}
