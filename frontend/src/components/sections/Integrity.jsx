import { Bar, BarChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Card, DataTable, Kpi, ProgressBar, Section, StatLine, chartAxis, chartTooltip, fmt } from "../ui";

const shortDate = (iso) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "-");

// ---------------------------------------------------------------------------
// Provenance: forks and templates
// ---------------------------------------------------------------------------
export function Provenance({ data }) {
  const p = data.provenance;
  if (!p) return null;

  return (
    <Section id="sec-provenance" title="Provenance" description="Where this repository came from. GitHub records a fork permanently, so a project that started as someone else's cannot hide it.">
      <div className="grid grid-4">
        <Kpi label="Fork of another repo" value={p.isFork ? "Yes" : "No"} tone={p.isFork ? "danger" : "success"} hint={p.isFork ? p.source || p.parent : "independent repository"} />
        <Kpi label="Created from template" value={p.generatedFromTemplate ? "Yes" : "No"} tone={p.generatedFromTemplate ? "warning" : "success"} hint={p.generatedFromTemplate || undefined} />
        <Kpi label="Repository created" value={shortDate(p.createdAt)} />
        <Kpi label="Forks of this repo" value={fmt(p.forksOfThis)} />
      </div>

      {p.isFork ? (
        <Card title="Fork chain">
          <div className="notice notice-danger" style={{ marginBottom: 12 }}>
            This submission is a fork. The student began from an existing project rather than building it themselves.
          </div>
          <StatLine label="Forked directly from" value={p.parentUrl ? <a href={p.parentUrl} target="_blank" rel="noreferrer">{p.parent}</a> : p.parent || "unknown"} />
          <StatLine label="Original source project" value={p.sourceUrl ? <a href={p.sourceUrl} target="_blank" rel="noreferrer">{p.source}</a> : p.source || "unknown"} />
          <StatLine label="Original author" value={p.sourceOwner || "unknown"} />
          <StatLine label="Original created" value={shortDate(p.sourceCreatedAt)} />
          <p className="footnote">Compare the fork date with the assignment start date, and check the Authorship section to see how much was added after forking.</p>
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
                <CartesianGrid strokeDasharray="3 3" stroke="#e8ecf3" vertical={false} />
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
                <CartesianGrid strokeDasharray="3 3" stroke="#e8ecf3" vertical={false} />
                <XAxis dataKey="bucket" {...chartAxis} tickLine={false} />
                <YAxis {...chartAxis} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...chartTooltip} cursor={{ fill: "#f1f4fa" }} />
                <Bar dataKey="count" name="Commits" fill="#2457d6" radius={[4, 4, 0, 0]} isAnimationActive={false} />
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
// Viva sheet: design questions per function, and a multiple-choice set
// ---------------------------------------------------------------------------
const KIND_LABEL = { design: "Design", intent: "Intent", robustness: "Failure", tradeoff: "Trade-off" };

export function Viva({ data }) {
  const v = data.viva;
  if (!v) return null;

  return (
    <Section
      id="sec-viva"
      title="Oral defence sheet"
      description="Questions about how the program is put together, drawn from the code's own structure: what calls what, what each function claims to do, how it fails, and where it would be split. Each function shows its git blame author."
    >
      {!v.available ? (
        <Card>
          <div className="table-empty">{v.reason}</div>
        </Card>
      ) : (
        <>
          <div className="grid grid-4">
            <Kpi label="Functions selected" value={fmt(v.items.length)} hint="chosen by size, branching and how connected they are" />
            <Kpi label="Open questions" value={fmt(v.totalQuestions)} />
            <Kpi label="Multiple-choice" value={fmt(v.totalMcqs || 0)} hint="with an answer key" />
            <Kpi label="Primary defendant" value={v.defendants.length ? v.defendants[0].name : "n/a"} hint={v.defendants.length ? `wrote ${v.defendants[0].functions} of these functions` : undefined} />
          </div>

          {v.defendants.length > 0 && (
            <Card title="Who should answer for which code" subtitle="From git blame across the selected functions." collapsible defaultOpen={false}>
              <DataTable
                columns={[
                  { key: "name", label: "Student" },
                  { key: "functions", label: "Functions authored", num: true },
                ]}
                rows={v.defendants}
              />
            </Card>
          )}

          <Card
            title="Multiple-choice questions"
            subtitle="Generated from the call structure and error handling. The key is worked out from the code, so it can be marked without reading the program."
            collapsible
            defaultOpen={false}
            badge={<Badge tone="info">{v.totalMcqs || 0}</Badge>}
            info={{
              what: "Each question has one correct option that the analyzer verified against the code, for example which function calls another, or whether a function handles a failing call. The other options are real function names from the same project.",
              good: "Give the student the question without the answer line. A student who wrote the code can answer quickly; one who did not tends to guess.",
            }}
          >
            {(v.mcqs || []).length === 0 ? (
              <div className="table-empty">Not enough connected functions to build multiple-choice questions.</div>
            ) : (
              v.mcqs.map((m, i) => (
                <div key={i} className="mcq">
                  <div className="mcq-stem">
                    <span className="kind-tag">{m.topic}</span>
                    {i + 1}. {m.question}
                  </div>
                  {m.options.map((o) => (
                    <div key={o.letter} className="mcq-option">
                      <span className="letter">{o.letter}</span>
                      <span>{o.text}</span>
                    </div>
                  ))}
                  <div className="mcq-answer">
                    <strong>Answer: {m.answer}</strong> — {m.explanation} <span className="mono">{m.about}</span>
                  </div>
                </div>
              ))
            )}
          </Card>

          {v.items.map((item) => (
            <Card
              key={`${item.file}:${item.line}`}
              title={item.function}
              subtitle={`${item.file}:${item.line} — ${item.length} lines, complexity ${item.complexity}${item.calledBy.length ? `, called by ${item.calledBy.length}` : ""}${item.callsInternal.length ? `, calls ${item.callsInternal.length}` : ""}`}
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
              <ol className="viva-list">
                {item.questions.map((q, i) => (
                  <li key={i}>
                    <div className="viva-question">
                      <span className="kind-tag">{KIND_LABEL[q.kind] || q.kind}</span>
                      {q.question}
                    </div>
                    <div className="viva-expected"><strong>Looking for:</strong> {q.expected}</div>
                  </li>
                ))}
              </ol>
            </Card>
          ))}
        </>
      )}
    </Section>
  );
}
