# GitHub Code Analyzer — Issues & Explanations

This document summarizes the 8 identified issues with the GitHub Code Analyzer in plain, simple language, explaining what is happening, why it happens, and how to fix it.

---

### 1. Fork and Copied Repository Detection Not Working

* **The Issue:** Repositories that were forked or copied from existing projects are shown as independent repositories, and the header chip says `0 forks`.
* **Why it happens:**
  1. **Confusing Header Chip:** In the top header, the chip displays `0 forks`. This number comes from GitHub's `forks_count` (how many *other* people have forked this project), not whether this project was forked from someone else.
  2. **GitHub API Limitation:** The analyzer only checks GitHub's `fork` flag. GitHub only marks a repo as a fork if someone clicked the official web "Fork" button on a public repo. Repositories created via **GitHub Classroom**, **"Use this template"**, or regular **`git clone` + `git push`** are marked by GitHub as brand-new standalone repositories (`fork: false`).
  3. **Private Upstream:** If the original project is private or no GitHub token is provided, GitHub hides all fork relations.
* **How to fix:**
  * Change the header badge to say **"Fork of: [Repo Name]"** or **"Independent Repo"** instead of showing a counter.
  * Check commit authors and history against starter templates or teacher repositories so copied code is detected even if GitHub's `fork` flag is `false`.

---

### 2. Code Composition is Not Accurate

* **The Issue:** The total lines of code and file breakdown counts do not reflect the actual code written.
* **Why it happens:** The analyzer groups configuration files, documentation, and data files (like `.json`, `.yaml`, `.md`, and `.html`) together with real programming source code.
* **How to fix:** Separate files into two clear groups:
  1. **Source Code** (e.g., Python, C++, JavaScript).
  2. **Configuration & Documentation** (JSON, YAML, Markdown).

---

### 3. Public Archive Lookup (Software Heritage) Failing

* **The Issue:** The public archive lookup either finds 0 matches or fails with an error/timeout.
* **Why it happens:**
  1. **Windows Line Endings:** On Windows, files are downloaded with Windows line breaks (`\r\n`). The public Software Heritage archive stores files using Linux line breaks (`\n`). Because the line endings differ, the calculated cryptographic hash never matches the archive records.
  2. **Rate Limits:** Without an API token, the free public archive API limits requests to 120 per hour, which quickly causes timeouts or rate-limit errors.
* **How to fix:** Normalize all file contents to Linux line endings (`\n`) before calculating the hash, and cache results locally so repeated checks don't hit the rate limit.

---

### 4. MCQ / Viva Questions Focus on Syntax Lines Rather Than Architecture

* **The Issue:** The generated oral defence questions test rote memorization of argument counts or line counts instead of testing whether the student understands the architecture and logic.
* **Why it happens:** Questions are generated from simple hardcoded templates that look at numbers (e.g., *"Why does this function have 5 parameters?"* or *"Why are there 12 decision branches?"*).
* **How to fix:** Shift the questions to focus on:
  * **System Flow:** How data travels from input/API to storage.
  * **Architecture & State:** How modules interact and how state is preserved.
  * **Design Choices:** Why a specific library, algorithm, or structure was chosen.

---

### 5. Ratio of Code Languages is Wrong Compared to GitHub

* **The Issue:** Language percentages shown in the report do not match what GitHub displays (for example, a C++ project is reported as 50% C and 50% C++).
* **Why it happens:**
  1. **Line Count vs. Byte Size:** GitHub calculates language percentages using **file size in bytes** (via GitHub Linguist). This analyzer calculates percentages using **raw line counts**.
  2. **Header Files (.h) Hardcoded as C:** In the backend code, all `.h` header files are hardcoded to the "C" language. In standard C++ projects, header files frequently use `.h`. As a result, C++ header files are counted as C, incorrectly splitting a C++ project in half.
* **How to fix:** Calculate language shares by byte size to match GitHub, and classify `.h` files as C++ when found in a C++ project.

---

### 6. In-Depth Information Not Collapsible / Missing Dropdowns

* **The Issue:** Detailed tables (such as every duplicated code block, all analyzed functions, and full commit lists) are displayed fully expanded, making the page excessively long and cluttered.
* **Why it happens:** The user interface displays all data rows directly on the screen without collapsible sections or view toggles.
* **How to fix:** Put detailed breakdowns inside collapsible dropdowns or toggle buttons (e.g., *"Show duplicated code blocks (14)"*), keeping the main view clean and minimal.

---

### 7. Some Analyses Work While Others Fail or Show Empty

* **The Issue:** For projects written in languages other than JavaScript/TypeScript or Python (such as C, C++, Java, or Go), sections like Architecture Graphs and Dead Code are empty or show "n/a".
* **Why it happens:**
  1. **Architecture parser:** The import/dependency extractor only parses JavaScript and Python syntax. For C/C++ (`#include`) or Java (`import`), it returns an empty list.
  2. **Dead code analysis:** Unused export detection only supports JavaScript, TypeScript, and Python.
  3. **Dependencies:** The dependency scanner only looks for `package.json` and `requirements.txt`.
* **How to fix:** Add parser support for C/C++ (`#include`), Java (`import`), and their build files (`CMakeLists.txt`, `pom.xml`).

---

### 8. Missing Descriptions / Tooltips on Metrics

* **The Issue:** Evaluators and students see metric labels (like *Maintainability Index*, *Code Churn*, or *Cyclomatic Complexity*) without any explanation of what they mean or what constitutes a good or bad score.
* **Why it happens:** The metric cards display plain text numbers without hover tooltips or informational popups.
* **How to fix:** Add hover tooltips or an info icon (`ℹ️`) next to each metric that shows a short, plain-English explanation when hovered.
