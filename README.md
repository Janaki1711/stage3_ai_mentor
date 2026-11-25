# GitHub Code Analyzer

Paste a public GitHub repository URL and get instant code quality metrics: lines of code, language breakdown, cyclomatic complexity, comment ratio, maintainability index, and an overall grade.

## Stack

- **Backend:** Node.js + Express, `simple-git` (shallow clone), `better-sqlite3` for persistence
- **Frontend:** React (Vite) + Recharts
- **DB:** SQLite (`backend/data.sqlite`), auto-created on first run

## How it works

1. Paste a GitHub repo URL in the text field and click **Analyze**.
2. The backend fetches repo metadata from the GitHub API, shallow-clones the repo to a temp folder, walks every source file, and computes metrics per file and in aggregate.
3. Results are saved to SQLite and shown as a dashboard: overall score/grade, stat cards, language charts, largest files, and most complex files.
4. Past analyses are listed in the sidebar and can be reopened without re-cloning.

## Setup

```bash
cd backend
npm install
npm start
```

In a second terminal:

```bash
cd frontend
npm install
npm run dev
```

Open the URL Vite prints (default `http://localhost:5173`). The frontend proxies `/api/*` to the backend on port 4000.

## Metrics computed

All results appear in the dashboard, grouped into sections:

- **Overview** - file/line/function counts, a 17-category weighted scorecard (radar + bars), overall grade (A-F) and prioritized recommendations
- **Authorship & effort** - per-author commits/lines/files from git history, **contribution parity measured on source code rather than on docs or config edits**, commit timeline (was the work spread out or crammed into one day), commit-message quality, and build artifacts that should have been gitignored
- **Code churn** - additions against deletions per commit and per author. Development that never deletes anything suggests finished code was pasted in rather than written
- **Commit granularity** - share of small, focused commits, commit-size distribution, and detection of a whole project arriving in one "final project" commit
- **Provenance** - whether the repository is a GitHub fork or was generated from a template, with the original source and its author
- **Public archive lookup** - every source file is checked against **Software Heritage** (250M+ archived repositories) using git's own blob hashes, with a link to the archived copy as evidence. Files with no exact match are then searched on GitHub by their most distinctive lines, which finds **copies that were lightly edited** (renamed variables, added comments)
- **Oral defence sheet** - design questions built from the code's call graph, docstrings, error handling and I/O (who calls this function, what would break without it, how it fails, where it would be split), plus **multiple-choice questions with an answer key** worked out from the code. Each function shows its **git blame** author, so the right student is asked
- **Language mix** - measured by bytes using GitHub Linguist's rules, so it agrees with the language bar on the repository page (documentation, data files and vendored code excluded, `.h` headers resolved to C or C++ from their content). GitHub's own bar is shown beside it for comparison
- **Originality** - framework scaffolding detection (CRA, Vite, Next, Django, Spring, Android, Flutter and others), **effective student-written lines** after excluding generated and template code, files never touched after their first commit, and **cross-submission overlap** against every other repository you have analyzed
- **Code quality** - language breakdown, maintainability index, cyclomatic complexity per function, function length distribution, nesting depth, comment ratio, **duplication rate**, largest/most complex files
- **Robustness** - unresolved merge conflict markers, unbalanced-delimiter (broken file) detection, swallowed errors, SQL built by string concatenation, dangerous calls (`eval`, `os.system`, `innerHTML`, disabled TLS verification), debug leftovers, commented-out code, hardcoded paths, magic numbers, long parameter lists and oversized files
- **Testing** - test-to-source code ratio (coverage proxy), detected test frameworks, CI presence
- **Security** - **hardcoded secrets scan** (masked values) and **known vulnerable dependencies** via OSV.dev
- **Dependencies** - dependency counts, outdated (major versions behind), deprecated and unpinned packages (npm + PyPI registries)
- **Architecture & completeness** - module import graph, circular imports, coupling (fan-in/fan-out), folder structure, **README quality score** and a project-completeness checklist
- **Code hygiene** - TODO/FIXME/HACK density, naming-convention consistency, and a **dead code index** covering unused exports, functions and imports (large blocks of unused imports usually arrive with a pasted template)
- **Repository health** - license, README, CI, commit activity, contributors, branches, pull requests, last push

## Grading a whole class

**Whole class** takes a CSV of student repository links and analyzes them one after another:

```csv
Student Name,USN,Repo URL
Asha R,1KL21CS001,https://github.com/asha/mini-project
Bhavya S,1KL21CS002,https://github.com/bhavya/mini-project
```

Column order does not matter: any column holding a GitHub URL is found automatically, and a headerless list of links works too. The class table shows each student's score, commits, deletion rate, atomic-commit share, test count and integrity flags (fork, archive match, overlap with a classmate), and the whole run exports to CSV. Because every submission is fingerprinted as it is analyzed, overlap between classmates in the same batch is detected automatically.

## Grading rubrics

Each assignment weighs things differently, so the weight of all 17 categories is yours to set. Three presets ship with the app — **Balanced**, **Academic integrity focus** and **Software engineering practice** — and your own weightings can be saved and reused. A category set to 0 is excluded from the grade, and categories that cannot be measured for a repository are skipped automatically.

### Notes on interpretation

- **Overlap is not proof of copying.** Cross-submission matching ignores scaffolding, but shared tutorials, common libraries and forked starters still produce matches. Treat it as a prompt to look, not a verdict.
- **An archive match is evidence, not a verdict.** It proves those exact bytes are published somewhere public. Widely-shared boilerplate, and a student's own earlier public work, will also match. Open the archive link before drawing a conclusion.
- **Software Heritage is a snapshot.** Files changed since the archive last crawled a project will not match, so a clean result is not proof of originality.
- **Unused-code detection is a heuristic**; a library's public API can show up as unused. Re-export modules (`__init__.py`, `index.js`, `compat.py`) are skipped to avoid false positives.
- **Near-match search finds leads, not verdicts.** It needs a `GITHUB_TOKEN` (GitHub code search requires authentication) and is limited to 10 searches a minute, so only the largest unmatched files are searched, two distinctive lines each. Vendored copies of popular libraries will appear as candidates.
- **Viva questions come from the code's structure** (call graph, docstrings, error handling), not from an understanding of what the program is meant to do. Read the function before using a question in an exam.
- **Every metric has an explanation.** Hover or focus the `i` icon beside any metric, category or section for what it measures and how to read it. Long tables show five rows with a "Show all" control, cards can be collapsed, and "Collapse all" / "Expand all" sit in the section bar.
- Secrets found under test paths are rated low severity so fixtures do not distort the security score.

## Requirements and limits

Only public repositories can be analyzed. Repositories are cloned with full history so authorship can be measured; repositories over ~300 MB fall back to a shallow clone and the dashboard says so.

Each analysis makes two GitHub API calls (commit, contributor and branch counts come from the clone instead). Unauthenticated access allows about 60 calls/hour per IP, so set a `GITHUB_TOKEN` environment variable before starting the backend when grading a batch of submissions:

```bash
GITHUB_TOKEN=ghp_yourtoken npm start
```

The Software Heritage lookup allows 120 anonymous requests per hour, and each analysis uses one. For a large class, set `SWH_TOKEN` as well:

```bash
GITHUB_TOKEN=ghp_yourtoken SWH_TOKEN=your_swh_token npm start
```
