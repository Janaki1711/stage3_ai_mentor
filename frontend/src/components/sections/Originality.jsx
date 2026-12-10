import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Card, DataTable, Kpi, ProgressBar, Section, StatLine, chartAxis, chartTooltip, fmt } from "../ui";

const STARS = (n) => "★".repeat(n || 1) + "☆".repeat(Math.max(0, 5 - (n || 1)));
const factorTone = (score) => (score >= 60 ? "danger" : score >= 30 ? "warning" : "success");

// Student-authored work in blue, everything that is not the student's own in
// warm or grey tones, so the chart reads at a glance.
const COMPOSITION_COLORS = {
  effective: "#2457d6",
  tests: "#0e9f8e",
  markup: "#3aa0e8",
  scripts: "#8b5cf6",
  scaffold: "#e08a1e",
  vendored: "#d6456b",
  generated: "#d6456b",
  docs: "#8792a5",
  data: "#b8c0cc",
};

export default function Originality({ data }) {
  const o = data.originality;
  const [selectedRepoUrl, setSelectedRepoUrl] = useState(null);
  const [showAllFactors, setShowAllFactors] = useState(false);
  if (!o) return null;

  const selectedMatch = selectedRepoUrl ? o.similarSubmissions.find((s) => s.repoUrl === selectedRepoUrl) : null;

  const topMatch = o.similarSubmissions.length ? o.similarSubmissions[0] : null;
  const topOverlapScore = topMatch ? (topMatch.overallPlagiarismScore ?? topMatch.peakPercent) : 0;
  const effTone = o.effectivePercent === null ? undefined : o.effectivePercent >= 60 ? "success" : o.effectivePercent >= 35 ? "warning" : "danger";
  const fs = o.factorSummary || null;

  const composition = (o.composition || []).filter((c) => c.files > 0);
  const totalFiles = composition.reduce((s, c) => s + c.files, 0);

  return (
    <Section
      id="sec-originality"
      title="Originality"
      description="How much of the submission is the student's own work rather than framework scaffolding, and whether it overlaps with other analyzed repositories."
    >
      <div className="grid grid-4">
        <Kpi label="Student-written lines" value={fmt(o.effectiveCodeLines)} hint={`across ${fmt(o.effectiveFiles)} source files`} tone={effTone} />
        <Kpi label="Share of program code" value={o.effectivePercent === null ? "n/a" : `${o.effectivePercent}%`} hint="against scaffolding, vendored and generated code" tone={effTone} />
        <Kpi label="Scaffolding lines" value={fmt(o.boilerplateLines)} hint={`${fmt(o.boilerplateFiles)} template files`} />
        <Kpi
          label="Highest overlap"
          value={topMatch ? `${topOverlapScore}%` : "none"}
          hint={topMatch ? topMatch.fullName : "no matching submissions"}
          tone={topMatch ? (topOverlapScore >= 25 ? "danger" : "warning") : "success"}
        />
      </div>

      <div className="grid grid-2">
        <Card
          title="Code composition"
          subtitle={`${fmt(totalFiles)} text files grouped by what they are. Only the first row counts as student-written source.`}
          info={{
            what: "Every file is placed in one group: the student's source, tests, markup and styles, build scripts, starter-kit scaffolding, third-party libraries, generated code, documentation, or config and data. HTML, Markdown, JSON and vendored libraries are not counted as student code.",
            good: "The student-written group should be the bulk of the program code. A large scaffolding or vendored group means most of the project came from elsewhere.",
          }}
        >
          <div style={{ height: Math.max(200, composition.length * 34 + 30) }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={composition} layout="vertical" margin={{ top: 4, right: 16, left: 10, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e8ecf3" horizontal={false} />
                <XAxis type="number" {...chartAxis} tickLine={false} axisLine={false} />
                <YAxis type="category" dataKey="label" {...chartAxis} tickLine={false} axisLine={false} width={150} />
                <Tooltip {...chartTooltip} cursor={{ fill: "#f1f4fa" }} formatter={(v, n, p) => [`${v.toLocaleString()} lines in ${p.payload.files} file(s)`, "Code lines"]} />
                <Bar isAnimationActive={false} dataKey="lines" radius={[0, 4, 4, 0]}>
                  {composition.map((c) => (
                    <Cell key={c.key} fill={COMPOSITION_COLORS[c.key] || "#8792a5"} />
                  ))}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          {o.effectivePercent !== null && <ProgressBar value={o.effectivePercent} tone={effTone} />}
          <p className="footnote">Scaffolding, vendored and generated files are excluded from the originality score and from overlap matching.</p>
        </Card>

        <Card title="Detected project templates" subtitle="Starter kits recognised from their marker files.">
          {o.templates.length === 0 ? (
            <div className="table-empty">No known starter template detected; the project structure looks hand-built.</div>
          ) : (
            <div className="chips" style={{ marginBottom: 12 }}>
              {o.templates.map((t) => (
                <span key={t.name} className="chip">
                  {t.name} <Badge tone={t.confidence === "high" ? "info" : "neutral"}>{t.confidence}</Badge>
                </span>
              ))}
            </div>
          )}
          <StatLine label="Files never changed after being added" value={`${fmt(o.untouchedFiles)} (${fmt(o.untouchedLines)} lines)`} />
          <StatLine label="Exact code blocks fingerprinted" value={fmt(o.fingerprintBlocks)} />
          <StatLine label="Structural blocks fingerprinted" value={fmt(o.structuralBlocks)} />
          {o.boilerplateSamples.length > 0 && (
            <>
              <div className="kpi-label" style={{ marginTop: 12, marginBottom: 6 }}>Largest template files</div>
              <DataTable
                columns={[
                  { key: "path", label: "File", path: true },
                  { key: "lines", label: "Lines", num: true },
                ]}
                rows={o.boilerplateSamples}
                limit={4}
              />
            </>
          )}
        </Card>
      </div>

      <Card
        title="Overlap with other analyzed repositories"
        subtitle="Combines 6-line exact/structural fingerprinting with JPlag RKR-GST AST tiling and 17-factor structural similarity."
        info={{
          what: "Each submission is profiled on exact code, stripped AST tokens (JPlag RKR-GST), call/control-flow structure, algorithms, DB schemas, routes, and git commits so renamed copies are caught.",
          good: "Under 15% is normal. High JPlag AST or 17-factor scores marked 'renamed copy' indicate copied logic even when identifiers were renamed.",
        }}
      >
        <DataTable
          columns={[
            { key: "fullName", label: "Repository", render: (r) => <a href={r.repoUrl} target="_blank" rel="noreferrer">{r.fullName}</a> },
            { key: "overallPlagiarismScore", label: "17-Factor", num: true, render: (r) => `${r.overallPlagiarismScore ?? r.peakPercent}%` },
            { key: "jplagScore", label: "JPlag AST", num: true, render: (r) => `${r.jplagScore ?? 0}%` },
            { key: "similarityPercent", label: "Exact", num: true, render: (r) => `${r.similarityPercent}%` },
            { key: "structuralPercent", label: "Structure", num: true, render: (r) => `${r.structuralPercent}%` },
            {
              key: "peakPercent",
              label: "Flag",
              render: (r) => {
                const score = r.overallPlagiarismScore ?? r.peakPercent;
                const open = selectedRepoUrl === r.repoUrl;
                return (
                  <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
                    {r.disguised ? (
                      <Badge tone="danger">renamed copy</Badge>
                    ) : (
                      <Badge tone={score >= 25 ? "danger" : "warning"}>{score >= 25 ? "investigate" : "review"}</Badge>
                    )}
                    {r.factors && r.factors.length > 0 && (
                      <button
                        type="button"
                        className="link-btn"
                        onClick={() => setSelectedRepoUrl(open ? null : r.repoUrl)}
                      >
                        {open ? "Hide" : "17 factors"}
                      </button>
                    )}
                  </span>
                );
              },
            },
          ]}
          rows={o.similarSubmissions}
          empty="No overlap found with any previously analyzed repository."
        />
        {selectedMatch && selectedMatch.factors && selectedMatch.factors.length > 0 && (() => {
          const allFactors = selectedMatch.factors || [];
          const matchedFactors = allFactors.filter((f) => f.applicable && f.score > 0);
          const visibleFactors = showAllFactors ? allFactors : (matchedFactors.length ? matchedFactors : allFactors);
          const copiedPct = selectedMatch.overallPlagiarismScore ?? selectedMatch.peakPercent;

          return (
            <div style={{ marginTop: 18, paddingTop: 14, borderTop: "1px solid var(--border)" }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8, marginBottom: 10 }}>
                <div>
                  <strong>Plagiarism breakdown vs {selectedMatch.fullName}</strong>
                  <span style={{ marginLeft: 10, color: "var(--subtle)", fontSize: 13 }}>
                    {copiedPct}% copied · {selectedMatch.jplagMatchedTiles || 0} AST tiles ({selectedMatch.jplagMatchedTokens || 0} tokens)
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => setShowAllFactors((v) => !v)}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                >
                  {showAllFactors ? `Show matched only (${matchedFactors.length})` : `Show all ${allFactors.length} factors`}
                </button>
              </div>
              <ProgressBar value={copiedPct} tone={copiedPct >= 50 ? "danger" : copiedPct >= 25 ? "warning" : "success"} />

              {selectedMatch.matchedFilePairs && selectedMatch.matchedFilePairs.length > 0 && (
                <div style={{ marginTop: 12, marginBottom: 12 }}>
                  <div className="kpi-label" style={{ marginBottom: 6 }}>Matched source files (JPlag AST tiles)</div>
                  <div className="chips">
                    {selectedMatch.matchedFilePairs.map((pair) => (
                      <span key={pair} className="chip mono" style={{ fontSize: 12 }}>{pair}</span>
                    ))}
                  </div>
                </div>
              )}

              <DataTable
                columns={[
                  { key: "id", label: "#", num: true },
                  { key: "name", label: "Matched Factor" },
                  { key: "priority", label: "Priority", render: (f) => <span style={{ color: "#d97706", letterSpacing: 1 }}>{STARS(f.priority)}</span> },
                  {
                    key: "score",
                    label: "Copied %",
                    num: true,
                    render: (f) => (f.applicable && f.score !== null ? <Badge tone={factorTone(f.score)}>{f.score}%</Badge> : <span style={{ color: "var(--subtle)" }}>n/a</span>),
                  },
                  { key: "detail", label: "Summary" },
                  {
                    key: "evidence",
                    label: "What matched",
                    render: (f) =>
                      Array.isArray(f.evidence) && f.evidence.length > 0 ? (
                        <div className="chips" style={{ gap: 4 }}>
                          {f.evidence.map((item, idx) => (
                            <span key={idx} className="chip mono" style={{ fontSize: 11, padding: "2px 7px" }}>
                              {item}
                            </span>
                          ))}
                        </div>
                      ) : typeof f.evidence === "string" && f.evidence ? (
                        <span className="mono" style={{ fontSize: 12 }}>{f.evidence}</span>
                      ) : (
                        <span style={{ color: "var(--subtle)" }}>{f.applicable && f.score === 0 ? "no overlap" : "—"}</span>
                      ),
                  },
                ]}
                rows={visibleFactors}
                limit={17}
                empty="No factors matched above 0%."
              />
            </div>
          );
        })()}
        <p className="footnote">
          Overlap is evidence to check by hand, not proof of copying: shared tutorials, common libraries and forked starter code all produce matches.
        </p>
      </Card>

      {fs && (
        <Card
          title="Extracted 17-factor fingerprint signals"
          subtitle="Signals indexed from this repository for JPlag RKR-GST and multi-dimensional comparison."
          collapsible
          defaultOpen={false}
        >
          <div className="grid grid-4" style={{ marginBottom: 12 }}>
            <Kpi label="AST tokens (JPlag)" value={fmt(fs.astTokens)} hint={`${fmt(fs.winnowHashes)} Winnow hashes`} />
            <Kpi label="CFG & Data-Flow" value={fmt(fs.cfgTransitions)} hint={`${fmt(fs.dataFlowEdges)} data-flow edges`} />
            <Kpi label="Call Graph & Algos" value={fmt(fs.callGraphEdges)} hint={`${fmt(fs.algorithmFunctions)} algo functions`} />
            <Kpi label="DB, API & UI" value={`${fs.dbTables.length} / ${fs.apiEndpoints.length} / ${fs.uiComponents}`} hint="tables / routes / UI components" />
          </div>
          <StatLine label="Architecture layers detected" value={fs.architectureLayers.length ? fs.architectureLayers.join(", ") : "none"} />
          <StatLine label="Declared & imported packages" value={fmt(fs.dependenciesCount)} />
          <StatLine label="Database tables / models" value={fs.dbTables.length ? fs.dbTables.slice(0, 8).join(", ") : "none"} />
          <StatLine label="API endpoints" value={fs.apiEndpoints.length ? fs.apiEndpoints.slice(0, 8).join(", ") : "none"} />
          <StatLine label="Distinctive identifiers & comments" value={`${fmt(fs.namingIdents)} idents · ${fmt(fs.commentShingles)} comment shingles`} />
          <StatLine label="Config & Git commit SHAs indexed" value={`${fmt(fs.configItems)} config entries · ${fmt(fs.gitCommitsHashed)} commit SHAs`} />
        </Card>
      )}

      {o.untouchedSamples.length > 0 && (
        <Card
          title="Files never modified after their first commit"
          subtitle="Often untouched template or pasted code. Worth a look when they carry a lot of lines."
          collapsible
          defaultOpen={false}
        >
          <DataTable
            columns={[
              { key: "path", label: "File", path: true },
              { key: "lines", label: "Lines", num: true },
            ]}
            rows={o.untouchedSamples}
          />
        </Card>
      )}
    </Section>
  );
}
