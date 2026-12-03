export type FactState = "VERIFIED" | "DECLARED" | "UNKNOWN" | "CONFLICTED";
export type Feasibility = "FEASIBLE" | "INFEASIBLE" | "UNKNOWN";

export type Requirement = {
  key: string;
  required: boolean;
  state: FactState;
  satisfied: boolean | null;
};
export type FeasibilityResult = { status: Feasibility; reasons: string[] };

/** Deterministic gate: no score can turn missing or conflicted facts into feasibility. */
export function evaluateFeasibility(
  requirements: Requirement[],
): FeasibilityResult {
  const reasons: string[] = [];
  for (const item of requirements) {
    if (!item.required) continue;
    if (item.state === "CONFLICTED" || item.satisfied === false)
      reasons.push(`${item.key}: blocked`);
    else if (item.state !== "VERIFIED" || item.satisfied === null)
      reasons.push(`${item.key}: unverified`);
  }
  if (reasons.some((reason) => reason.endsWith(": blocked")))
    return { status: "INFEASIBLE", reasons };
  return reasons.length
    ? { status: "UNKNOWN", reasons }
    : { status: "FEASIBLE", reasons: [] };
}

export type OpportunityWeights = {
  evidence: number;
  freshness: number;
  commercial: number;
};
/** Basis points; non-negative integers that sum to 10000. */
export const defaultOpportunityWeights: OpportunityWeights = {
  evidence: 4500,
  freshness: 2000,
  commercial: 3500,
};

export type OpportunityScoreInput = {
  evidenceCoverage: number;
  freshness: number;
  commercialFit: number;
  feasibility: Feasibility;
  weights?: OpportunityWeights;
};
export function scoreOpportunity(input: OpportunityScoreInput): number | null {
  if (input.feasibility !== "FEASIBLE") return null;
  for (const value of [
    input.evidenceCoverage,
    input.freshness,
    input.commercialFit,
  ]) {
    if (!Number.isFinite(value) || value < 0 || value > 1)
      throw new RangeError("Score inputs must be between zero and one");
  }
  if (!input.weights)
    return Math.round(
      (input.evidenceCoverage * 0.45 +
        input.freshness * 0.2 +
        input.commercialFit * 0.35) *
        100,
    );
  const { evidence, freshness, commercial } = input.weights;
  for (const value of [evidence, freshness, commercial]) {
    if (!Number.isInteger(value) || value < 0)
      throw new RangeError("Weights must be non-negative integer basis points");
  }
  if (evidence + freshness + commercial !== 10000)
    throw new RangeError("Weights must sum to 10000 basis points");
  return Math.round(
    (input.evidenceCoverage * evidence +
      input.freshness * freshness +
      input.commercialFit * commercial) /
      100,
  );
}
