import assert from "node:assert/strict";
import test from "node:test";
import {
  cosineSimilarity,
  embeddingDimension,
  hashedEmbedding,
  toPgVector,
} from "../dist/embedding.js";
import {
  capacityRequirement,
  evaluateFeasibility,
  scoreOpportunity,
} from "../dist/matching.js";

test("hashed embeddings are deterministic, sized and unit length", () => {
  const first = hashedEmbedding(
    "Commercial cleaning for offices and warehouses",
  );
  const second = hashedEmbedding(
    "Commercial cleaning for offices and warehouses",
  );
  assert.equal(first.length, embeddingDimension);
  assert.deepEqual(first, second);
  const norm = Math.sqrt(first.reduce((sum, value) => sum + value * value, 0));
  assert.ok(Math.abs(norm - 1) < 1e-4, `norm ${norm}`);
});

test("related text is closer than unrelated text", () => {
  const query = hashedEmbedding("office cleaning contract");
  const related = hashedEmbedding(
    "We provide office cleaning on a weekly contract",
  );
  const unrelated = hashedEmbedding("Wholesale tulip bulbs shipped in spring");
  assert.ok(
    cosineSimilarity(query, related) > cosineSimilarity(query, unrelated),
  );
});

test("text without tokens has no embedding and vectors serialise for pgvector", () => {
  assert.equal(hashedEmbedding("  !! -- ?? "), null);
  assert.equal(hashedEmbedding(""), null);
  assert.equal(toPgVector([0.5, -0.25, 0]), "[0.5,-0.25,0]");
  assert.throws(() => toPgVector([Number.NaN]), RangeError);
  assert.throws(() => hashedEmbedding("text", 3), RangeError);
});

test("capacity gate: only verified sufficient capacity keeps a match feasible", () => {
  const active = {
    key: "offering.active",
    required: true,
    state: "VERIFIED",
    satisfied: true,
  };
  const outcome = (state) =>
    evaluateFeasibility([active, capacityRequirement(state)]);
  assert.deepEqual(outcome("FEASIBLE"), { status: "FEASIBLE", reasons: [] });
  assert.deepEqual(outcome("INSUFFICIENT"), {
    status: "INFEASIBLE",
    reasons: ["capacity.window: blocked"],
  });
  assert.equal(outcome("UNVERIFIED").status, "UNKNOWN");
  assert.equal(outcome("UNKNOWN_QUANTITY").status, "UNKNOWN");
  assert.equal(outcome("NO_CAPACITY").status, "UNKNOWN");
  assert.deepEqual(outcome("NOT_REQUESTED"), {
    status: "FEASIBLE",
    reasons: [],
  });
  assert.throws(() => capacityRequirement("SOMETHING_ELSE"), RangeError);
});

test("a capacity-blocked match never receives a score", () => {
  const feasibility = evaluateFeasibility([
    capacityRequirement("INSUFFICIENT"),
  ]);
  assert.equal(
    scoreOpportunity({
      evidenceCoverage: 1,
      freshness: 1,
      commercialFit: 1,
      feasibility: feasibility.status,
    }),
    null,
  );
});
