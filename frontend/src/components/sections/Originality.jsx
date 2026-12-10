import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Card, DataTable, Kpi, ProgressBar, Section, StatLine, chartAxis, chartTooltip, fmt } from "../ui";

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
  if (!o) return null;

  const selectedMatch = selectedRepoUrl ? o.similarSubmissions.find((s) => s.repoUrl === selectedRepoUrl) : null;

  const topMatch = o.similarSubmissions.length ? o.similarSubmissions[0] : null;
  const topOverlapScore = topMatch ? (topMatch.overallPlagiarismScore ?? topMatch.peakPercent) : 0;
  const effTone = o.effectivePercent === null ? undefined : o.effectivePercent >= 60 ? "success" : o.effectivePercent >= 35 ? "warning" : "danger";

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
        {selectedMatch && (
          <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
            <div className="kpi-label" style={{ marginBottom: 8 }}>
              17-Factor Breakdown vs {selectedMatch.fullName}
            </div>
            <DataTable
              columns={[
                { key: "name", label: "Factor" },
                { key: "score", label: "Similarity", num: true, render: (f) => (f.applicable && f.score !== null ? `${f.score}%` : "n/a") },
                { key: "evidence", label: "Evidence", render: (f) => f.evidence || "—" },
              ]}
              rows={selectedMatch.factors || []}
              limit={17}
            />
          </div>
        )}
        <p className="footnote">
          Overlap is evidence to check by hand, not proof of copying: shared tutorials, common libraries and forked starter code all produce matches.
        </p>
      </Card>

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
