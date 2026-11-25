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
  if (!o) return null;

  const topMatch = o.similarSubmissions.length ? o.similarSubmissions[0] : null;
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
          value={topMatch ? `${topMatch.peakPercent}%` : "none"}
          hint={topMatch ? topMatch.fullName : "no matching submissions"}
          tone={topMatch ? (topMatch.peakPercent >= 25 ? "danger" : "warning") : "success"}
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
        subtitle="Matching blocks of 6+ consecutive code lines, ignoring scaffolding. Every repository you analyze is added to this comparison set."
        info={{
          what: "Each submission is fingerprinted twice: once on its exact code, and once on its structure with variable and function names stripped out. The structural check still matches a copy whose names were changed.",
          good: "Under 10% is normal. A structural match far above the exact match, marked 'renamed copy', is the pattern of copied code with edited names.",
        }}
      >
        <DataTable
          columns={[
            { key: "fullName", label: "Repository", render: (r) => <a href={r.repoUrl} target="_blank" rel="noreferrer">{r.fullName}</a> },
            { key: "sharedBlocks", label: "Exact blocks", num: true, render: (r) => fmt(r.sharedBlocks) },
            { key: "similarityPercent", label: "Exact of this", num: true, render: (r) => `${r.similarityPercent}%` },
            { key: "structuralPercent", label: "Structure of this", num: true, render: (r) => `${r.structuralPercent}%` },
            { key: "structuralCoverage", label: "Structure of that", num: true, render: (r) => `${r.structuralCoverage}%` },
            {
              key: "peakPercent",
              label: "Flag",
              render: (r) =>
                r.disguised ? (
                  <Badge tone="danger">renamed copy</Badge>
                ) : (
                  <Badge tone={r.peakPercent >= 25 ? "danger" : "warning"}>{r.peakPercent >= 25 ? "investigate" : "review"}</Badge>
                ),
            },
          ]}
          rows={o.similarSubmissions}
          empty="No overlap found with any previously analyzed repository."
        />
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
