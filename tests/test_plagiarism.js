const fs = require("fs");
const os = require("os");
const path = require("path");
const assert = require("assert");

const root = path.resolve(__dirname, "../backend/src");
const { analyzeRepository } = require(path.join(root, "analyzer"));
const { analyzeOriginality } = require(path.join(root, "originality"));
const { compareProfiles, rkrGst } = require(path.join(root, "plagiarism"));

function makeTempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plag-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  return dir;
}

const repoAFiles = {
  "README.md": "# Task Tracker API\nA fullstack task management service with auth and binary search prioritization.\n",
  ".env.example": "PORT=4000\nDATABASE_URL=postgres://localhost/tasks\nJWT_SECRET=changeme\n",
  "Dockerfile": "FROM node:20-alpine\nWORKDIR /app\nEXPOSE 4000\nCMD [\"node\", \"src/routes/tasks.js\"]\n",
  "package.json": JSON.stringify({ name: "task-a", scripts: { start: "node src/routes/tasks.js", test: "jest" }, dependencies: { express: "^4.19.0", pg: "^8.11.0", react: "^18.2.0" } }),
  "schema.sql": "CREATE TABLE users (id INT PRIMARY KEY, email VARCHAR(255), password_hash TEXT);\nCREATE TABLE tasks (id INT PRIMARY KEY, user_id INT REFERENCES users(id), title TEXT, done BOOLEAN);\n",
  "src/services/algo.js": `
// Binary search and priority sorting algorithm for task scheduling
function binarySearchTask(items, targetScore) {
  let left = 0;
  let right = items.length - 1;
  while (left <= right) {
    const mid = Math.floor((left + right) / 2);
    if (items[mid].score === targetScore) return mid;
    if (items[mid].score < targetScore) left = mid + 1;
    else right = mid - 1;
  }
  return -1;
}
function rankTasks(list) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].priority > 0) {
      out.push({ ...list[i], idx: binarySearchTask(list, list[i].score) });
    }
  }
  return out;
}
module.exports = { binarySearchTask, rankTasks };
`,
  "src/routes/tasks.js": `
const express = require("express");
const { rankTasks } = require("../services/algo");
const router = express.Router();
router.get("/api/tasks/:userId", (req, res) => {
  const ranked = rankTasks(req.body.tasks || []);
  res.json({ ok: true, ranked });
});
router.post("/api/tasks", (req, res) => {
  res.status(201).json({ created: true });
});
module.exports = router;
`,
  "src/components/TaskBoard.jsx": `
import React, { useState, useEffect } from "react";
export function TaskBoard() {
  const [tasks, setTasks] = useState([]);
  useEffect(() => { setTasks([]); }, []);
  return <div className="board"><header><h1>Tasks</h1></header><main><form><input /><button>Add</button></form></main></div>;
}
`,
};

// Repo B: Refactored/renamed copy of Repo A!
const repoBFiles = {
  "README.md": "# Task Tracker API\nA fullstack task management service with auth and binary search prioritization.\n",
  ".env.example": "PORT=4000\nDATABASE_URL=postgres://localhost/tasks\nJWT_SECRET=changeme\n",
  "Dockerfile": "FROM node:20-alpine\nWORKDIR /app\nEXPOSE 4000\nCMD [\"node\", \"src/routes/tasks.js\"]\n",
  "package.json": JSON.stringify({ name: "task-b", scripts: { start: "node src/routes/tasks.js", test: "jest" }, dependencies: { express: "^4.19.0", pg: "^8.11.0", react: "^18.2.0" } }),
  "schema.sql": "CREATE TABLE accounts (id INT PRIMARY KEY, email VARCHAR(255), password_hash TEXT);\nCREATE TABLE todos (id INT PRIMARY KEY, account_id INT REFERENCES accounts(id), title TEXT, done BOOLEAN);\n",
  "src/services/algo.js": `
// Binary search and priority sorting algorithm for task scheduling
function findTaskByRank(records, wanted) {
  let lo = 0;
  let hi = records.length - 1;
  while (lo <= hi) {
    const center = Math.floor((lo + hi) / 2);
    if (records[center].score === wanted) return center;
    if (records[center].score < wanted) lo = center + 1;
    else hi = center - 1;
  }
  return -1;
}
function scoreItems(arr) {
  const res = [];
  let k = 0;
  while (k < arr.length) {
    if (arr[k].priority > 0) {
      res.push({ ...arr[k], idx: findTaskByRank(arr, arr[k].score) });
    }
    k++;
  }
  return res;
}
module.exports = { findTaskByRank, scoreItems };
`,
  "src/routes/tasks.js": `
const express = require("express");
const { scoreItems } = require("../services/algo");
const router = express.Router();
router.get("/api/tasks/:memberId", (req, res) => {
  const ordered = scoreItems(req.body.tasks || []);
  res.json({ ok: true, ordered });
});
router.post("/api/tasks", (req, res) => {
  res.status(201).json({ created: true });
});
module.exports = router;
`,
  "src/components/TaskBoard.jsx": `
import React, { useState, useEffect } from "react";
export function TodoPanel() {
  const [items, setItems] = useState([]);
  useEffect(() => { setItems([]); }, []);
  return <div className="panel"><header><h1>Todos</h1></header><main><form><input /><button>Save</button></form></main></div>;
}
`,
};

