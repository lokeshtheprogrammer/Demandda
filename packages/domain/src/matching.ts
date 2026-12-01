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

export type OpportunityScoreInput = {
  evidenceCoverage: number;
  freshness: number;
  commercialFit: number;
  feasibility: Feasibility;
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
  return Math.round(
    (input.evidenceCoverage * 0.45 +
      input.freshness * 0.2 +
      input.commercialFit * 0.35) *
      100,
  );
}
