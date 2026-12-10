// Plain-language explanations shown in tooltips. Each entry says what the
// number measures and how to read it, so an evaluator or a student does not
// have to guess whether a value is good or bad.

const g = (what, good) => ({ what, good });

// Keyed by normalised label (lowercase, letters and digits only).
export const METRICS = {
  // Overview
  files: g("Number of files in the repository, excluding dependency and build folders.", "Context only. Compare with the amount of code to judge how the project is organised."),
  totallines: g("All lines in analysed files, including blank lines and comments.", "Context only. Code lines are the better measure of size."),
  functions: g("Functions and methods found in the source files.", "Context only. Very few functions in a large project means logic is not broken into reusable pieces."),
  repositorysize: g("Total size of the files in the repository.", "Context only."),

  // Code quality
  maintainabilityindex: g("A 0-100 score for how easy the code is to understand and change, combining function length and branching. Higher is better.", "65+ is easy to maintain, 40-65 moderate, below 40 hard to maintain."),
  avgcomplexity: g("Average cyclomatic complexity: the number of independent paths through a function (each if, loop, case, and/or adds one).", "1-5 is simple, 6-10 moderate, above 10 hard to test and understand."),
  avgfunctionlength: g("Average number of lines per function.", "Under 20 lines is typical of focused functions. Above 50 usually means a function does too much."),
  commentratio: g("Share of lines that are comments rather than code.", "10-25% is healthy. Near zero means undocumented code; very high can mean commented-out code."),

  // Authorship
  commitsanalyzed: g("Commits read from the repository history, excluding merges and bot commits.", "More commits spread over time suggest incremental development."),
  contributors: g("Distinct people who committed, with duplicate identities merged.", "For a team project, compare with the team size. Fewer contributors than members means someone did not commit."),
  developmentspan: g("Days between the first and last commit.", "A span of a few days for a large project suggests the work was done all at once."),
  activedays: g("Days on which at least one commit was made.", "Few active days across a long span means the work arrived in bursts."),

  // Churn
  linesadded: g("Total lines added across all commits.", "Context for the deletion rate."),
  linesdeleted: g("Total lines removed across all commits.", "Real development removes code as it is rewritten and refactored."),
  deletionrate: g("Lines deleted as a share of lines added.", "Around 25%+ is typical of code written incrementally. Near 0% suggests finished code was pasted in rather than developed."),
  commitsthatdeletecode: g("Share of commits that remove at least one line.", "Most real histories revise earlier work in a good share of commits."),

  // Granularity
  smallfocusedcommits: g("Share of commits that change under 150 lines across 8 or fewer files, counted as 'atomic'.", "60%+ is good practice. Low values mean large, mixed commits."),
  mediancommitsize: g("Typical number of lines changed in one commit.", "Under about 100 lines is healthy."),
  filespercommit: g("Average number of files changed per commit.", "A handful is normal. Dozens means unrelated work was bundled together."),
  oversizedcommits: g("Commits changing over 600 lines or over 30 files.", "A few are normal (initial setup). Many suggest bulk uploads."),

  // Provenance
  forkofanotherrepo: g("Whether GitHub records this repository as a fork. GitHub keeps this permanently.", "A fork means the student started from someone else's complete project."),
  createdfromtemplate: g("Whether the repository was generated from a GitHub template repository.", "Common and fine for coursework starters; check how much the student added."),
  repositorycreated: g("Date the repository was created on GitHub.", "Compare with the assignment start date."),
  forksofthisrepo: g("How many other people have forked this repository.", "Context only."),

  // Archive
  fileschecked: g("Source files large enough (15+ lines) to be looked up in the public archive.", "More files checked means a more reliable result."),
  foundinarchive: g("Files whose exact content already exists in Software Heritage, a public archive of 250M+ repositories.", "Zero is expected for original work. A match is evidence to investigate, not proof of copying."),
  shareofcheckedcode: g("Matched lines as a share of all lines checked.", "Above about 30% deserves a close look."),
  minimumfilesize: g("Files below this size are skipped because tiny files match everything.", "Context only."),

  // Originality
  studentwrittenlines: g("Code lines in source files that are not starter-kit scaffolding, tests, documentation, markup, vendored libraries or generated code.", "Compare with what the assignment required, not with other projects."),
  studentwrittensource: g("Same as student-written lines.", "Compare with what the assignment required."),
  shareofnontestcode: g("Student-written lines as a share of all program code, including scaffolding, vendored and generated code.", "Low values mean most of the program came from elsewhere."),
  shareofprogramcode: g("Student-written lines as a share of all program code, including scaffolding, vendored and generated code.", "Low values mean most of the program came from elsewhere."),
  scaffoldinglines: g("Lines in files recognised as starter-kit boilerplate (for example Create React App or Django project files).", "Normal in moderation; large amounts reduce the originality score."),
  highestoverlap: g("The largest share of code blocks this submission has in common with another repository you analysed.", "Under 10% is normal. Above 25% needs a manual comparison."),

  // Robustness
  totalfindings: g("Code patterns that tend to cause bugs or security problems.", "Check the high-severity items first."),
  brokenfiles: g("Files with unbalanced brackets or braces, which usually means truncated or corrupted code.", "Should be zero."),
  oversizedfiles: g("Source files over 500 code lines.", "Large files are harder to review and often mix unrelated responsibilities."),
  longparameterlists: g("Functions taking more than 5 parameters.", "Long lists are hard to call correctly; consider grouping them into an object."),

  // Testing
  testfiles: g("Files that look like tests, found by name and folder (tests/, *_test.py, *.spec.js).", "Zero means no automated tests were found."),
  sourcefiles: g("Program source files that are not tests.", "Context for the test ratio."),
  testcodelines: g("Lines of code inside test files.", "Compare with source lines."),
  testtosourceratio: g("Lines of test code compared with lines of source code. Tests are not run, so this is a proxy for coverage.", "25-40%+ indicates meaningful testing."),

  // Security
  secretfindings: g("Possible hardcoded passwords, API keys or tokens in the code. Values are masked.", "Real credentials must be removed and rotated."),
  highseverity: g("Findings of known credential formats such as cloud keys and private keys.", "Should be zero."),
  vulnerablepackages: g("Direct dependencies with known security advisories in the OSV.dev database.", "Update to a patched version."),
  packageschecked: g("Direct dependencies that were looked up for advisories.", "Context only."),

  // Dependencies
  directdependencies: g("Packages the project declares itself, split into runtime and development.", "Context only."),
  majorversionsbehind: g("Dependencies at least one major version behind their latest release.", "Many outdated packages can mean old code or missed security fixes."),
  deprecated: g("Dependencies their maintainers have marked deprecated or inactive.", "Replace them."),
  unpinnedversions: g("Dependencies declared with '*' or 'latest', so builds can change without notice.", "Pin to a version range."),

  // Architecture
  sourcemodules: g("Source files that were analysed for imports.", "Context only."),
  avgimportsperfile: g("Average number of other project files each file imports.", "Very high values mean files depend on too many others."),
  circularimports: g("Chains of files that import each other in a loop.", "Zero is ideal. Loops make code hard to test and reuse."),
  projectcheckspassed: g("Checks a reviewer needs to run the project, such as dependency list, tests, license and CI. Checks that do not apply are left out.", "Higher is better."),

  // Hygiene
  todofixmemarkers: g("TODO, FIXME, HACK and XXX comments left in the code.", "A few are normal. Many unresolved markers suggest unfinished work."),
  namingconsistency: g("How consistently variables and functions follow one naming style (camelCase or snake_case) per language.", "Above 90% is consistent."),
  veryshortnames: g("Share of identifiers that are one or two letters, excluding common ones such as i, j and x.", "Low is better; cryptic names make code hard to read."),
  unusedcode: g("Functions or exports that nothing else in the project references. This is a heuristic.", "A high count can mean pasted code that was never used."),
  unusedcodeheuristic: g("Functions or exports that nothing else in the project references. This is a heuristic.", "A high count can mean pasted code that was never used."),

  // Viva sheet
  projectquestions: g("High-level oral viva questions about the project's purpose, architecture, user/data flow, design choices, and testing.", "Ask these during the live viva instead of memorizing function syntax."),
  projectcomponents: g("Distinct non-root modules or architecture layers detected across the project.", "Shows how the system is divided into major building blocks."),
  comprehensionmcqs: g("Auto-generated project comprehension questions on folder layout, stack choices, entry points, and tests.", "Have the student pick an answer before clicking Reveal answer."),
  primarycontributor: g("Top contributor across project source history or complex authored modules.", "In a team project, ensure every member defends the subsystem they built."),
  functionsselected: g("Complex or well-connected source functions chosen for optional code-authorship verification.", "Expand only when checking whether the student wrote specific functions."),
  openquestions: g("Project-level design, workflow, reliability, and testing viva questions.", "Use these to check whether the student understands what they built."),
  multiplechoice: g("Auto-graded comprehension questions derived from project structure and stack.", "Have the student pick an answer before clicking Reveal answer."),
  primarydefendant: g("Contributor who authored most of the selected complex functions via git blame.", "In a team submission, verify that other members can also explain parts they built."),

  // Whole class batch
  submissions: g("Total student repositories queued in this batch run.", "Compare with failed rows to see any private or invalid URLs."),
  classaverage: g("Mean overall score across all completed student submissions in this batch.", "Use as a cohort baseline."),
  needsreview: g("Submissions flagged as a fork, public archive match, classmate overlap, or 0% deletion churn.", "Prioritize these submissions for manual and viva review."),
  export: g("Download a CSV spreadsheet containing scores, metrics, and integrity flags for the whole batch.", "Open in Excel or Google Sheets for final grading."),

  // Repository health
  commits30days: g("Commits made in the last 30 days.", "Context only."),
  commits90days: g("Commits made in the last 90 days.", "Context only."),
  openissues: g("Open issues and pull requests on GitHub.", "Context only."),
  branches: g("Branches in the repository.", "More than one suggests branching was used."),
  pullrequests: g("Pull requests opened on GitHub.", "Pull requests show a review-based workflow."),
};

