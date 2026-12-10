import { useEffect, useRef, useState } from "react";
import { Badge, Card, DataTable, Kpi, ProgressBar, fmt, scoreTone } from "./ui";
import { createBatch, fetchBatch, fetchBatches } from "../api";

const STATUS_TONE = { done: "success", failed: "danger", running: "info", pending: "neutral" };

export default function BatchView({ weights, rubricId, onOpenAnalysis }) {
  const [csv, setCsv] = useState("");
  const [name, setName] = useState("");
  const [batch, setBatch] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const pollRef = useRef(null);

  useEffect(() => {
    loadHistory();
    return () => clearInterval(pollRef.current);
  }, []);

  async function loadHistory() {
    try {
      setHistory(await fetchBatches());
    } catch {
      // non-critical
    }
  }

  function startPolling(id) {
    clearInterval(pollRef.current);
    pollRef.current = setInterval(async () => {
      try {
        const next = await fetchBatch(id);
        setBatch(next);
        if (next.status === "complete") {
          clearInterval(pollRef.current);
          loadHistory();
        }
      } catch {
        clearInterval(pollRef.current);
      }
    }, 2000);
  }

  async function handleFile(e) {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    setCsv(await file.text());
    if (!name) setName(file.name.replace(/\.[^.]+$/, ""));
  }

  async function handleStart() {
    if (!csv.trim()) {
      setError("Upload a CSV or paste the repository links first.");
      return;
    }
    setStarting(true);
    setError("");
    try {
      const started = await createBatch({ csv, name, weights, rubricId });
      const loaded = await fetchBatch(started.id);
      setBatch(loaded);
      startPolling(started.id);
      loadHistory();
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  }

  async function openBatch(id) {
    try {
      const loaded = await fetchBatch(id);
      setBatch(loaded);
      if (loaded.status !== "complete") startPolling(id);
    } catch (err) {
      setError(err.message);
    }
  }

  const done = batch ? batch.items.filter((i) => i.status === "done") : [];
  const failed = batch ? batch.items.filter((i) => i.status === "failed") : [];
  const scores = done.map((i) => i.score).filter((s) => typeof s === "number");
  const average = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const flagged = done.filter((i) => i.summary && (i.summary.isFork || (i.summary.archiveMatches || 0) > 0 || i.summary.topOverlap || i.summary.deletionPercent === 0));

  return (
    <div className="dashboard">
      <Card title="Analyze a whole class" subtitle="Upload a CSV of student repository links. Columns for name and ID are picked up automatically; any column containing a GitHub URL works.">
        <div className="batch-form">
          <input type="file" accept=".csv,.txt,text/csv" onChange={handleFile} />
          <input type="text" placeholder="Assignment name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
          <button className="btn" type="button" disabled={starting} onClick={handleStart}>
            {starting ? "Starting…" : "Analyze class"}
          </button>
        </div>
        <textarea
          className="batch-textarea"
          rows={5}
          placeholder={"student,usn,repo url\nAsha R,1KL21CS001,https://github.com/owner/project\nBhavya S,1KL21CS002,https://github.com/owner/other-project"}
          value={csv}
          onChange={(e) => setCsv(e.target.value)}
        />
        {error && <div className="notice notice-danger" style={{ marginTop: 12 }}>{error}</div>}
        <p className="footnote">
          Repositories are analyzed one after another so GitHub rate limits are respected. Each submission is also fingerprinted, so overlap between classmates is detected automatically.
        </p>
      </Card>

      {batch && (
        <>
          <Card
            title={batch.name || `Batch ${batch.id}`}
            subtitle={`${batch.rubricName || "Default rubric"} — ${batch.done} of ${batch.total} analyzed`}
            action={<Badge tone={batch.status === "complete" ? "success" : "info"}>{batch.status}</Badge>}
          >
            <ProgressBar value={batch.total ? (batch.done / batch.total) * 100 : 0} tone={batch.status === "complete" ? "success" : "warning"} />
            <div className="grid grid-4" style={{ marginTop: 14 }}>
              <Kpi label="Submissions" value={fmt(batch.total)} hint={`${fmt(failed.length)} failed`} />
              <Kpi label="Class average" value={average === null ? "—" : average} tone={average === null ? undefined : scoreTone(average)} />
              <Kpi label="Needs review" value={fmt(flagged.length)} hint="fork, archive match or overlap" tone={flagged.length ? "warning" : "success"} />
              <Kpi
                label="Export"
                value={<a href={`/api/batches/${batch.id}/export.csv`}>Download CSV</a>}
                hint="all results and flags"
              />
            </div>
          </Card>

          <Card title="Class results" subtitle="Click a row to open the full report for that student.">
            <DataTable
              columns={[
                { key: "student", label: "Student" },
                { key: "identifier", label: "ID" },
                {
                  key: "repoUrl",
                  label: "Repository",
                  path: true,
                  render: (i) => <a href={i.repoUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>{i.repoUrl.replace("https://github.com/", "")}</a>,
                },
                { key: "status", label: "Status", render: (i) => <Badge tone={STATUS_TONE[i.status]}>{i.status}</Badge> },
                { key: "score", label: "Score", num: true, render: (i) => (i.score === null || i.score === undefined ? "—" : <Badge tone={scoreTone(i.score)}>{i.score}</Badge>) },
                { key: "grade", label: "Grade", render: (i) => i.grade || "—" },
                { key: "commits", label: "Commits", num: true, render: (i) => (i.summary ? fmt(i.summary.commits) : "—") },
                { key: "churn", label: "Deletion %", num: true, render: (i) => (i.summary && i.summary.deletionPercent !== null ? `${i.summary.deletionPercent}%` : "—") },
                { key: "atomic", label: "Atomic %", num: true, render: (i) => (i.summary && i.summary.atomicPercent !== null ? `${i.summary.atomicPercent}%` : "—") },
                { key: "tests", label: "Tests", num: true, render: (i) => (i.summary ? fmt(i.summary.testCases) : "—") },
                {
                  key: "flags",
                  label: "Flags",
                  render: (i) => {
                    if (i.status === "failed") return <span className="footnote">{i.error}</span>;
                    if (!i.summary) return "—";
                    const flags = [];
                    if (i.summary.isFork) {
                      const pct = i.summary.postForkPercent;
                      flags.push(<Badge key="f" tone="danger">{pct !== null && pct !== undefined ? `fork (+${pct}%)` : "fork"}</Badge>);
                    }
                    if (i.summary.archiveMatches > 0) flags.push(<Badge key="a" tone="warning">archive x{i.summary.archiveMatches}</Badge>);
                    if (i.summary.topOverlap) flags.push(<Badge key="o" tone="warning">overlap {i.summary.topOverlap.peakPercent}%</Badge>);
                    if (i.summary.deletionPercent === 0) flags.push(<Badge key="c" tone="warning">no deletions</Badge>);
                    return flags.length ? <span className="flag-row">{flags}</span> : <Badge tone="success">clear</Badge>;
                  },
                },
                {
                  key: "open",
                  label: "",
                  render: (i) => (i.analysisId ? <button className="btn btn-secondary" onClick={() => onOpenAnalysis(i.analysisId)}>Open</button> : null),
                },
              ]}
              rows={batch.items}
              empty="No submissions in this batch."
            />
          </Card>

          {batch.pairs && batch.pairs.length > 0 && (
            <Card title="Cross-submission plagiarism matrix (17-Factor + JPlag)" subtitle="Pairs with significant structural, AST, or algorithmic overlap within this batch.">
              <DataTable
                columns={[
                  { key: "left", label: "Submission A", render: (p) => p.left.student || p.left.repoUrl.replace("https://github.com/", "") },
                  { key: "right", label: "Submission B", render: (p) => p.right.student || p.right.repoUrl.replace("https://github.com/", "") },
                  { key: "overallPlagiarismScore", label: "17-Factor", num: true, render: (p) => <Badge tone={p.overallPlagiarismScore >= 40 ? "danger" : "warning"}>{p.overallPlagiarismScore}%</Badge> },
                  { key: "jplagScore", label: "JPlag AST", num: true, render: (p) => `${p.jplagScore}%` },
                  { key: "jplagMatchedTiles", label: "Matched tiles", num: true, render: (p) => fmt(p.jplagMatchedTiles) },
                ]}
                rows={batch.pairs}
              />
            </Card>
          )}
        </>
      )}

      {history.length > 0 && (
        <Card title="Previous class runs">
          <DataTable
            columns={[
              { key: "name", label: "Assignment", render: (b) => b.name || `Batch ${b.id}` },
              { key: "rubric_name", label: "Rubric" },
              { key: "total", label: "Submissions", num: true },
              { key: "done", label: "Completed", num: true },
              { key: "status", label: "Status", render: (b) => <Badge tone={b.status === "complete" ? "success" : "info"}>{b.status}</Badge> },
              { key: "created_at", label: "Started", render: (b) => new Date(b.created_at + "Z").toLocaleString() },
              { key: "open", label: "", render: (b) => <button className="btn btn-secondary" onClick={() => openBatch(b.id)}>Open</button> },
            ]}
            rows={history}
          />
        </Card>
      )}
    </div>
  );
}