// Repo C: Unrelated Python CLI calculator
const repoCFiles = {
  "README.md": "# Matrix Solver\nSolves linear equations in Python.\n",
  "solver.py": `
def determinant(m):
    if len(m) == 1:
        return m[0][0]
    if len(m) == 2:
        return m[0][0]*m[1][1] - m[0][1]*m[1][0]
    total = 0
    for col in range(len(m)):
        sub = [row[:col] + row[col+1:] for row in m[1:]]
        total += ((-1) ** col) * m[0][col] * determinant(sub)
    return total
`,
};

const dirA = makeTempRepo(repoAFiles);
const dirB = makeTempRepo(repoBFiles);
const dirC = makeTempRepo(repoCFiles);

try {
  const runRepo = (dir, url, pkgs) => {
    const { manifestPaths, flags, internals, ...analysis } = analyzeRepository(dir);
    return analyzeOriginality({
      rootDir: dir,
      allRel: internals.allRel,
      fileRecords: internals.fileRecords,
      fingerprintsByFile: internals.fingerprintsByFile,
      singleTouchFiles: [],
      repoUrl: url,
      store: null,
      importsByFile: internals.importsByFile,
      dependencies: { packagesList: pkgs },
      fnStats: internals.functionStats,
      naming: analysis.naming,
      authorship: { available: false },
      referenceFiles: internals.referenceFiles,
    });
  };

  const origA = runRepo(dirA, "https://github.com/test/a", ["express", "pg", "react"]);
  const origB = runRepo(dirB, "https://github.com/test/b", ["express", "pg", "react"]);
  const origC = runRepo(dirC, "https://github.com/test/c", []);

  const cmpAB = compareProfiles(origA.profile, origB.profile);
  const cmpAC = compareProfiles(origA.profile, origC.profile);

  console.log("RKR-GST self test:", rkrGst("ABCDEF1234567890", "XXABCDEF1234567890YY", 10));
  console.log("A vs B JPlag AST:", cmpAB.jplagScore + "%", "tiles:", cmpAB.jplagMatchedTiles, "17-Factor:", cmpAB.overallPlagiarismScore + "%");
  console.log("A vs B Factors:", cmpAB.factors.map((f) => `${f.id}.${f.name}: ${f.applicable ? f.score + "%" : "n/a"}`).join(" | "));
  console.log("A vs C JPlag AST:", cmpAC.jplagScore + "%", "17-Factor:", cmpAC.overallPlagiarismScore + "%");

  assert(cmpAB.factors.length === 17, "Must evaluate all 17 factors");
  assert(cmpAB.jplagScore >= 40, `Expected high JPlag score for renamed copy, got ${cmpAB.jplagScore}`);
  assert(cmpAB.factors[4].score >= 60, `Expected high Algorithm similarity, got ${cmpAB.factors[4].score}`);
  assert(cmpAB.overallPlagiarismScore >= 60, `Expected high 17-factor score, got ${cmpAB.overallPlagiarismScore}`);
  assert(cmpAC.overallPlagiarismScore < 15, `Expected low score vs unrelated repo, got ${cmpAC.overallPlagiarismScore}`);
  console.log("ALL ASSERTIONS PASSED!");
} finally {
  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
  fs.rmSync(dirC, { recursive: true, force: true });
}
