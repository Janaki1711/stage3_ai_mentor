import { useEffect, useMemo, useState } from "react";
import { Badge, Card } from "./ui";
import { fetchRubrics, saveRubric, deleteRubric } from "../api";

const GROUPS = [
  { title: "Code quality", keys: ["maintainability", "complexity", "structure", "duplication", "documentation", "robustness", "architecture", "hygiene"] },
  { title: "Process & integrity", keys: ["authorship", "originality", "churn", "granularity", "provenance"] },
  { title: "Engineering practice", keys: ["testing", "security", "dependencies", "health"] },
];

const LABELS = {
  maintainability: "Maintainability",
  complexity: "Complexity",
  documentation: "Documentation",
  duplication: "Duplication",
  structure: "Structure",
  testing: "Testing",
  security: "Security",
  dependencies: "Dependencies",
  hygiene: "Code hygiene",
  robustness: "Robustness",
  architecture: "Architecture",
  originality: "Originality",
  authorship: "Authorship & effort",
  churn: "Code churn",
  granularity: "Commit granularity",
  provenance: "Provenance",
  health: "Repository health",
};

export default function RubricEditor({ weights, onChange, selectedId, onSelect }) {
  const [rubrics, setRubrics] = useState({ builtIn: [], saved: [] });
  const [name, setName] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    load();
  }, []);

  async function load() {
    try {
      setRubrics(await fetchRubrics());
    } catch {
      // the editor still works with whatever weights are in state
    }
  }

  const total = useMemo(() => Object.values(weights).reduce((s, n) => s + (Number(n) || 0), 0), [weights]);

  function applyPreset(id) {
    const preset = [...rubrics.builtIn, ...rubrics.saved].find((r) => String(r.id) === String(id));
    onSelect(id);
    if (preset) onChange({ ...preset.weights });
  }

  async function handleSave() {
    if (!name.trim()) {
      setStatus("Give the rubric a name first.");
      return;
    }
    try {
      const saved = await saveRubric(name.trim(), weights);
      setStatus(`Saved "${saved.name}".`);
      setName("");
      await load();
      onSelect(saved.id);
    } catch (err) {
      setStatus(err.message);
    }
  }

  async function handleDelete(id) {
    try {
      await deleteRubric(id);
      if (String(selectedId) === String(id)) onSelect("default");
      await load();
      setStatus("Rubric deleted.");
    } catch (err) {
      setStatus(err.message);
    }
  }

  return (
    <Card
      title="Grading rubric"
      subtitle="Set what each category is worth for this assignment. Weights are relative, so they do not need to add up to 100."
      action={<Badge tone={total > 0 ? "info" : "danger"}>total {total}</Badge>}
    >
      <div className="rubric-presets">
        <label>
          Preset
          <select value={selectedId} onChange={(e) => applyPreset(e.target.value)}>
            {rubrics.builtIn.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
            {rubrics.saved.length > 0 && <option disabled>── saved ──</option>}
            {rubrics.saved.map((r) => (
              <option key={r.id} value={r.id}>{r.name}</option>
            ))}
          </select>
        </label>
        {rubrics.saved.some((r) => String(r.id) === String(selectedId)) && (
          <button type="button" className="btn btn-secondary" onClick={() => handleDelete(selectedId)}>
            Delete preset
          </button>
        )}
      </div>

      {GROUPS.map((group) => (
        <div key={group.title} className="rubric-group">
          <div className="kpi-label">{group.title}</div>
          <div className="rubric-grid">
            {group.keys.map((key) => (
              <label key={key} className="rubric-row">
                <span className="rubric-name">{LABELS[key]}</span>
                <input
                  type="range"
                  min="0"
                  max="30"
                  value={weights[key] ?? 0}
                  onChange={(e) => onChange({ ...weights, [key]: Number(e.target.value) })}
                />
                <input
                  type="number"
                  min="0"
                  max="100"
                  className="rubric-number"
                  value={weights[key] ?? 0}
                  onChange={(e) => onChange({ ...weights, [key]: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                />
                <span className="rubric-percent">{total ? Math.round(((weights[key] ?? 0) / total) * 100) : 0}%</span>
              </label>
            ))}
          </div>
        </div>
      ))}

      <div className="rubric-save">
        <input type="text" placeholder="Save these weights as…" value={name} onChange={(e) => setName(e.target.value)} />
        <button type="button" className="btn btn-secondary" onClick={handleSave}>Save rubric</button>
        {status && <span className="footnote">{status}</span>}
      </div>
      <p className="footnote">A category set to 0 is excluded from the grade. Categories that cannot be measured for a repository are skipped automatically.</p>
    </Card>
  );
}
