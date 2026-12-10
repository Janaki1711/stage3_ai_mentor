import { createContext, useContext, useId, useState } from "react";
import { SECTIONS, lookupMetric } from "../glossary";

export const fmt = (n) => (n === null || n === undefined ? "n/a" : Number(n).toLocaleString());

export function scoreTone(score) {
  if (score === null || score === undefined) return "neutral";
  if (score >= 75) return "success";
  if (score >= 50) return "warning";
  return "danger";
}

// ---------------------------------------------------------------------------
// Tooltips
// ---------------------------------------------------------------------------
export function Info({ what, good, label }) {
  const id = useId();
  if (!what) return null;
  const stop = (e) => e.stopPropagation();
  return (
    <span className="info" tabIndex={0} aria-describedby={id} aria-label={label ? `About ${label}` : "More information"} onClick={stop} onKeyDown={stop}>
      <span className="info-icon" aria-hidden="true">i</span>
      <span className="info-pop" role="tooltip" id={id}>
        <span className="info-what">{what}</span>
        {good && <span className="info-good"><strong>How to read it:</strong> {good}</span>}
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Collapsing everything at once
// ---------------------------------------------------------------------------
const CollapseContext = createContext({ version: 0, openAll: true });

export function CollapseProvider({ version, openAll, children }) {
  return <CollapseContext.Provider value={{ version, openAll }}>{children}</CollapseContext.Provider>;
}

function useCollapseState(defaultOpen) {
  const { version, openAll } = useContext(CollapseContext);
  const [state, setState] = useState({ open: defaultOpen, version });
  const open = state.version === version ? state.open : version > 0 ? openAll : defaultOpen;
  const setOpen = (updater) =>
    setState((cur) => {
      const base = cur.version === version ? cur.open : version > 0 ? openAll : defaultOpen;
      const next = typeof updater === "function" ? updater(base) : updater;
      return { open: next, version };
    });
  return [open, setOpen];
}

export function Chevron({ open }) {
  return (
    <svg className={`chevron ${open ? "open" : ""}`} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------
export function Card({ title, subtitle, action, children, className = "", info, collapsible = false, defaultOpen = true, badge }) {
  const [open, setOpen] = useCollapseState(defaultOpen);
  const isOpen = !collapsible || open;
  const head = (
    <div className="card-head">
      <div>
        {title && (
          <h3 className="card-title">
            {title}
            {info && <Info {...info} label={typeof title === "string" ? title : undefined} />}
          </h3>
        )}
        {subtitle && <div className="card-sub">{subtitle}</div>}
      </div>
      <div className="card-actions">
        {badge}
        {action}
        {collapsible && <Chevron open={open} />}
      </div>
    </div>
  );
  return (
    <div className={`card ${collapsible ? "card-collapsible" : ""} ${className}`}>
      {(title || action || subtitle) &&
        (collapsible ? (
          <button type="button" className="card-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {head}
          </button>
        ) : (
          head
        ))}
      {isOpen && <div className="card-body">{children}</div>}
    </div>
  );
}

export function Section({ id, title, description, children }) {
  const [open, setOpen] = useCollapseState(true);
  const info = SECTIONS[id];
  return (
    <section id={id} className="section">
      <button type="button" className="section-head section-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>
          <h2>
            {title}
            {info && <Info {...info} label={title} />}
          </h2>
          {description && <p>{description}</p>}
        </span>
        <Chevron open={open} />
      </button>
      {open && children}
    </section>
  );
}

export function Kpi({ label, value, hint, tone, info }) {
  const meta = info || lookupMetric(label);
  return (
    <div className="kpi">
      <div className="kpi-label">
        {label}
        {meta && <Info {...meta} label={label} />}
      </div>
      <div className={`kpi-value ${tone ? `tone-${tone}` : ""}`}>{value}</div>
      {hint && <div className="kpi-hint">{hint}</div>}
    </div>
  );
}

export function Badge({ tone = "neutral", children }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function ProgressBar({ value, tone }) {
  const pct = Math.max(0, Math.min(100, value || 0));
  return (
    <div className="progress">
      <span className={`bar-${tone || scoreTone(pct)}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function StatLine({ label, value }) {
  return (
    <div className="stat-line">
      <span>{label}</span>
      <span>{value}</span>
    </div>
  );
}

// Tables show the first rows and let the reader expand the rest, so a long
// list never pushes the rest of the report out of view.
export function DataTable({ columns, rows, empty = "Nothing to show.", limit = 5 }) {
  const [expanded, setExpanded] = useCollapseState(false);

  if (!rows || rows.length === 0) return <div className="table-empty">{empty}</div>;
  const limited = limit && rows.length > limit && !expanded;
  const visible = limited ? rows.slice(0, limit) : rows;

  return (
    <div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} className={c.num ? "num" : ""}>
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visible.map((row, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key} className={`${c.num ? "num" : ""} ${c.path ? "path-cell" : ""}`} title={c.path ? String(row[c.key]) : undefined}>
                    {c.render ? c.render(row) : row[c.key]}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {limit && rows.length > limit && (
        <button type="button" className="table-more" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "Show fewer" : `Show all ${rows.length} rows`}
        </button>
      )}
    </div>
  );
}

export const chartColors = ["#2457d6", "#0e9f8e", "#e08a1e", "#8b5cf6", "#d6456b", "#3aa0e8", "#7cb342", "#5b6678"];
export const chartAxis = { stroke: "#8792a5", fontSize: 12 };
export const chartTooltip = {
  contentStyle: { background: "#fff", border: "1px solid #e3e8ef", borderRadius: 8, boxShadow: "0 4px 14px rgba(20,30,55,0.08)", fontSize: 12 },
};

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
