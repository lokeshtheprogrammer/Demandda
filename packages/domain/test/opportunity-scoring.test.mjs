import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assessOpportunity,
  commercialFit,
  explainRescore,
  freshnessScore,
} from "../dist/opportunity-scoring.js";

const now = new Date("2026-12-10T00:00:00Z");
const daysAgo = (days) =>
  new Date(now.getTime() - days * 86_400_000).toISOString();

const context = (overrides = {}) => ({
  signal: {
    title: "NRI tax filing support",
    summary: "Clients need capital gains filing help",
    observedAt: daysAgo(5),
  },
  target: {
    kind: "OFFERING",
    name: "NRI tax filing",
    category: "tax",
    description: "Capital gains filing support for clients",
    isActive: true,
  },
  evidenceCount: 3,
  scoring: { evidenceBps: 4500, freshnessBps: 2000, commercialBps: 3500 },
  ...overrides,
});

test("freshness is full within 30 days, zero after a year, linear between", () => {
  assert.equal(freshnessScore(daysAgo(10), now), 1);
  assert.equal(freshnessScore(daysAgo(400), now), 0);
  const mid = freshnessScore(daysAgo(197.5), now);
  assert.ok(Math.abs(mid - 0.5) < 1e-9);
  assert.equal(freshnessScore("not a date", now), 0);
});

test("commercial fit is the share of signal words found in the target text", () => {
  assert.equal(commercialFit("", "anything"), 0);
  assert.equal(commercialFit("filing help", "filing support"), 0.5);
  assert.equal(commercialFit("Filing HELP", "help filing"), 1);
});

test("a verified, active target produces a weighted fit score", () => {
  const result = assessOpportunity(context(), null, now);
  assert.equal(result.feasibility.status, "FEASIBLE");
  assert.equal(result.inputs.evidenceCoverage, 1);
  assert.equal(result.inputs.freshness, 1);
  assert.equal(typeof result.fitScore, "number");
  assert.ok(result.fitScore >= 0 && result.fitScore <= 100);
  assert.deepEqual(
    result.requirements.map((r) => r.key),
    ["offering.active"],
  );
});

test("an inactive target or insufficient capacity yields no score", () => {
  const inactive = assessOpportunity(
    context({ target: { ...context().target, isActive: false } }),
    null,
    now,
  );
  assert.equal(inactive.feasibility.status, "INFEASIBLE");
  assert.equal(inactive.fitScore, null);

  const short = assessOpportunity(context(), "INSUFFICIENT", now);
  assert.equal(short.feasibility.status, "INFEASIBLE");
  assert.equal(short.fitScore, null);

  const unverified = assessOpportunity(context(), "UNVERIFIED", now);
  assert.equal(unverified.feasibility.status, "UNKNOWN");
  assert.equal(unverified.fitScore, null);
});

test("a capability target is judged by its own active flag", () => {
  const result = assessOpportunity(
    context({ target: { ...context().target, kind: "CAPABILITY" } }),
    null,
    now,
  );
  assert.deepEqual(
    result.requirements.map((r) => r.key),
    ["capability.active"],
  );
});

const scored = (overrides = {}) => ({
  fitScore: 70,
  feasibilityStatus: "FEASIBLE",
  capacityState: "NOT_REQUESTED",
  inputs: { evidenceCoverage: 1, freshness: 1, commercialFit: 0.4 },
  ...overrides,
});

test("an unchanged, non-stale match records nothing", () => {
  const outcome = explainRescore(scored(), scored(), []);
  assert.deepEqual(outcome, { changed: false, reasons: [] });
});

test("stale reasons always record a revision, sorted and deduplicated", () => {
  const outcome = explainRescore(scored(), scored(), [
    "SIGNAL_REVISED",
    "ECONOMICS_CHANGED",
    "SIGNAL_REVISED",
  ]);
  assert.equal(outcome.changed, true);
  assert.deepEqual(outcome.reasons, ["ECONOMICS_CHANGED", "SIGNAL_REVISED"]);
});

test("time-based freshness decay is explained when no input changed", () => {
  const next = scored({
    fitScore: 64,
    inputs: { evidenceCoverage: 1, freshness: 0.7, commercialFit: 0.4 },
  });
  const outcome = explainRescore(scored(), next, []);
  assert.deepEqual(outcome, { changed: true, reasons: ["FRESHNESS_DECAY"] });
});

test("a feasibility or capacity change without a stale reason is still explained", () => {
  const next = scored({
    fitScore: null,
    feasibilityStatus: "UNKNOWN",
    capacityState: "UNVERIFIED",
  });
  const outcome = explainRescore(scored(), next, []);
  assert.equal(outcome.changed, true);
  assert.deepEqual(outcome.reasons, [
    "CAPACITY_CHANGED",
    "FEASIBILITY_CHANGED",
  ]);
});

test("a previous assessment with missing inputs is treated as changed", () => {
  const outcome = explainRescore(scored({ inputs: {} }), scored(), []);
  assert.equal(outcome.changed, true);
  assert.deepEqual(outcome.reasons, ["INPUTS_CHANGED"]);
});
