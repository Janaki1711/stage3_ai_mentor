import { useEffect, useState } from "react";
import Dashboard from "./components/Dashboard";
import History from "./components/History";
import RubricEditor from "./components/RubricEditor";
import BatchView from "./components/BatchView";
import { analyzeRepo, fetchHistory, fetchAnalysisById, fetchRubrics } from "./api";
import "./App.css";

export default function App() {
  const [tab, setTab] = useState("single");
  const [repoUrl, setRepoUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const [history, setHistory] = useState([]);
  const [weights, setWeights] = useState(null);
  const [rubricId, setRubricId] = useState("default");
  const [showRubric, setShowRubric] = useState(false);

  useEffect(() => {
    refreshHistory();
    fetchRubrics()
      .then((r) => setWeights({ ...r.defaults }))
      .catch(() => setWeights({}));
  }, []);

  async function refreshHistory() {
    try {
      setHistory(await fetchHistory());
    } catch {
      // history is non-critical
    }
  }

  async function runAnalysis(url) {
    setLoading(true);
    setError("");
    try {
      const data = await analyzeRepo(url, { weights });
      setResult(data);
      setTab("single");
      refreshHistory();
    } catch (err) {
      setError(err.message);
      setResult(null);
    } finally {
      setLoading(false);
    }
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (repoUrl.trim()) runAnalysis(repoUrl.trim());
  }

  async function openAnalysis(id) {
    setLoading(true);
    setError("");
    setTab("single");
    try {
      setResult(await fetchAnalysisById(id));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand-mark" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          </div>
          <div>
            <div className="brand-title">GitHub Code Analyzer</div>
            <div className="brand-sub">Student submission evaluation for faculty</div>
          </div>
          <nav className="tabs">
            <button type="button" className={tab === "single" ? "tab active" : "tab"} onClick={() => setTab("single")}>
              Single repository
            </button>
            <button type="button" className={tab === "batch" ? "tab active" : "tab"} onClick={() => setTab("batch")}>
              Whole class
            </button>
          </nav>
        </div>
      </header>

      <div className="app">
        {tab === "single" ? (
          <>
            <div className="search-card">
              <h1>Evaluate a submission</h1>
              <p>Paste a student's public GitHub repository link to generate a full evaluation report.</p>
              <form className="analyze-form" onSubmit={handleSubmit}>
                <input
                  type="text"
                  placeholder="https://github.com/student/project"
                  aria-label="GitHub repository URL"
                  value={repoUrl}
                  onChange={(e) => setRepoUrl(e.target.value)}
                  disabled={loading}
                />
                <button className="btn" type="submit" disabled={loading}>
                  {loading ? "Analyzing..." : "Analyze"}
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => setShowRubric((v) => !v)}>
                  {showRubric ? "Hide rubric" : "Grading rubric"}
                </button>
              </form>
            </div>

            {showRubric && weights && (
              <div style={{ marginBottom: 20 }}>
                <RubricEditor weights={weights} onChange={setWeights} selectedId={rubricId} onSelect={setRubricId} />
              </div>
            )}

            {error && <div className="notice notice-danger">{error}</div>}
            {loading && (
              <div className="notice notice-info">
                <span>
                  <span className="spinner" />
                  Cloning the repository, reading its history and checking the public archive. This can take a minute.
                </span>
              </div>
            )}

            <div className="main-layout">
              <main className="main-content">
                {result ? (
                  <Dashboard key={result.id || (result.repo && result.repo.url) || "report"} data={result} onReanalyze={runAnalysis} busy={loading} />
                ) : (
                  !loading && <div className="empty-state">The evaluation report will appear here.</div>
                )}
              </main>
              <aside className="sidebar">
                <h3>Recent analyses</h3>
                <History items={history} onSelect={openAnalysis} />
              </aside>
            </div>
          </>
        ) : (
          <>
            {weights && (
              <div style={{ marginBottom: 20 }}>
                <RubricEditor weights={weights} onChange={setWeights} selectedId={rubricId} onSelect={setRubricId} />
              </div>
            )}
            <BatchView weights={weights} rubricId={rubricId} onOpenAnalysis={openAnalysis} />
          </>
        )}
      </div>
    </>
  );
}
