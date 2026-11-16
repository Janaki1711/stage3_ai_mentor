// Grading rubrics: the teacher decides how much each category is worth, so the
// same analysis can be graded differently per assignment.

// Every category the scorer can produce, with its default weight.
const CATEGORY_LABELS = {
  maintainability: "Maintainability",
  complexity: "Complexity",
  documentation: "Documentation",
  duplication: "Duplication",
  structure: "Structure",
  testing: "Testing",
  security: "Security",
  dependencies: "Dependencies",
  hygiene: "Code Hygiene",
  robustness: "Robustness",
  architecture: "Architecture",
  originality: "Originality",
  authorship: "Authorship & Effort",
  churn: "Code Churn",
  granularity: "Commit Granularity",
  provenance: "Provenance",
  health: "Repository Health",
};

const DEFAULT_WEIGHTS = {
  maintainability: 7,
  complexity: 8,
  documentation: 4,
  duplication: 5,
  structure: 6,
  testing: 10,
  security: 7,
  dependencies: 3,
  hygiene: 3,
  robustness: 8,
  architecture: 7,
  originality: 9,
  authorship: 8,
  churn: 6,
  granularity: 6,
  provenance: 4,
  health: 3,
};

const BUILT_IN = [
  {
    id: "default",
    name: "Balanced (default)",
    description: "Even coverage of quality, process and originality.",
    weights: DEFAULT_WEIGHTS,
    builtIn: true,
  },
  {
    id: "academic-integrity",
    name: "Academic integrity focus",
    description: "Weighted towards originality, provenance and authorship evidence.",
    weights: {
      ...DEFAULT_WEIGHTS,
      originality: 20,
      provenance: 12,
      authorship: 15,
      churn: 12,
      granularity: 10,
      testing: 6,
      complexity: 4,
      maintainability: 4,
      documentation: 2,
      duplication: 4,
      structure: 3,
      security: 3,
      dependencies: 1,
      hygiene: 1,
      robustness: 2,
      architecture: 1,
      health: 0,
    },
  },
  {
    id: "engineering-practice",
    name: "Software engineering practice",
    description: "Weighted towards testing, git workflow and code structure.",
    weights: {
      ...DEFAULT_WEIGHTS,
      testing: 25,
      granularity: 15,
      churn: 10,
      architecture: 12,
      structure: 10,
      robustness: 8,
      complexity: 6,
      maintainability: 5,
      documentation: 4,
      originality: 3,
      authorship: 2,
      duplication: 0,
      security: 0,
      dependencies: 0,
      hygiene: 0,
      provenance: 0,
      health: 0,
    },
  },
];

function normalizeWeights(input) {
  const weights = {};
  for (const key of Object.keys(CATEGORY_LABELS)) {
    const raw = Number(input && input[key]);
    weights[key] = Number.isFinite(raw) && raw >= 0 ? Math.min(100, raw) : 0;
  }
  return weights;
}

function totalWeight(weights) {
  return Object.values(weights).reduce((s, n) => s + n, 0);
}

function validateRubric({ name, weights }) {
  if (!name || !String(name).trim()) return { ok: false, error: "A rubric needs a name." };
  const normalized = normalizeWeights(weights);
  if (totalWeight(normalized) <= 0) return { ok: false, error: "At least one category must have a weight above zero." };
  return { ok: true, name: String(name).trim().slice(0, 80), weights: normalized };
}

module.exports = { CATEGORY_LABELS, DEFAULT_WEIGHTS, BUILT_IN, normalizeWeights, validateRubric, totalWeight };
