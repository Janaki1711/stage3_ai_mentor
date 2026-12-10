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

## Whole class (batch analysis)

1. **Add repositories.** Paste the class's GitHub links into the box, one per line (`Name, ID, link` or just the link), or load a CSV/text file. Duplicates are merged. The list is kept in the browser.
2. **Tick the ones to analyze.** Use Tick all, search, Tick not yet in this run, or Tick failed ones, and edit names and IDs in the table.
3. **Analyze N ticked** starts a new class run. **Add N to "…"** adds them to the open run, so results and the plagiarism matrix stay together.

How it runs:

- **2 repositories at a time**, set with `ANALYSIS_CONCURRENCY` (1–4). That is about 15–25 s per repository, so 70 repositories take roughly 10–20 minutes.
- **Code Chat indexing is skipped** during a class run. It happens the first time someone opens that student's Code Chat (a few seconds).
- **It runs on the server.** Closing the browser doesn't stop it, and if the backend restarts, unfinished runs continue by themselves.
- **Retry failed** puts failed repositories (private, deleted, network problems) back in the queue.

**GitHub token (needed for a whole class):** without one, GitHub allows 60 API requests an hour, about 12 repositories. After that the code is still analyzed but fork, language and pull-request details are missing. Create a token at https://github.com/settings/tokens (a fine-grained token with public-repository read access is enough), add `GITHUB_TOKEN=<token>` to `backend/.env`, and restart the backend. The class page shows how many requests are left.

## AI Code Chat (local)

**AI Code Chat** answers questions about a repository and runs entirely on your computer: no code is sent anywhere.

- **Search**: keyword and symbol matching, all-MiniLM-L6-v2 embeddings and EmbeddingGemma 2 reranking, all running in Node. Plain words are matched to code words ("cheapest" also finds `cost` and `shortest`; "saved" also finds `insert` and `write`), and blocks that are only imports are ranked lower.
- **Exact facts**, found without a model: where a function is called ("Where is `getTopKPaths` called?"), and which functions read or write a table ("Which table stores appointments and where is it written?").
- **AI answer** from a local [Ollama](https://ollama.com) model. The model gets a map of the repository's files and functions, the best code snippets and the exact facts, and is told to use only names from them. Any name in its answer that does not exist in the repository is highlighted as *Not found in this repository*.
- **Follow-ups** such as "where is it called?" or "and the frontend?" use the previous question.
- Pick the model in the chat (for example `qwen2.5-coder:1.5b` for speed or `qwen2.5-coder:3b` for better answers), turn automatic AI answers off, regenerate an answer, copy it, or clear the chat.

Setup: install Ollama and pull a model, e.g. `ollama pull qwen2.5-coder:3b`. Without Ollama the chat still searches the code and shows the exact facts. Optional: `OLLAMA_URL`, `OLLAMA_MODEL` (default choice), `HF_CACHE_DIR` (where the search models are stored).

Reports analyzed before this version keep their old code index; click **Re-analyze** to index long functions in full and fix Python functions whose parameters span several lines.

## AI question generator (Gemini, your own key)

The **AI questions** section sends the analyzed repository to Google Gemini and gets back viva questions with an answer key. Every question can be answered by a student who built the project without opening the code: what is where, what each part is for, and which parts work together. Questions about how a function works inside, error cases, values or single lines are not asked.

The default set is 10 questions, MCQ and descriptive alternating:

| # | Type | Area | Example |
|---|---|---|---|
| 1 | MCQ | Repository structure | Which file starts the server and registers the API routes? |
| 2 | Descriptive | Key file | What is the role of `jsondb.cpp` in your project? |
| 3 | MCQ | Database | Which table stores the bookable time slots? (no database: where is the data saved?) |
| 4 | Descriptive | Feature → code | Which parts are involved when an admin adds a flight? |
| 5 | MCQ | Key function | Which function finds the cheapest route? |
| 6 | Descriptive | Data & tables | How are `doctors` and `appointments` connected? (no database: how is the data stored?) |
| 7 | MCQ | Requirement → file | The requirement “patients can book a slot” is implemented mainly in which file? |
| 8 | Descriptive | Design → code | Your design has an Appointment entity. Which table implements it, and what is it linked to? |
| 9 | MCQ | Architecture style | Looking at `frontend/` and `backend/`, which architecture does your project follow? (monolith / frontend + backend / microservices / serverless) |
| 10 | Descriptive | Architecture → code | How is the project split into parts, what are their entry files, and how do they communicate? |

The **Question plan** editor shows these ten rows. Each row can be switched between MCQ and descriptive or given another area, and questions can be added (up to 15), removed, or reset to the default. Optional deeper areas are core logic, security and testing.

The architecture style is detected from the repository, not guessed by Gemini: separate deployable folders (own `package.json` / `requirements.txt` / `pom.xml`), `docker-compose` services, message queues, API gateways, Supabase/Firebase-only frontends and server-rendered templates. Gemini gets the detected style with its evidence, and if its answer key picks another style, the key is corrected (or the question is dropped if the right style is not among the options).

The prompt contains:

- **The README**, as the project's requirements.
- **Repository structure**: every folder with its files, and for each key file the functions and classes it defines, its HTTP routes and the tables it queries.
- **Verified facts** measured by the analyzer: languages, file, line and function counts, every HTTP endpoint (Express, Flask/FastAPI, Django, Spring, Crow, cpp-httplib, Go, ASP.NET), every class, the **database tables** (SQL `CREATE TABLE`, Prisma, SQLAlchemy, Django, Mongoose, Sequelize, Knex, JPA, Firestore) and the **queries** on each table (SQL strings and Supabase/Knex-style `.table("x").select()` calls), imported packages, tests and git history. Reports analyzed before this feature have only partial counts; click **Re-analyze** for exact ones.
- **No source code by default** (about 2k tokens per run), which keeps the questions at project level. "Code sent to Gemini" can add a little or more code; questions then tend to get more detailed.

The generated questions can be practised on screen. Clicking an MCQ option marks it right or wrong, shows the answer, and keeps a running score. The list can be filtered to MCQ or descriptive. Each question can be copied, and the whole set can be downloaded with answers as Markdown.

Two ways to use it:

1. **With an API key**: click **AI settings** in the sidebar, then **Get a free API key** (opens [Google AI Studio](https://aistudio.google.com/apikey)), paste the key and click **Test & save**. Then click **Generate**. The key is kept in your browser only and sent with each request in the `X-Gemini-Key` header; the backend does not store it. Token usage is shown per run and in total in AI settings. Running the same plan again shows the saved set without spending tokens; **Regenerate** makes a new one.
2. **Without a key**: click **Copy prompt & open AI Studio**, paste the prompt into AI Studio, run it, and paste Gemini's reply into **Paste reply**. The reply is checked the same way.

Every reply is checked on the server:

- **Repo-specific check.** Each question (or its options) must name something that exists in this repository: a folder, file, function, class, route, table or distinctive identifier. Questions that would fit any project ("What problem does it solve?", "How did you test it?") are rejected.
- **Level check.** Questions that go into the code (code pasted into the question, "on line 54", "what is the value of…", time complexity, failure cases) are rejected as too detailed.
- **Source check.** Each question names the file, function, table or route it is based on. The server confirms it exists, and the answer shows it as *Based on* (marked when it was not found in the repository).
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
