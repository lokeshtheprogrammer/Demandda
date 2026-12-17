import { test } from "node:test";
import assert from "node:assert/strict";
import {
  agentTools,
  approvalPayloadHash,
  executeTool,
  recommendPrice,
} from "../dist/agent-tools.js";

const now = new Date("2026-12-10T00:00:00Z");

const context = (overrides = {}) => ({
  goal: {
    title: "Grow NRI filing clients",
    objective: "Find and prioritise NRI tax demand",
  },
  workspace: { name: "Acme Advisors", currency: "INR" },
  offerings: [
    {
      id: "o1",
      name: "NRI tax filing",
      category: "tax",
      description: "Capital gains returns",
      isActive: true,
      priceMinMicro: "1000000000",
      priceMaxMicro: "3000000000",
      currency: "INR",
    },
  ],
  economics: {
    currency: "INR",
    unitCostMicro: "800000000",
    fixedCostMicro: "0",
    targetMarginBps: 2000,
  },
  discovered: [
    {
      id: "d1",
      title: "Hotel group in Dubai needs NRI tax returns",
      excerpt: "Capital gains filing for staff",
      url: "https://crm.example.com/1",
      publishedAt: "2026-12-08T00:00:00.000Z",
      demandCategory: "DEMAND_TREND",
      industry: "FINANCE_TAX",
      geography: ["AE"],
      confidenceBps: 7000,
      matches: [
        {
          targetKind: "OFFERING",
          targetId: "o1",
          name: "NRI tax filing",
          fitScore: 62,
        },
      ],
    },
    {
      id: "d2",
      title: "Ceramic planter tender for hotel lobbies",
      excerpt: "Bids invited",
      url: "https://tenders.example.gov/2",
      publishedAt: "2026-12-07T00:00:00.000Z",
      demandCategory: "TENDER",
      industry: "HOSPITALITY",
      geography: ["IN"],
      confidenceBps: 6500,
      matches: [],
    },
  ],
  opportunities: [
    {
      matchId: "m1",
      signalTitle: "Hotel group in Dubai needs NRI tax returns",
      targetKind: "OFFERING",
      targetId: "o1",
      targetName: "NRI tax filing",
      fitScore: 62,
      feasibility: "FEASIBLE",
      observedAt: "2026-12-08T00:00:00.000Z",
      lastDecision: null,
    },
    {
      matchId: "m2",
      signalTitle: "Old enquiry",
      targetKind: "OFFERING",
      targetId: "o1",
      targetName: "NRI tax filing",
      fitScore: 80,
      feasibility: "FEASIBLE",
      observedAt: "2026-01-01T00:00:00.000Z",
      lastDecision: "REJECT",
    },
    {
      matchId: "m3",
      signalTitle: "Unverified",
      targetKind: "OFFERING",
      targetId: "o1",
      targetName: "NRI tax filing",
      fitScore: null,
      feasibility: "UNKNOWN",
      observedAt: "2026-12-09T00:00:00.000Z",
      lastDecision: null,
    },
  ],
  ...overrides,
});

test("every tool has a risk class, and only external-effect tools need approval", () => {
  for (const tool of Object.values(agentTools)) {
    assert.ok(
      ["READ", "INTERNAL_WRITE", "EXTERNAL_EFFECT"].includes(tool.riskClass),
      tool.key,
    );
    assert.equal(
      tool.riskClass === "EXTERNAL_EFFECT",
      tool.approvalCategory !== null,
      tool.key,
    );
  }
  assert.equal(agentTools["outreach.send"].approvalCategory, "SEND_OUTREACH");
  assert.equal(
    agentTools["offerings.publish"].approvalCategory,
    "PUBLISH_OFFERING",
  );
  assert.equal(
    agentTools["commitments.make"].approvalCategory,
    "FINANCIAL_COMMITMENT",
  );
  assert.equal(
    agentTools["external.update"].approvalCategory,
    "EXTERNAL_SYSTEM",
  );
  assert.equal(agentTools["data.share"].approvalCategory, "SHARE_CONFIDENTIAL");
  assert.equal(
    agentTools["contracts.accept"].approvalCategory,
    "ACCEPT_CONTRACT",
  );
});

test("research ranks new discovered demand by confidence with its best match", () => {
  const result = executeTool("opportunities.research", context(), {}, now);
  assert.equal(result.status, "DONE");
  assert.equal(result.output.items[0].id, "d1");
  assert.equal(result.output.items[0].bestMatch.name, "NRI tax filing");
  assert.equal(result.output.items[1].bestMatch, null);
});

test("demand analysis counts categories, industries and geographies", () => {
  const { output } = executeTool("demand.analyze", context(), {}, now);
  assert.deepEqual(output.byCategory, { DEMAND_TREND: 1, TENDER: 1 });
  assert.deepEqual(output.byGeography, { AE: 1, IN: 1 });
  assert.equal(output.averageConfidenceBps, 6750);
  assert.equal(output.unmatchedCount, 1);
});

test("prioritisation skips rejected and unscored matches", () => {
  const { output } = executeTool(
    "opportunities.prioritize",
    context(),
    {},
    now,
  );
  assert.deepEqual(
    output.ranked.map((r) => r.matchId),
    ["m1"],
  );
  assert.equal(output.excluded.rejected, 1);
  assert.equal(output.excluded.unscored, 1);
});