// Section-level explanations, keyed by section id.
export const SECTIONS = {
  "sec-onboarding": g("A 30-second briefing of what the student built: purpose, stack, entry files, folder roles, and how to run it.", "Read this first to get oriented on an unfamiliar repository."),
  "sec-chat": g("2-stage offline code search & Q&A: fast all-MiniLM-L6-v2 vector retrieval + EmbeddingGemma 2 (q4) code re-scoring + static scan facts, with optional local AI prose.", "Ask about validation, error handling, flow, or concepts; the top matching snippet opens automatically."),
  "sec-overview": g("The overall grade and a score for every category, weighted by the rubric you chose.", "Open any category below for the evidence behind its score."),
  "sec-authorship": g("Who wrote the code and when, taken from the git history. Parity is measured on source code, so editing a README does not count as equal work.", "Look for balanced contributions and steady activity."),
  "sec-churn": g("Compares lines added with lines deleted. Genuine development involves mistakes and rewrites, so some deletion is expected.", "A history with almost no deletions suggests code was pasted in whole."),
  "sec-granularity": g("Looks at how large each commit is. Good practice is many small, logical commits instead of one large upload.", "Watch for a single commit holding most of the project."),
  "sec-provenance": g("Where the repository came from: whether it is a GitHub fork or was generated from a template.", "A fork shows the student began from another person's finished project."),
  "sec-archive": g("Checks each source file against Software Heritage, a public archive of over 250 million repositories. Edited files are traced with GitHub code search.", "A match is a lead to investigate, not proof of copying."),
  "sec-originality": g("Separates the student's own code from scaffolding, libraries and generated files, and compares against other submissions in this tool.", "Overlap between classmates deserves a manual comparison."),
  "sec-viva": g("Project-level viva questions on system purpose, architecture, workflow, stack choices, failure handling, and ownership, plus optional git-blame code checks.", "Use Project viva questions first; expand Code-level drill-down only to verify authorship."),
  "sec-gemini": g("Viva questions written by Google Gemini from this repository's source code, with verified counts (endpoints, classes, libraries) from the analyzer as the answer key. Uses your own API key from Google AI Studio.", "Read every question and answer before using it; AI output can be wrong."),
  "sec-quality": g("Function size, branching, nesting and duplicated code across the student's source files.", "High complexity and long functions are harder to test and maintain."),
  "sec-robustness": g("Patterns that compile but fail in practice: swallowed errors, injection risks, debug leftovers and oversized units.", "Fix high-severity findings first."),
  "sec-testing": g("Whether tests exist and how much they contain. Tests are detected but not executed.", "Check the number of test cases and assertions, not just the folder size."),
  "sec-security": g("Scans for committed credentials and for dependencies with known vulnerabilities.", "Rotate any real secret that was committed."),
  "sec-dependencies": g("Health of declared packages: outdated, deprecated and unpinned.", "Only applies when the project declares dependencies."),
  "sec-architecture": g("How the code is organised: imports between files, circular dependencies, folder layout, README quality and project completeness.", "Checks that do not apply to the project are marked not applicable."),
  "sec-hygiene": g("Maintenance markers, naming consistency, and unused code including unused imports.", "Many unused imports and functions suggest copied template code."),
  "sec-repository": g("GitHub metadata: license, CI, activity, branches and pull requests.", "Context for the project's maintenance."),
};

