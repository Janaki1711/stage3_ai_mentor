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

## AI question generator (Gemini, your own key)

The **AI questions** section sends the analyzed repository to Google Gemini and gets back viva questions with an answer key. The questions are about the project as a whole, not single lines of code:

- **Repository structure**: which folder or file holds which part of the project, and where it starts.
- **Key files and functions**: what the important files and functions do, and which one handles a feature or route.
- **Database**: the tables, how they relate, and which queries the code runs on them. Projects without a database get questions about where their data is kept instead.
- **Requirements and design**: how the code implements a feature of the project from start to finish (page → route → function → table).

By default you get 6 questions: 3 MCQ (structure, key files and functions, database) and 3 descriptive (key files and functions, database, requirements and design). The section shows this plan before you generate. You can change the number, the type, the difficulty, and add extra areas (core logic, error handling, security, testing).

The prompt contains:

- **Repository structure**: every folder with its files, and for each key file the functions and classes it defines, its HTTP routes and the tables it queries.
- **Verified facts** measured by the analyzer: languages, file, line and function counts, every HTTP endpoint (Express, Flask/FastAPI, Django, Spring, Crow, cpp-httplib, Go, ASP.NET), every class, the **database tables** (SQL `CREATE TABLE`, Prisma, SQLAlchemy, Django, Mongoose, Sequelize, Knex, JPA, Firestore) and the **queries** on each table (SQL strings and Supabase/Knex-style `.table("x").select()` calls), imported packages, tests and git history. Reports analyzed before this feature have only partial counts; click **Re-analyze** for exact ones.
- **The README**, as the project's requirements, and code excerpts so Gemini understands what each part does.

Two ways to use it:

1. **With an API key**: click **AI settings** in the sidebar, then **Get a free API key** (opens [Google AI Studio](https://aistudio.google.com/apikey)), paste the key and click **Test & save**. Then click **Generate with Gemini**. The key is kept in your browser only and sent with each request in the `X-Gemini-Key` header; the backend does not store it. Token usage is shown per run and in total in AI settings. Running the same settings again shows the saved set without spending tokens; **Regenerate** makes a new one.
2. **Without a key**: click **Copy prompt & open AI Studio**, paste the prompt into AI Studio, run it, and paste Gemini's reply into **Paste reply**. The reply is checked the same way.

Every reply is checked on the server:

- **Repo-specific check.** Each question (or its options) must name something that exists in this repository: a folder, file, function, class, route, table or distinctive identifier. Questions that would fit any project ("What problem does it solve?", "How did you test it?") are rejected.
- **Level check.** Questions about single lines (code pasted into the question, "on line 54", "what is the value of…") are rejected as too detailed.
- **Source check.** Each question names the file, function, table or route it is based on. The server confirms it exists and shows it as *Based on*; if it does not exist, the question is marked *Source not found in repository*.
- When a slot of the plan is left empty after these checks, one follow-up request asks Gemini for just those questions. Broken MCQs (missing options, bad answer index) and duplicates are dropped. Results can be downloaded as Markdown.

Optional environment variables: `GEMINI_API_KEY` (a server-wide key used when the browser sends none) and `GEMINI_MODEL` (comma-separated model list; default `gemini-3.5-flash,gemini-3.6-flash,gemini-3.8-flash,gemini-flash-latest`, tried in order when a model is overloaded or out of quota).

Free-tier keys have per-minute and per-day limits, and Google may use free-tier prompts to improve its products. Use a paid key, or skip this feature, for code that must stay private.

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
