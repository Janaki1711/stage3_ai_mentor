import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Badge, Card, DataTable, Kpi, ProgressBar, fmt, scoreTone } from "./ui";
import { addToBatch, createBatch, fetchBatch, fetchBatches, fetchGithubStatus, retryBatch } from "../api";

const STATUS_TONE = { done: "success", failed: "danger", running: "info", pending: "neutral" };
const STATUS_LABEL = { done: "Done", failed: "Failed", running: "Analyzing…", pending: "In queue" };
const LIST_KEY = "gca.classList";
const NAME_KEY = "gca.className";
const GITHUB_URL_RE = /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=[/#?\s,;"']|$)/gi;
const SECONDS_PER_REPO = 30; // rough first guess; replaced by the real average once some finish

function readJson(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage blocked: the list lasts for this visit only
  }
}

const canonical = (owner, repo) => `https://github.com/${owner}/${repo}`;
const keyOf = (url) => String(url).toLowerCase();

/** One line per student: "Name, ID, link", "link, Name" or just links. Header lines and blank lines are ignored. */
function parseLinks(text) {
  const rows = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const urls = [...line.matchAll(GITHUB_URL_RE)].map((m) => canonical(m[1], m[2]));
    if (!urls.length) continue;
    if (urls.length > 1) {
      for (const u of urls) rows.push({ student: "", identifier: "", repoUrl: u });
      continue;
    }
    const others = line
      .replace(GITHUB_URL_RE, "")
      .split(/[,;\t|]+/)
      .map((c) => c.replace(/^["'\s]+|["'\s]+$/g, "").trim())
      .filter((c) => c && !/^https?:\/?\/?$/i.test(c));
    rows.push({ student: others[0] || "", identifier: others[1] || "", repoUrl: urls[0] });
  }
  return rows;
}

function minutesText(seconds) {
  if (seconds < 90) return "about a minute";
  const m = Math.round(seconds / 60);
  return m < 90 ? `about ${m} min` : `about ${Math.round((m / 60) * 10) / 10} h`;
}

export default function BatchView({ weights, rubricId, onOpenAnalysis }) {
  const [list, setList] = useState(() => readJson(LIST_KEY, []));
  const [pasteText, setPasteText] = useState("");
  const [name, setName] = useState(() => readJson(NAME_KEY, ""));
  const [search, setSearch] = useState("");
  const [batch, setBatch] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [starting, setStarting] = useState(false);
  const [github, setGithub] = useState(null);
  const [sortBy, setSortBy] = useState("order");
  const pollRef = useRef(null);

  useEffect(() => writeJson(LIST_KEY, list), [list]);
  useEffect(() => writeJson(NAME_KEY, name), [name]);

  const loadHistory = useCallback(async () => {
    try {
      setHistory(await fetchBatches());
    } catch {
      // non-critical
    }
  }, []);

  const loadGithub = useCallback(async () => {
    try {
      setGithub(await fetchGithubStatus());
    } catch {
      setGithub(null);
    }
  }, []);

  const startPolling = useCallback(
    (id) => {
      clearInterval(pollRef.current);
      pollRef.current = setInterval(async () => {
        try {
          const next = await fetchBatch(id);
          setBatch(next);
          if (next.status === "complete") {
            clearInterval(pollRef.current);
            loadHistory();
            loadGithub();
          }
        } catch {
          clearInterval(pollRef.current);
        }
      }, 2500);
    },
    [loadHistory, loadGithub]
  );

  useEffect(() => {
    loadHistory();
    loadGithub();
    return () => clearInterval(pollRef.current);
  }, [loadHistory, loadGithub]);

  // Status of each listed repository in the open class run.
  const inRun = useMemo(() => {
    const m = new Map();
    for (const i of (batch && batch.items) || []) m.set(keyOf(i.repoUrl), i);
    return m;
  }, [batch]);

  const ticked = list.filter((r) => r.ticked);
  const shown = search.trim()
    ? list.filter((r) => `${r.student} ${r.identifier} ${r.repoUrl}`.toLowerCase().includes(search.trim().toLowerCase()))
    : list;
  const allShownTicked = shown.length > 0 && shown.every((r) => r.ticked);

  function addPasted(text) {
    const parsed = parseLinks(text);
    if (!parsed.length) {
      setError("No GitHub repository links found. Paste one link per line, e.g. https://github.com/student/project (a name and ID before it are optional).");
      return;
    }
    setError("");
    setList((prev) => {
      const byKey = new Map(prev.map((r) => [keyOf(r.repoUrl), r]));
      let added = 0;
      for (const r of parsed) {
        const k = keyOf(r.repoUrl);
        const old = byKey.get(k);
        if (old) {
          // Same repo again: keep it, but fill in a name or ID that was missing.
          byKey.set(k, { ...old, student: old.student || r.student, identifier: old.identifier || r.identifier });
        } else {
          byKey.set(k, { ...r, ticked: true });
          added++;
        }
      }
      setNotice(`${added} new repositor${added === 1 ? "y" : "ies"} added${parsed.length - added ? `, ${parsed.length - added} already in the list` : ""}.`);
      return [...byKey.values()];
    });
    setPasteText("");
  }

  async function handleFile(e) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    addPasted(await file.text());
    if (!name) setName(file.name.replace(/\.[^.]+$/, ""));
  }

  const setTick = (key, value) => setList((prev) => prev.map((r) => (keyOf(r.repoUrl) === key ? { ...r, ticked: value } : r)));
  const updateRow = (key, field, value) => setList((prev) => prev.map((r) => (keyOf(r.repoUrl) === key ? { ...r, [field]: value } : r)));
  const removeRow = (key) => setList((prev) => prev.filter((r) => keyOf(r.repoUrl) !== key));

  function tickShown(value) {
    const keys = new Set(shown.map((r) => keyOf(r.repoUrl)));
    setList((prev) => prev.map((r) => (keys.has(keyOf(r.repoUrl)) ? { ...r, ticked: value } : r)));
  }
  function tickNotAnalyzed() {
    setList((prev) => prev.map((r) => ({ ...r, ticked: !inRun.has(keyOf(r.repoUrl)) })));
  }
  function tickFailed() {
    setList((prev) => prev.map((r) => ({ ...r, ticked: (inRun.get(keyOf(r.repoUrl)) || {}).status === "failed" })));
  }
  function removeTicked() {
    setList((prev) => prev.filter((r) => !r.ticked));
  }
  function clearList() {
    if (window.confirm(`Remove all ${list.length} repositories from the list? Results already analyzed are kept.`)) setList([]);
  }

  const payloadRows = () => ticked.map((r) => ({ student: r.student, identifier: r.identifier, repoUrl: r.repoUrl }));

  async function startNewRun() {
    if (!ticked.length) {
      setError("Tick at least one repository.");
      return;
    }
    setStarting(true);
    setError("");
    setNotice("");
    try {
      const started = await createBatch({ rows: payloadRows(), name, weights, rubricId });
      setBatch(await fetchBatch(started.id));
      startPolling(started.id);
      loadHistory();
      setNotice(`Started: ${started.total} repositor${started.total === 1 ? "y" : "ies"} queued.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  }

  async function addToOpenRun() {
    if (!batch || !ticked.length) return;
    setStarting(true);
    setError("");
    try {
      const res = await addToBatch(batch.id, payloadRows());
      setBatch(await fetchBatch(batch.id));
      startPolling(batch.id);
      loadHistory();
      setNotice(`${res.added} added to “${batch.name || `Class run ${batch.id}`}”${res.alreadyIn ? `; ${res.alreadyIn} were already in it` : ""}.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setStarting(false);
    }
  }

  async function retryFailed() {
    if (!batch) return;
    try {
      const res = await retryBatch(batch.id);
      setBatch(await fetchBatch(batch.id));
      startPolling(batch.id);
      setNotice(`${res.requeued} failed repositor${res.requeued === 1 ? "y" : "ies"} queued again.`);
    } catch (err) {
      setError(err.message);
    }
  }

  async function openBatch(id) {
    try {
      const loaded = await fetchBatch(id);
      setBatch(loaded);
      setNotice("");
      if (loaded.status !== "complete") startPolling(id);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      setError(err.message);
    }
  }

  // Progress numbers for the open run.
  const items = useMemo(() => (batch ? batch.items : []), [batch]);
  const done = items.filter((i) => i.status === "done");
  const failed = items.filter((i) => i.status === "failed");
  const runningNow = items.filter((i) => i.status === "running");
  const waiting = items.filter((i) => i.status === "pending");
  const scores = done.map((i) => i.score).filter((s) => typeof s === "number");
  const average = scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  const flagged = done.filter((i) => i.summary && (i.summary.isFork || (i.summary.archiveMatches || 0) > 0 || i.summary.topOverlap || i.summary.deletionPercent === 0));
  const timed = done.map((i) => i.summary && i.summary.seconds).filter((s) => typeof s === "number" && s > 0);
  const avgSeconds = timed.length ? timed.reduce((a, b) => a + b, 0) / timed.length : SECONDS_PER_REPO;
  const concurrency = (github && github.concurrency) || 2;
  const etaSeconds = ((waiting.length + runningNow.length * 0.5) * avgSeconds) / concurrency;
  const isRunning = batch && batch.status !== "complete";

  const sortedItems = useMemo(() => {
    const copy = [...items];
    const score = (i) => (typeof i.score === "number" ? i.score : -1);
    if (sortBy === "high") copy.sort((a, b) => score(b) - score(a));
    else if (sortBy === "low") copy.sort((a, b) => (score(a) < 0 ? 999 : score(a)) - (score(b) < 0 ? 999 : score(b)));
    else if (sortBy === "name") copy.sort((a, b) => String(a.student || "").localeCompare(String(b.student || "")));
    return copy;
  }, [items, sortBy]);

  // GitHub quota warning: about 5 API requests per repository.
  const noToken = github && github.tokens === 0;
  const remaining = github && typeof github.remaining === "number" ? github.remaining : null;
  const reposLeft = remaining === null ? null : Math.floor(remaining / 5);
  const quotaShort = reposLeft !== null && ticked.length > reposLeft;

  return (
    <div className="dashboard">
      <Card
        title="1. Add the class's repositories"
        subtitle="Paste the GitHub links (one per line; a name and ID before the link are optional), or load a CSV/text file. The list is kept in this browser until you clear it."
      >
        <textarea
          className="batch-textarea"
          rows={5}
          placeholder={"https://github.com/asha-r/library-system\nBhavya S, 1KL21CS002, https://github.com/bhavya-s/library-app\n…paste all 60–70 links at once"}
          value={pasteText}
          onChange={(e) => setPasteText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addPasted(pasteText);
          }}
        />
        <div className="batch-form" style={{ marginTop: 10, marginBottom: 0 }}>
          <button className="btn" type="button" disabled={!pasteText.trim()} onClick={() => addPasted(pasteText)}>
            Add to list
          </button>
          <label className="btn btn-secondary batch-file">
            Load CSV / text file
            <input type="file" accept=".csv,.txt,text/csv,text/plain" onChange={handleFile} />
          </label>
          <span className="footnote" style={{ margin: 0 }}>
            Duplicates are merged automatically. Ctrl + Enter also adds.
          </span>
        </div>
      </Card>

      {list.length > 0 && (
        <Card
          title={`2. Tick the ones to analyze (${ticked.length} of ${list.length} ticked)`}
          subtitle="Only ticked repositories are analyzed. You can edit names and IDs here; they appear in the results and the CSV."
        >
          <div className="class-tools">
            <input type="search" className="class-search" placeholder="Search name, ID or link…" value={search} onChange={(e) => setSearch(e.target.value)} />
            <button type="button" className="link-btn" onClick={() => tickShown(!allShownTicked)}>
              {allShownTicked ? "Untick all" : "Tick all"}
              {search.trim() ? " shown" : ""}
            </button>
            {batch && (
              <button type="button" className="link-btn" onClick={tickNotAnalyzed} title="Tick only repositories that are not in the open class run">
                Tick not yet in this run
              </button>
            )}
            {failed.length > 0 && (
              <button type="button" className="link-btn" onClick={tickFailed}>
                Tick failed ones
              </button>
            )}
            <span className="class-tools-right">
              {ticked.length > 0 && (
                <button type="button" className="link-btn" onClick={removeTicked}>
                  Remove ticked from list
                </button>
              )}
              <button type="button" className="link-btn class-danger" onClick={clearList}>
                Clear list
              </button>
            </span>
          </div>

          <div className="table-wrap class-list">
            <table>
              <thead>
                <tr>
                  <th className="class-check">
                    <input type="checkbox" aria-label="Tick all shown" checked={allShownTicked} onChange={(e) => tickShown(e.target.checked)} />
                  </th>
                  <th>#</th>
                  <th>Student</th>
                  <th>ID</th>
                  <th>Repository</th>
                  <th>{batch ? "In open run" : ""}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => {
                  const k = keyOf(r.repoUrl);
                  const item = inRun.get(k);
                  return (
                    <tr key={k} className={r.ticked ? "class-row-on" : "class-row-off"} onClick={(e) => {
                      if (e.target.closest("input, a, button")) return;
                      setTick(k, !r.ticked);
                    }}>
                      <td className="class-check">
                        <input type="checkbox" aria-label={`Analyze ${r.repoUrl}`} checked={Boolean(r.ticked)} onChange={(e) => setTick(k, e.target.checked)} />
                      </td>
                      <td className="class-num">{list.indexOf(r) + 1}</td>
                      <td>
                        <input className="class-cell-input" value={r.student} placeholder={r.repoUrl.split("/")[3] || "Name"} onChange={(e) => updateRow(k, "student", e.target.value)} />
                      </td>
                      <td>
                        <input className="class-cell-input class-id" value={r.identifier} placeholder="ID" onChange={(e) => updateRow(k, "identifier", e.target.value)} />
                      </td>
                      <td className="path-cell">
                        <a href={r.repoUrl} target="_blank" rel="noreferrer">
                          {r.repoUrl.replace("https://github.com/", "")}
                        </a>
                      </td>
                      <td>
                        {item ? (
                          <Badge tone={STATUS_TONE[item.status]}>
                            {item.status === "done" && typeof item.score === "number" ? `${item.score} · ${item.grade || ""}` : STATUS_LABEL[item.status]}
                          </Badge>
                        ) : null}
                      </td>
                      <td>
                        <button type="button" className="link-btn class-remove" onClick={() => removeRow(k)} title="Remove from the list">
                          ✕
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!shown.length && <div className="table-empty">No repository matches “{search}”.</div>}

          {github && (
            <div className={`notice ${noToken || quotaShort ? "notice-warning" : "notice-info"}`} style={{ marginTop: 14, marginBottom: 0 }}>
              <span>
                {noToken ? (
                  <>
                    <strong>No GitHub token.</strong> GitHub allows 60 requests an hour without one, about 12 repositories
                    {remaining !== null ? ` (${remaining} requests left now)` : ""}. After that, the code is still analyzed but fork, language and pull-request details are missing. Add{" "}
                    <code>GITHUB_TOKEN=…</code> to <code>backend/.env</code> and restart the backend for 5,000 an hour.
                  </>
                ) : (
                  <>
                    GitHub token connected{remaining !== null ? `: ${fmt(remaining)} of ${fmt(github.limit)} requests left this hour (enough for about ${fmt(reposLeft)} repositories)` : ""}.
                    {quotaShort ? " That is fewer than you ticked; the rest will miss some GitHub details." : ""}
                  </>
                )}
              </span>
              <button type="button" className="link-btn" onClick={loadGithub}>
                Check again
              </button>
            </div>
          )}

          <div className="batch-form" style={{ marginTop: 14, marginBottom: 0 }}>
            <input type="text" placeholder="Assignment name (e.g. DBMS mini project 2026)" value={name} onChange={(e) => setName(e.target.value)} />
            <button className="btn" type="button" disabled={starting || !ticked.length} onClick={startNewRun}>
              {starting ? "Starting…" : `Analyze ${ticked.length} ticked`}
            </button>
            {batch && (
              <button className="btn btn-secondary" type="button" disabled={starting || !ticked.length} onClick={addToOpenRun} title="Add to the class run shown below, so all results and the plagiarism matrix stay together">
                Add {ticked.length} to “{batch.name || `Class run ${batch.id}`}”
              </button>
            )}
          </div>
          {ticked.length > 0 && (
            <p className="footnote">
              {concurrency} analyzed at a time; {ticked.length} take {minutesText((ticked.length * avgSeconds) / concurrency)}. You can leave this page or close the browser:
              the run continues on the server, and resumes by itself if the backend restarts.
            </p>
          )}
        </Card>
      )}

      {error && <div className="notice notice-danger">{error}</div>}
      {notice && !error && <div className="notice notice-info">{notice}</div>}

      {batch && (
        <>
          <Card
            title={batch.name || `Class run ${batch.id}`}
            subtitle={`${batch.rubricName || "Default rubric"} — ${batch.done} of ${batch.total} finished${isRunning && (waiting.length || runningNow.length) ? ` · ${minutesText(etaSeconds)} left` : ""}`}
            action={<Badge tone={isRunning ? "info" : "success"}>{isRunning ? "running" : "complete"}</Badge>}
          >
            <ProgressBar value={batch.total ? (batch.done / batch.total) * 100 : 0} tone={isRunning ? "warning" : "success"} />
            {runningNow.length > 0 && (
              <p className="footnote" style={{ marginTop: 8 }}>
                Analyzing now: {runningNow.map((i) => i.student || i.repoUrl.replace("https://github.com/", "")).join(", ")}
              </p>
            )}
            <div className="grid grid-4" style={{ marginTop: 14 }}>
              <Kpi label="Submissions" value={fmt(batch.total)} hint={`${fmt(done.length)} done · ${fmt(failed.length)} failed · ${fmt(waiting.length)} waiting`} />
              <Kpi label="Class average" value={average === null ? "—" : average} tone={average === null ? undefined : scoreTone(average)} />
              <Kpi label="Needs review" value={fmt(flagged.length)} hint="fork, archive match or overlap" tone={flagged.length ? "warning" : "success"} />
              <Kpi label="Export" value={<a href={`/api/batches/${batch.id}/export.csv`}>Download CSV</a>} hint="all results and flags" />
            </div>
            {failed.length > 0 && !runningNow.length && (
              <div className="notice notice-warning" style={{ marginTop: 14, marginBottom: 0 }}>
                <span>
                  {failed.length} repositor{failed.length === 1 ? "y" : "ies"} failed (private, deleted, or a network/GitHub limit problem).
                </span>
                <button type="button" className="btn btn-secondary btn-sm" onClick={retryFailed}>
                  Retry failed
                </button>
              </div>
            )}
          </Card>

          <Card
            title="Class results"
            subtitle="Open a student's full report: Code Chat, viva and AI questions work there as usual."
            action={
              <select className="class-sort" value={sortBy} onChange={(e) => setSortBy(e.target.value)} aria-label="Sort results">
                <option value="order">Order added</option>
                <option value="name">Name A–Z</option>
                <option value="high">Score: high to low</option>
                <option value="low">Score: low to high</option>
              </select>
            }
          >
            <DataTable
              limit={500}
              columns={[
                { key: "student", label: "Student" },
                { key: "identifier", label: "ID" },
                {
                  key: "repoUrl",
                  label: "Repository",
                  path: true,
                  render: (i) => (
                    <a href={i.repoUrl} target="_blank" rel="noreferrer">
                      {i.repoUrl.replace("https://github.com/", "")}
                    </a>
                  ),
                },
                { key: "status", label: "Status", render: (i) => <Badge tone={STATUS_TONE[i.status]}>{STATUS_LABEL[i.status] || i.status}</Badge> },
                { key: "score", label: "Score", num: true, render: (i) => (i.score === null || i.score === undefined ? "—" : <Badge tone={scoreTone(i.score)}>{i.score}</Badge>) },
                { key: "grade", label: "Grade", render: (i) => i.grade || "—" },
                { key: "commits", label: "Commits", num: true, render: (i) => (i.summary ? fmt(i.summary.commits) : "—") },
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
                  render: (i) =>
                    i.analysisId ? (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => onOpenAnalysis(i.analysisId)}>
                        Open
                      </button>
                    ) : null,
                },
              ]}
              rows={sortedItems}
              empty="No submissions in this run."
            />
          </Card>

          {batch.pairs && batch.pairs.length > 0 && (
            <Card title="Cross-submission plagiarism matrix (17-Factor + JPlag)" subtitle="Pairs with significant structural, AST, or algorithmic overlap within this class run.">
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
              { key: "name", label: "Assignment", render: (b) => b.name || `Class run ${b.id}` },
              { key: "rubric_name", label: "Rubric" },
              { key: "total", label: "Submissions", num: true },
              { key: "done", label: "Finished", num: true },
              { key: "status", label: "Status", render: (b) => <Badge tone={b.status === "complete" ? "success" : "info"}>{b.status}</Badge> },
              { key: "created_at", label: "Started", render: (b) => new Date(b.created_at + "Z").toLocaleString() },
              {
                key: "open",
                label: "",
                render: (b) => (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => openBatch(b.id)}>
                    Open
                  </button>
                ),
              },
            ]}
            rows={history}
          />
        </Card>
      )}
    </div>
  );
}