// Score categories, shown beside each score bar.
export const CATEGORIES = {
  maintainability: g("Combines function length and branching into one 0-100 index.", "Higher is better."),
  complexity: g("How many independent paths run through typical functions.", "Lower complexity scores higher."),
  documentation: g("Share of lines that are comments.", "About 15% scores full marks."),
  duplication: g("Share of code lines repeated elsewhere in the project.", "Below 5% is good."),
  structure: g("Function length and nesting depth.", "Short, flat functions score higher."),
  testing: g("Test size, number of test cases and assertions per case.", "Tests with assertions score higher."),
  security: g("Committed secrets and vulnerable dependencies.", "Any real secret lowers the score sharply."),
  dependencies: g("Outdated, deprecated and unpinned packages.", "Not scored when the project declares none."),
  hygiene: g("TODO markers, naming consistency, short names and unused code.", "Higher is cleaner."),
  robustness: g("Error handling, injection risks, debug leftovers and oversized units.", "Fewer findings scores higher."),
  architecture: g("Circular imports, README quality, completeness checks and folder layout.", "Checks that do not apply are not counted."),
  originality: g("Student-written share of the code, overlap with other submissions, and public-archive matches.", "Higher means more clearly the student's own work."),
  authorship: g("Spread of commits over time, message quality, balance between team members and committed artifacts.", "Steady, balanced work scores higher."),
  churn: g("Deletion rate and how many commits revise earlier work.", "A normal amount of rewriting scores higher."),
  granularity: g("Share of small focused commits and presence of one huge commit.", "Many small commits score higher."),
  provenance: g("Whether the repository is a fork or was generated from a template.", "An independent repository scores 100."),
  health: g("License, CI, README and recent activity.", "Context for maintenance."),
};

export const normalizeKey = (label) => String(label || "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const lookupMetric = (label) => METRICS[normalizeKey(label)] || null;
