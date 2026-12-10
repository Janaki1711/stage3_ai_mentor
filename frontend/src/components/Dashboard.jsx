import { useState } from "react";
import ScoreGauge from "./ScoreGauge";
import { Badge, Card, CollapseProvider } from "./ui";
import { SECTIONS } from "../glossary";
import Overview from "./sections/Overview";
import Onboarding from "./sections/Onboarding";
import CodeChat from "./sections/CodeChat";
import Quality from "./sections/Quality";
import Authorship from "./sections/Authorship";
import Originality from "./sections/Originality";
import Robustness from "./sections/Robustness";
import Architecture from "./sections/Architecture";
import { Security, Dependencies } from "./sections/Security";
import { Testing, Hygiene } from "./sections/Hygiene";
import Repository from "./sections/Repository";
import { Provenance, ArchiveMatch, Churn, Granularity, Viva } from "./sections/Integrity";
import GeminiQuestions from "./sections/GeminiQuestions";

const NAV = [
  ["sec-onboarding", "Onboarding"],
  ["sec-overview", "Overview"],
  ["sec-chat", "AI Code Chat"],
  ["sec-authorship", "Authorship"],
  ["sec-churn", "Churn"],
  ["sec-granularity", "Granularity"],
  ["sec-provenance", "Provenance"],
  ["sec-archive", "Archive"],
  ["sec-originality", "Originality"],
  ["sec-viva", "Viva sheet"],
  ["sec-gemini", "AI questions"],
  ["sec-quality", "Code quality"],
  ["sec-robustness", "Robustness"],
  ["sec-testing", "Testing"],
  ["sec-security", "Security"],
  ["sec-dependencies", "Dependencies"],
  ["sec-architecture", "Architecture"],
  ["sec-hygiene", "Hygiene"],
  ["sec-repository", "Repository"],
];

const CURRENT_VERSION = 8;

function PlagiarismVerdict({ data }) {
  const { provenance, archive, originality } = data;
  const sim = originality && originality.similarSubmissions && originality.similarSubmissions.length ? originality.similarSubmissions[0] : null;
  const nearObj = archive && archive.nearMatch ? archive.nearMatch : { attempted: false };
  const near = nearObj.candidates && nearObj.candidates.length ? nearObj.candidates[0] : null;
  const swhOk = Boolean(archive && archive.available);
  const swhMatched = swhOk ? archive.matched : 0;
  const swhPct = swhOk ? archive.matchedLinePercent || 0 : 0;
  const isFork = Boolean(provenance && provenance.isFork);

  const copiedPct = Math.max(sim ? sim.overallPlagiarismScore ?? sim.peakPercent : 0, swhPct);
  const flagged = isFork || Boolean(sim) || Boolean(near) || swhMatched > 0;

  if (!flagged) {
    if (!swhOk) {
      return (
        <div className="notice notice-warning" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <span>
            <strong>PARTIAL CHECK:</strong>{" "}
            <a href={(archive && archive.serviceUrl) || "https://www.softwareheritage.org/"} target="_blank" rel="noreferrer">
              Software Heritage
            </a>{" "}
            lookup failed ({(archive && archive.reason) || "unavailable"}). Local submission overlap: 0%.
          </span>
          <a href="#sec-archive" className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }}>
            Archive status
          </a>
        </div>
      );
    }

    if (!nearObj.attempted) {
      return (
        <div className="notice notice-success" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <span>
            <strong>NO EXACT COPIES:</strong> Checked {archive.checked || 0} file(s) in{" "}
            <a href={archive.serviceUrl || "https://www.softwareheritage.org/"} target="_blank" rel="noreferrer">
              Software Heritage
            </a>{" "}
            (0 exact matches) and local submissions (0% overlap). GitHub edited-copy search skipped (set <code>GITHUB_TOKEN</code>).
          </span>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <Badge tone="success">0 exact matches</Badge>
            <a href="#sec-archive" className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }}>
              Archive details
            </a>
          </div>
        </div>
      );
    }

    return (
      <div className="notice notice-success" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <span>
          <strong>ORIGINAL:</strong> Checked {archive.checked || 0} file(s) across{" "}
          <a href={archive.serviceUrl || "https://www.softwareheritage.org/"} target="_blank" rel="noreferrer">
            Software Heritage
          </a>{" "}
          (250M+ repos), public GitHub search, and analyzed submissions.
        </span>
        <Badge tone="success">0% copied</Badge>
      </div>
    );
  }

  const sourceRepo = (sim && { name: sim.fullName, url: sim.repoUrl }) ||
    (near && { name: near.repo, url: near.url }) ||
    (isFork && provenance.sourceUrl ? { name: provenance.source || provenance.parent, url: provenance.sourceUrl } : null);

  return (
    <div className={`notice ${copiedPct >= 40 || isFork ? "notice-danger" : "notice-warning"}`} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
      <div>
        <strong>{copiedPct >= 40 || isFork ? "COPIED / OVERLAP DETECTED:" : "POSSIBLE OVERLAP:"}</strong>{" "}
        {copiedPct > 0 ? <strong>{copiedPct}% copied</strong> : "Fork / matching lines detected"}
        {sourceRepo && (
          <>
            {" "}from <a href={sourceRepo.url} target="_blank" rel="noreferrer">{sourceRepo.name}</a>
          </>
        )}
        {swhMatched > 0 && ` · ${swhMatched} file(s) exact match in Software Heritage`}
        {near && !sim && ` · ${near.matchedLines} distinctive lines matched on GitHub`}
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
        {copiedPct > 0 && <Badge tone={copiedPct >= 40 ? "danger" : "warning"}>{copiedPct}% copied</Badge>}
        <a href={sim ? "#sec-originality" : "#sec-archive"} className="btn btn-secondary" style={{ padding: "4px 10px", fontSize: 12 }}>
          See what matched
        </a>
      </div>
    </div>
  );
}

