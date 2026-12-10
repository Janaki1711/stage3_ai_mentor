import { useCallback, useEffect, useState } from "react";
import Dashboard from "./components/Dashboard";
import History from "./components/History";
import RubricEditor from "./components/RubricEditor";
import BatchView from "./components/BatchView";
import AiSettings from "./components/AiSettings";
import { getGeminiKey, setGeminiKey as storeGeminiKey } from "./geminiKey";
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
  const [geminiKey, setGeminiKey] = useState(getGeminiKey);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const closeAiSettings = useCallback(() => setAiSettingsOpen(false), []);

  function saveGeminiKey(key) {
    storeGeminiKey(key);
    setGeminiKey(key || "");
  }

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

  const crumbLabel = tab === "single" ? "Single repository" : "Whole class";

  return (
    <div className="shell">
      <aside className="app-sidebar">
        <div className="sidebar-brand">
          <div className="logo" aria-hidden="true">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="16 18 22 12 16 6" />
              <polyline points="8 6 2 12 8 18" />
            </svg>
          </div>
          <div>
            <div className="brand-title">
              Code<em>Analyzer</em>
            </div>
            <div className="brand-sub">Student submission evaluation</div>
          </div>
        </div>

        <div className="nav-label">Evaluate</div>
        <nav className="nav">
          <button type="button" className={tab === "single" ? "navbtn active" : "navbtn"} onClick={() => setTab("single")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            Single repository
          </button>
          <button type="button" className={tab === "batch" ? "navbtn active" : "navbtn"} onClick={() => setTab("batch")}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
            Whole class
          </button>
        </nav>

        <div className="nav-label">AI</div>
        <nav className="nav">
          <button type="button" className={aiSettingsOpen ? "navbtn active" : "navbtn"} onClick={() => setAiSettingsOpen(true)}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z" />
              <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z" />
            </svg>
            <span className="navbtn-label">AI settings</span>
            <span className={`nav-dot ${geminiKey ? "nav-dot-on" : ""}`} title={geminiKey ? "Gemini key connected" : "No Gemini key"} />
          </button>
        </nav>

        <div className="nav-label">Recent analyses</div>
        <History items={history} onSelect={openAnalysis} />

        <div className="sidebar-foot">Stage 3 · Implementation &amp; Integration</div>
      </aside>

      <div className="shell-main">
        <header className="topbar">
          <div className="crumb">
            <span>Code Analyzer</span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="9 18 15 12 9 6" />
            </svg>
            <strong>{crumbLabel}</strong>
          </div>
          {result && result.repo && tab === "single" && (
            <span className="topbar-chip">
              {result.repo.owner}/{result.repo.name}
            </span>
          )}
        </header>

      <div className="app">
        {tab === "single" ? (
          <>
            <div className="search-card">
              <span className="hero-eyebrow">Stage 3 · Code review</span>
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
                  <Dashboard
                    key={result.id || (result.repo && result.repo.url) || "report"}
                    data={result}
                    onReanalyze={runAnalysis}
                    busy={loading}
                    geminiKey={geminiKey}
                    onOpenAiSettings={() => setAiSettingsOpen(true)}
                  />
                ) : (
                  !loading && <div className="empty-state">The evaluation report will appear here.</div>
                )}
              </main>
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
      </div>
      {aiSettingsOpen && <AiSettings currentKey={geminiKey} onSave={saveGeminiKey} onClose={closeAiSettings} />}
    </div>
  );
}