test("pricing uses exact micro-unit arithmetic and the target margin", () => {
  assert.deepEqual(
    recommendPrice({ unitCostMicro: "800000000", targetMarginBps: 2000 }),
    {
      ok: true,
      priceMicro: "1000000000",
    },
  );
  assert.deepEqual(
    recommendPrice({ unitCostMicro: "1", targetMarginBps: 3333 }),
    { ok: true, priceMicro: "2" },
  );
  assert.deepEqual(
    recommendPrice({ unitCostMicro: null, targetMarginBps: 2000 }),
    { ok: false, reason: "UNIT_COST_UNKNOWN" },
  );
  assert.deepEqual(
    recommendPrice({ unitCostMicro: "100", targetMarginBps: 10000 }),
    { ok: false, reason: "MARGIN_INVALID" },
  );

  const result = executeTool("pricing.recommend", context(), {}, now);
  assert.equal(result.artifact.kind, "PRICING_RECOMMENDATION");
  assert.equal(result.artifact.content.recommendedPriceMicro, "1000000000");
  assert.equal(result.artifact.content.withinCurrentRange, true);

  const unknown = executeTool(
    "pricing.recommend",
    context({ economics: null }),
    {},
    now,
  );
  assert.equal(unknown.status, "DONE");
  assert.equal(unknown.artifact, undefined);
  assert.equal(unknown.output.reason, "ECONOMICS_NOT_RECORDED");
});

test("an offering draft is proposed for demand no offering covers", () => {
  const result = executeTool("offerings.draft", context(), {}, now);
  assert.equal(result.artifact.kind, "OFFERING_DRAFT");
  assert.equal(result.artifact.content.sourceDiscoveredId, "d2");
  assert.match(result.artifact.content.offering.name, /planter/i);
  assert.equal(result.artifact.content.offering.currency, "INR");
  const covered = executeTool(
    "offerings.draft",
    context({ discovered: [context().discovered[0]] }),
    {},
    now,
  );
  assert.equal(covered.status, "SKIPPED");
});

test("proposal and outreach drafts are templates for the top opportunity, with an opt-out", () => {
  const proposal = executeTool("proposals.draft", context(), {}, now);
  assert.equal(proposal.artifact.kind, "PROPOSAL_DRAFT");
  assert.match(
    proposal.artifact.content.sections.map((s) => s.body).join(" "),
    /NRI tax filing/,
  );
  assert.equal(proposal.artifact.content.generatedBy, "TEMPLATE");

  const outreach = executeTool("outreach.draft", context(), {}, now);
  assert.equal(outreach.artifact.kind, "OUTREACH_DRAFT");
  assert.ok(outreach.artifact.content.body.length <= 1200);
  assert.match(outreach.artifact.content.body, /\{unsubscribe_link\}/);
  assert.equal(outreach.artifact.content.recipient, null);
});

test("re-scoring is requested as an effect, and reports summarise analysis and priorities", () => {
  assert.equal(
    executeTool("opportunities.rescore", context(), {}, now).effect,
    "REQUEST_RESCORE",
  );
  const report = executeTool("reports.generate", context(), {}, now);
  assert.equal(report.artifact.kind, "REPORT");
  assert.match(report.artifact.content.markdown, /Grow NRI filing clients/);
  assert.match(report.artifact.content.markdown, /NRI tax filing/);
});

test("external-effect tools never act: they return an approval request bound to a hash", () => {
  const drafted = {
    OUTREACH_DRAFT: {
      artifactId: "a1",
      content: { subject: "Hello", body: "Text {unsubscribe_link}" },
    },
  };
  const send = executeTool("outreach.send", context(), drafted, now);
  assert.equal(send.status, "AWAITING_APPROVAL");
  assert.equal(send.approval.category, "SEND_OUTREACH");
  assert.equal(send.approval.payload.artifactId, "a1");
  assert.match(approvalPayloadHash(send.approval.payload), /^[0-9a-f]{64}$/);
  assert.equal(
    approvalPayloadHash({ b: 1, a: [2, { d: 3, c: 4 }] }),
    approvalPayloadHash({ a: [2, { c: 4, d: 3 }], b: 1 }),
  );

  assert.equal(
    executeTool("outreach.send", context(), {}, now).status,
    "SKIPPED",
  );
  assert.equal(
    executeTool("offerings.publish", context(), {}, now).status,
    "SKIPPED",
  );

  const contract = executeTool("contracts.accept", context(), {}, now);
  assert.equal(contract.status, "AWAITING_APPROVAL");
  assert.equal(contract.approval.payload.automated, false);
});

test("an unknown tool fails closed", () => {
  const result = executeTool("shell.exec", context(), {}, now);
  assert.equal(result.status, "FAILED");
  assert.equal(result.output.reason, "TOOL_NOT_REGISTERED");
});

test("the original registry tools run: signals are listed, drafts created, search skipped", () => {
  assert.equal(executeTool("signals.list", context(), {}, now).output.count, 3);
  assert.equal(
    executeTool("drafts.create", context(), {}, now).artifact.kind,
    "PROPOSAL_DRAFT",
  );
  const search = executeTool("knowledge.search", context(), {}, now);
  assert.equal(search.status, "SKIPPED");
  assert.equal(search.output.reason, "NEEDS_QUERY_PLANNER");
});

test("low-confidence demand never produces an offering draft", () => {
  const weak = { ...context().discovered[1], confidenceBps: 2800 };
  const result = executeTool(
    "offerings.draft",
    context({ discovered: [context().discovered[0], weak] }),
    {},
    now,
  );
  assert.equal(result.status, "SKIPPED");
  assert.equal(result.output.reason, "NO_CONFIDENT_UNCOVERED_DEMAND");
});