export default function Dashboard({ data, onReanalyze, busy, geminiKey, onOpenAiSettings }) {
  const { repo, summary, provenance } = data;
  const legacy = !data.analysisVersion || data.analysisVersion < CURRENT_VERSION;
  const [collapse, setCollapse] = useState({ version: 0, openAll: true });
  const pf = provenance && provenance.postFork;

  return (
    <div className="dashboard">
      <Card>
        <div className="repo-header">
          <div>
            <h2>
              <a href={repo.url} target="_blank" rel="noreferrer">
                {repo.fullName}
              </a>
            </h2>
            {repo.description && <p className="repo-desc">{repo.description}</p>}
            <div className="chips">
              <span className="chip">{repo.stars.toLocaleString()} stars</span>
              <span className="chip" title="Number of other repositories that forked this repository">
                {repo.forks.toLocaleString()} downstream forks
              </span>
              {provenance && provenance.isFork && (
                <span className="chip chip-danger" title="This repository is itself a fork of another project">
                  Fork of {provenance.parent || provenance.source || "upstream"}
                  {pf && pf.available ? ` • +${pf.codeSharePercent}% post-fork code` : ""}
                </span>
              )}
              <span className="chip">branch: {repo.defaultBranch}</span>
              {repo.language && <span className="chip">{repo.language}</span>}
            </div>
          </div>
          {!legacy && <ScoreGauge score={summary.overallScore} grade={summary.grade} />}
        </div>
      </Card>

      {!legacy && <PlagiarismVerdict data={data} />}

      {legacy ? (
        <div className="notice notice-info">
          <span>This analysis was created with an earlier version and does not include the newer metrics.</span>
          <button className="btn btn-secondary" disabled={busy} onClick={() => onReanalyze(repo.url)}>
            Re-analyze
          </button>
        </div>
      ) : (
        <CollapseProvider version={collapse.version} openAll={collapse.openAll}>
          <nav className="section-nav" aria-label="Dashboard sections">
            {NAV.map(([id, label]) => (
              <a key={id} href={`#${id}`} title={SECTIONS[id] ? SECTIONS[id].what : undefined}>
                {label}
              </a>
            ))}
            <span className="nav-tools">
              <button type="button" onClick={() => setCollapse((c) => ({ version: c.version + 1, openAll: false }))}>
                Collapse all
              </button>
              <button type="button" onClick={() => setCollapse((c) => ({ version: c.version + 1, openAll: true }))}>
                Expand all
              </button>
            </span>
          </nav>
          <Onboarding data={data} />
          <Overview data={data} />
          <CodeChat data={data} onReanalyze={onReanalyze} busy={busy} />
          <Authorship data={data} />
          <Churn data={data} />
          <Granularity data={data} />
          <Provenance data={data} />
          <ArchiveMatch data={data} />
          <Originality data={data} />
          <Viva data={data} />
          <GeminiQuestions data={data} geminiKey={geminiKey} onOpenSettings={onOpenAiSettings} />
          <Quality data={data} />
          <Robustness data={data} />
          <Testing data={data} />
          <Security data={data} />
          <Dependencies data={data} />
          <Architecture data={data} />
          <Hygiene data={data} />
          <Repository data={data} />
        </CollapseProvider>
      )}
    </div>
  );
}
