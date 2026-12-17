import {
  capacityRequirement,
  evaluateFeasibility,
  scoreOpportunity,
  type CapacityState,
  type Feasibility,
  type FeasibilityResult,
  type Requirement,
} from "./matching.js";

/**
 * Opportunity scoring shared by the API (a member's create or re-score) and the
 * worker (background re-scoring). Both callers must produce identical results
 * from the same facts, so the formulas live only here.
 */

export type ScoringContext = {
  signal: { title: string; summary: string; observedAt: string };
  target: {
    kind: "OFFERING" | "CAPABILITY";
    name: string;
    category: string;
    description: string;
    isActive: boolean;
  };
  evidenceCount: number;
  scoring: { evidenceBps: number; freshnessBps: number; commercialBps: number };
};

export type ScoreInputs = {
  evidenceCoverage: number;
  freshness: number;
  commercialFit: number;
};

export type Assessment = {
  requirements: Requirement[];
  feasibility: FeasibilityResult;
  inputs: ScoreInputs;
  fitScore: number | null;
};

const DAY_MS = 86_400_000;
const FULL_FRESHNESS_DAYS = 30;
const ZERO_FRESHNESS_DAYS = 365;
const FULL_EVIDENCE_RECORDS = 3;

function clamp01(value: number) {
  return Math.min(1, Math.max(0, value));
}

/** Full credit within 30 days, none after a year, linear between. */
export function freshnessScore(observedAt: string, now: Date): number {
  const ageDays = (now.getTime() - Date.parse(observedAt)) / DAY_MS;
  if (!Number.isFinite(ageDays)) return 0;
  if (ageDays <= FULL_FRESHNESS_DAYS) return 1;
  if (ageDays >= ZERO_FRESHNESS_DAYS) return 0;
  return clamp01(
    1 -
      (ageDays - FULL_FRESHNESS_DAYS) /
        (ZERO_FRESHNESS_DAYS - FULL_FRESHNESS_DAYS),
  );
}

/**
 * Share of distinct signal words (four or more letters or digits) that also
 * appear in the offering or capability text.
 */
export function commercialFit(signalText: string, targetText: string): number {
  const words = (text: string) =>
    new Set(text.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []);
  const signal = words(signalText);
  if (signal.size === 0) return 0;
  const target = words(targetText);
  let shared = 0;
  for (const word of signal) if (target.has(word)) shared++;
  return shared / signal.size;
}

/** Feasibility and fit for one signal and target, from the stored facts. */
export function assessOpportunity(
  context: ScoringContext,
  capacityState: CapacityState | null,
  now: Date,
): Assessment {
  const requirements: Requirement[] = [
    {
      key:
        context.target.kind === "OFFERING"
          ? "offering.active"
          : "capability.active",
      required: true,
      state: "VERIFIED",
      satisfied: context.target.isActive,
    },
  ];
  if (capacityState !== null) {
    requirements.push(capacityRequirement(capacityState));
  }
  const feasibility = evaluateFeasibility(requirements);
  const inputs: ScoreInputs = {
    evidenceCoverage: clamp01(context.evidenceCount / FULL_EVIDENCE_RECORDS),
    freshness: freshnessScore(context.signal.observedAt, now),
    commercialFit: commercialFit(
      `${context.signal.title} ${context.signal.summary}`,
      `${context.target.name} ${context.target.category} ${context.target.description}`,
    ),
  };
  const fitScore = scoreOpportunity({
    ...inputs,
    feasibility: feasibility.status,
    weights: {
      evidence: context.scoring.evidenceBps,
      freshness: context.scoring.freshnessBps,
      commercial: context.scoring.commercialBps,
    },
  });
  return { requirements, feasibility, inputs, fitScore };
}

/** The parts of a stored or freshly computed assessment that a re-score compares. */
export type ScoredState = {
  fitScore: number | null;
  feasibilityStatus: Feasibility;
  capacityState: CapacityState;
  inputs: Partial<ScoreInputs>;
};

export type RescoreOutcome = { changed: boolean; reasons: string[] };

const INPUT_EPSILON = 1e-9;
const INPUT_KEYS = ["evidenceCoverage", "freshness", "commercialFit"] as const;

/**
 * Decides whether a background re-score should append a revision, and why.
 * Stale reasons reported by the database always record a revision. Without
 * one, a revision is recorded only when the computed result moved, and the
 * cause is named so the history explains every change.
 */
export function explainRescore(
  previous: ScoredState,
  next: ScoredState,
  staleReasons: readonly string[],
): RescoreOutcome {
  const reasons = new Set(staleReasons);

  const differs = (key: (typeof INPUT_KEYS)[number]) => {
    const before = previous.inputs[key];
    const after = next.inputs[key];
    if (typeof before !== "number" || typeof after !== "number") return true;
    return Math.abs(before - after) > INPUT_EPSILON;
  };
  const changedInputs = INPUT_KEYS.filter(differs);

  if (reasons.size === 0) {
    if (changedInputs.length === 1 && changedInputs[0] === "freshness") {
      reasons.add("FRESHNESS_DECAY");
    } else if (changedInputs.length > 0) {
      reasons.add("INPUTS_CHANGED");
    }
    if (previous.capacityState !== next.capacityState) {
      reasons.add("CAPACITY_CHANGED");
    }
    if (previous.feasibilityStatus !== next.feasibilityStatus) {
      reasons.add("FEASIBILITY_CHANGED");
    }
    if (reasons.size === 0 && previous.fitScore !== next.fitScore) {
      reasons.add("SCORE_CHANGED");
    }
  }

  const sorted = [...reasons].sort();
  return { changed: sorted.length > 0, reasons: sorted };
}
