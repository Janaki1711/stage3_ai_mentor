import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge, Card, DataTable, Kpi, ProgressBar, Section, StatLine, chartAxis, chartTooltip, fmt } from "../ui";

const functionColumns = [
  { key: "name", label: "Function", render: (r) => <span className="mono">{r.name}</span> },
  { key: "file", label: "File", path: true },
  { key: "line", label: "Line", num: true },
  { key: "length", label: "Lines", num: true },
  { key: "complexity", label: "Complexity", num: true },
  { key: "nesting", label: "Nesting", num: true },
];

const FALLBACK_COLORS = ["#2563eb", "#0e9f8e", "#e08a1e", "#8b5cf6", "#d6456b", "#3aa0e8", "#7cb342", "#5b6678"];

function LanguageBar({ items, title, note }) {
  const shown = items.filter((l) => l.percent >= 0.05);
  const other = Math.round((100 - shown.reduce((s, l) => s + l.percent, 0)) * 10) / 10;
  const rows = other >= 0.1 ? [...shown, { language: "Other", percent: other, color: "#ededed" }] : shown;
  return (
    <div>
      <div className="kpi-label">{title}</div>
      <div className="lang-bar" role="img" aria-label={`${title}: ${rows.map((l) => `${l.language} ${l.percent}%`).join(", ")}`}>
        {rows.map((l, i) => (
          <span key={l.language} title={`${l.language} ${l.percent}%`} style={{ width: `${l.percent}%`, background: l.color || FALLBACK_COLORS[i % FALLBACK_COLORS.length] }} />
        ))}
      </div>
      <div className="lang-legend">
        {rows.map((l, i) => (
          <span key={l.language}>
            <i className="lang-dot" style={{ background: l.color || FALLBACK_COLORS[i % FALLBACK_COLORS.length] }} />
            <span className="lang-name">{l.language}</span>
            <span className="lang-pct">{l.percent}%</span>
          </span>
        ))}
      </div>
      {note && <p className="footnote">{note}</p>}
    </div>
  );
}

