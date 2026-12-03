import assert from "node:assert/strict";
import test from "node:test";
import { evaluateFeasibility, scoreOpportunity } from "../dist/matching.js";
import { admitRun, mayTransitionRun } from "../dist/ai-runs.js";
import {
  draftFingerprint,
  mayDispatch,
  mayTransitionDraft,
} from "../dist/engagement.js";

test("matching is deterministic and fail closed", () => {
  assert.equal(
    evaluateFeasibility([
      { key: "x", required: true, state: "CONFLICTED", satisfied: true },
    ]).status,
    "INFEASIBLE",
  );
  assert.equal(
    evaluateFeasibility([
      { key: "x", required: true, state: "VERIFIED", satisfied: null },
    ]).status,
    "UNKNOWN",
  );
  assert.equal(
    evaluateFeasibility([
      { key: "x", required: true, state: "VERIFIED", satisfied: true },
    ]).status,
    "FEASIBLE",
  );
  assert.equal(
    scoreOpportunity({
      evidenceCoverage: 1,
      freshness: 1,
      commercialFit: 1,
      feasibility: "UNKNOWN",
    }),
    null,
  );
  assert.equal(
    scoreOpportunity({
      evidenceCoverage: 1,
      freshness: 1,
      commercialFit: 1,
      feasibility: "FEASIBLE",
    }),
    100,
  );
  assert.throws(() =>
    scoreOpportunity({
      evidenceCoverage: -1,
      freshness: 1,
      commercialFit: 1,
      feasibility: "FEASIBLE",
    }),
  );
});
test("run admission is bounded", () => {
  const budget = { remainingMicro: 10n, allowedToolIds: ["safe"] };
  assert.equal(
    admitRun(
      { goalId: "", requestedToolIds: [], maxSteps: 1, maxCostMicro: 0n },
      budget,
    ).accepted,
    false,
  );
  assert.equal(
    admitRun(
      { goalId: "g", requestedToolIds: [], maxSteps: 51, maxCostMicro: 0n },
      budget,
    ).accepted,
    false,
  );
  assert.equal(
    admitRun(
      { goalId: "g", requestedToolIds: ["bad"], maxSteps: 1, maxCostMicro: 0n },
      budget,
    ).accepted,
    false,
  );
  assert.equal(
    admitRun(
      { goalId: "g", requestedToolIds: [], maxSteps: 1, maxCostMicro: 11n },
      budget,
    ).accepted,
    false,
  );
  assert.deepEqual(
    admitRun(
      {
        goalId: "g",
        requestedToolIds: ["safe"],
        maxSteps: 50,
        maxCostMicro: 10n,
      },
      budget,
    ),
    { accepted: true, reservedMicro: 10n },
  );
  assert.equal(mayTransitionRun("QUEUED", "RUNNING"), true);
  assert.equal(mayTransitionRun("SUCCEEDED", "RUNNING"), false);
});
test("approval SHA envelope detects every protected change", () => {
  const draft = {
    id: "d",
    tenantId: "t",
    revision: 1,
    destination: "to",
    payload: "body",
    costMicro: 1n,
    currency: "USD",
    policyVersion: "p",
    expiresAt: new Date("2030-01-02T00:00:00Z"),
    state: "APPROVED",
  };
  const hash = draftFingerprint(draft);
  for (const key of [
    "tenantId",
    "id",
    "revision",
    "destination",
    "payload",
    "costMicro",
    "currency",
    "policyVersion",
    "expiresAt",
  ]) {
    const changed = {
      ...draft,
      [key]:
        key === "revision"
          ? 2
          : key === "costMicro"
            ? 2n
            : key === "expiresAt"
              ? new Date("2030-01-03T00:00:00Z")
              : "changed",
    };
    assert.notEqual(draftFingerprint(changed), hash);
  }
  assert.equal(
    mayDispatch(draft, hash, new Date("2030-01-01T00:00:00Z"), true),
    true,
  );
  assert.equal(
    mayDispatch(draft, hash, new Date("2030-01-03T00:00:00Z"), true),
    false,
  );
  assert.equal(
    mayDispatch(draft, hash, new Date("2030-01-01T00:00:00Z"), false),
    false,
  );
  assert.equal(mayTransitionDraft("APPROVED", "DISPATCHED"), true);
  assert.equal(mayTransitionDraft("DISPATCHED", "DRAFT"), false);
});

test("opportunity weights are tenant-configurable and validated", () => {
  const inputs = {
    evidenceCoverage: 1,
    freshness: 0.5,
    commercialFit: 0,
    feasibility: "FEASIBLE",
  };
  assert.equal(scoreOpportunity(inputs), 55);
  assert.equal(
    scoreOpportunity({
      ...inputs,
      weights: { evidence: 10000, freshness: 0, commercial: 0 },
    }),
    100,
  );
  assert.equal(
    scoreOpportunity({
      ...inputs,
      weights: { evidence: 0, freshness: 10000, commercial: 0 },
    }),
    50,
  );
  assert.throws(() =>
    scoreOpportunity({
      ...inputs,
      weights: { evidence: 5000, freshness: 5000, commercial: 1 },
    }),
  );
  assert.throws(() =>
    scoreOpportunity({
      ...inputs,
      weights: { evidence: -1, freshness: 10001, commercial: 0 },
    }),
  );
  assert.equal(
    scoreOpportunity({
      ...inputs,
      feasibility: "INFEASIBLE",
      weights: { evidence: 10000, freshness: 0, commercial: 0 },
    }),
    null,
  );
});
