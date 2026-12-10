import { Badge, Card, Section, StatLine } from "../ui";

export default function Onboarding({ data }) {
  const o = data.onboarding;
  if (!o) return null;

  return (
    <Section
      id="sec-onboarding"
      title="Onboarding report"
      description="Quick 30-second project briefing: what the submission does, main entry files, folder roles, and how to run it."
    >
      <Card
        title="Project summary"
        subtitle={o.projectType}
        badge={o.aiGenerated ? <Badge tone="info">Local AI ({o.modelUsed})</Badge> : <Badge tone="neutral">Static summary</Badge>}
      >
        <p style={{ margin: "0 0 12px", lineHeight: 1.55 }}>{o.purpose}</p>
        {o.keyFlows && o.keyFlows.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div className="kpi-label" style={{ marginBottom: 6 }}>Core workflows</div>
            <ul className="rec-list">
              {o.keyFlows.map((flow, i) => (
                <li key={i} className="rec-item" style={{ padding: "7px 11px" }}>
                  <Badge tone="info">{i + 1}</Badge>
                  <span>{flow}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {o.techStack && o.techStack.length > 0 && (
          <div>
            <div className="kpi-label" style={{ marginBottom: 6 }}>Detected stack</div>
            <div className="chips">
              {o.techStack.map((t) => (
                <span key={t} className="chip mono">{t}</span>
              ))}
            </div>
          </div>
        )}
      </Card>

      <div className="grid grid-2">
        <Card title="Where execution starts & how to run" subtitle="Entry files and commands extracted from package scripts or README.">
          {o.entryPoints && o.entryPoints.length > 0 && (
            <div style={{ marginBottom: 12 }}>
              <div className="kpi-label" style={{ marginBottom: 6 }}>Entry files</div>
              <div className="chips">
                {o.entryPoints.map((ep) => (
                  <span key={ep} className="chip mono">{ep}</span>
                ))}
              </div>
            </div>
          )}
          {o.runCommands && o.runCommands.length > 0 ? (
            <div>
              <div className="kpi-label" style={{ marginBottom: 6 }}>Setup & run commands</div>
              <div className="cmd-list">
                {o.runCommands.map((cmd, i) => (
                  <code key={i} className="cmd-item">{cmd}</code>
                ))}
              </div>
            </div>
          ) : (
            <div className="table-empty">No explicit setup or run commands detected in README or package.json.</div>
          )}
        </Card>

        <Card title="Folder roles" subtitle="High-level structure across top-level directories.">
          {o.folderRoles && o.folderRoles.length > 0 ? (
            <div>
              {o.folderRoles.map((f) => (
                <StatLine
                  key={f.name}
                  label={<span className="mono">{f.name} ({f.files} files)</span>}
                  value={<Badge tone="neutral">{f.role}</Badge>}
                />
              ))}
            </div>
          ) : (
            <div className="table-empty">No folder breakdown available.</div>
          )}
        </Card>
      </div>
    </Section>
  );
}