export default function Quality({ data }) {
  const { summary, languageBreakdown, languages, functions: fn, duplication, largestFiles, mostComplexFiles } = data;
  const dupTone = duplication.duplicationPercent >= 10 ? "danger" : duplication.duplicationPercent >= 5 ? "warning" : "success";
  const codeByLanguage = languageBreakdown.map((l) => ({ name: l.language, lines: l.codeLines }));
  const github = languages && languages.github;

  return (
    <Section id="sec-quality" title="Code quality" description="Function-level structure, complexity, nesting and duplication across source files (tests excluded from function metrics).">
      <div className="grid grid-4">
        <Kpi label="Maintainability index" value={summary.maintainabilityIndex ?? "n/a"} hint="0-100, higher is better" />
        <Kpi label="Avg complexity" value={fn.avgComplexity} hint={`max ${fn.maxComplexity} per function`} tone={fn.avgComplexity > 6 ? "warning" : undefined} />
        <Kpi label="Avg function length" value={`${fn.avgLength}`} hint={`median ${fn.medianLength}, max ${fn.maxLength} lines`} />
        <Kpi label="Comment ratio" value={`${summary.commentRatioPercent}%`} hint={`${fmt(summary.totalCommentLines)} comment lines`} />
      </div>

      <div className="grid grid-2">
        <Card
          title="Language mix"
          subtitle="Measured by file size on the student's own code, the same way GitHub's language bar is."
          info={{
            what: "Share of each programming language by bytes. Documentation, data files such as JSON, vendored libraries and generated files are excluded, and C++ headers are not mistaken for C, following GitHub Linguist's rules.",
            good: "Should closely match the bar on the repository's GitHub page. Differences usually come from files the student marked in .gitattributes.",
          }}
        >
          <LanguageBar items={languages.computed} title="This analyzer" />
          {github && github.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <LanguageBar items={github} title="GitHub reports" note="Fetched live from GitHub for comparison." />
            </div>
          )}
        </Card>

        <Card
          title="Code lines by language"
          subtitle="Lines of code, excluding blank lines and comments."
          info={{ what: "Counts non-blank, non-comment lines in the student's source, test, markup and script files. HTML or Markdown only appear here when they are the project's real code.", good: "Use the language mix for proportions and this chart for absolute size." }}
        >
          <div style={{ height: 230 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={codeByLanguage} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="name" {...chartAxis} tickLine={false} />
                <YAxis {...chartAxis} tickLine={false} axisLine={false} />
                <Tooltip {...chartTooltip} cursor={{ fill: "#f1f5f9" }} />
                <Bar isAnimationActive={false} dataKey="lines" name="Code lines" fill="#2563eb" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>

      <div className="grid grid-2">
        <Card title="Function size distribution" subtitle={`${fmt(fn.analyzed)} functions analyzed`}>
          <div style={{ height: 220 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={fn.lengthDistribution} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                <XAxis dataKey="bucket" {...chartAxis} tickLine={false} />
                <YAxis {...chartAxis} tickLine={false} axisLine={false} allowDecimals={false} />
                <Tooltip {...chartTooltip} cursor={{ fill: "#f1f5f9" }} />
                <Bar isAnimationActive={false} dataKey="count" name="Functions" fill="#0e9f8e" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card title="Complexity & nesting">
          <StatLine label={`Functions over ${fn.longThreshold} lines`} value={fmt(fn.longCount)} />
          <StatLine label={`Functions with complexity above ${fn.complexityThreshold}`} value={fmt(fn.highComplexityCount)} />
          <StatLine label="Average max nesting depth" value={fn.avgNesting} />
          <StatLine label="Deepest nesting" value={fn.deepestNesting} />
          <StatLine label={`Functions nested ${fn.nestingThreshold}+ levels`} value={fmt(fn.deepCount)} />
        </Card>
      </div>

      <Card
        title="Longest functions"
        collapsible
        defaultOpen={false}
        subtitle="Click to expand"
        info={{ what: "The functions with the most lines of code.", good: "Over 50 lines usually means the function does several jobs and should be split." }}
      >
        <DataTable columns={functionColumns} rows={fn.longest} empty="No functions analyzed." />
      </Card>

      <Card
        title="Most complex functions"
        collapsible
        defaultOpen={false}
        subtitle="Click to expand"
        info={{ what: "Functions with the most independent paths (cyclomatic complexity): every if, loop, case and boolean operator adds a path.", good: "Above 10 is hard to test fully; above 20 is a refactoring candidate." }}
      >
        <DataTable columns={functionColumns} rows={fn.mostComplex} empty="No functions analyzed." />
      </Card>

      <Card
        title="Most deeply nested functions"
        collapsible
        defaultOpen={false}
        subtitle="Nesting depth counts nested if/for/while/switch/try blocks inside the function."
        info={{ what: "How many control-flow blocks sit inside one another within a function.", good: "3 or less is easy to read; 5 or more is hard to follow." }}
      >
        <DataTable columns={functionColumns} rows={fn.deepest.filter((f) => f.nesting > 0)} empty="No nested control flow found." />
      </Card>

      <Card
        title="Code duplication"
        subtitle={`Repeated blocks of ${duplication.windowSize}+ consecutive normalized lines across source files`}
        action={<Badge tone={dupTone}>{duplication.duplicationPercent}% duplicated</Badge>}
        collapsible
        defaultOpen={false}
        info={{ what: "Share of code lines that belong to a block repeated elsewhere in the project. Imports and trivial lines are ignored.", good: "Under 5% is good; above 10% suggests copy-pasted logic that should be shared." }}
      >
        <div className="grid grid-2">
          <div>
            <div className="big-number">{duplication.duplicationPercent}%</div>
            <div className="card-sub" style={{ marginBottom: 10 }}>
              {fmt(duplication.duplicatedLines)} of {fmt(duplication.analyzedLines)} meaningful code lines
            </div>
            <ProgressBar value={Math.min(100, duplication.duplicationPercent * 5)} tone={dupTone} />
            <p className="footnote">{fmt(duplication.filesWithDuplication)} file(s) contain duplicated blocks.</p>
          </div>
          <DataTable
            columns={[
              { key: "path", label: "Most duplicated files", path: true },
              { key: "duplicatedLines", label: "Lines", num: true },
              { key: "percent", label: "Share", num: true, render: (r) => `${r.percent}%` },
            ]}
            rows={duplication.topFiles}
            empty="No duplicated blocks found."
          />
        </div>
      </Card>

      <div className="grid grid-2">
        <Card title="Largest files" collapsible defaultOpen={false} subtitle="Click to expand">
          <DataTable
            columns={[
              { key: "path", label: "File", path: true },
              { key: "language", label: "Language" },
              { key: "codeLines", label: "Code lines", num: true, render: (r) => fmt(r.codeLines) },
            ]}
            rows={largestFiles}
          />
        </Card>
        <Card title="Most complex files" collapsible defaultOpen={false} subtitle="Total cyclomatic complexity per file (source only)">
          <DataTable
            columns={[
              { key: "path", label: "File", path: true },
              { key: "language", label: "Language" },
              { key: "cyclomaticComplexity", label: "Complexity", num: true },
            ]}
            rows={mostComplexFiles}
          />
        </Card>
      </div>
    </Section>
  );
}
