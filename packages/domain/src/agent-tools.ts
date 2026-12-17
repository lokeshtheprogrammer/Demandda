import { createHash } from "node:crypto";
import { freshnessScore } from "./opportunity-scoring.js";

/**
 * The AI employee's tools. Each tool is a pure function of the workspace
 * context the worker loads through guarded SQL, so its behaviour is
 * deterministic and testable. READ and INTERNAL_WRITE tools act inside the
 * workspace; EXTERNAL_EFFECT tools never act: they return an approval request
 * that a member must decide, bound to a hash of the exact payload.
 *
 * Drafts are produced from templates. An LLM text generator can replace the
 * templates later behind the same artifact shapes; until a provider is
 * configured, nothing leaves the workspace.
 */

export type RiskClass = "READ" | "INTERNAL_WRITE" | "EXTERNAL_EFFECT";
export type ApprovalCategory =
  | "PUBLISH_OFFERING"
  | "SEND_OUTREACH"
  | "FINANCIAL_COMMITMENT"
  | "EXTERNAL_SYSTEM"
  | "SHARE_CONFIDENTIAL"
  | "ACCEPT_CONTRACT";

export type ToolDefinition = {
  key: string;
  riskClass: RiskClass;
  approvalCategory: ApprovalCategory | null;
  description: string;
};

const tool = (
  key: string,
  riskClass: RiskClass,
  description: string,
  approvalCategory: ApprovalCategory | null = null,
): ToolDefinition => ({ key, riskClass, approvalCategory, description });

/** Mirrors public.tool_registry; the security test checks the two agree. */
export const agentTools: Record<string, ToolDefinition> = Object.fromEntries(
  [
    tool("knowledge.search", "READ", "Search workspace knowledge passages"),
    tool("signals.list", "READ", "List demand signals and matches"),
    tool(
      "drafts.create",
      "INTERNAL_WRITE",
      "Create an internal draft for review",
    ),
    tool(
      "opportunities.research",
      "READ",
      "Research discovered demand and its best matches",
    ),
    tool(
      "demand.analyze",
      "READ",
      "Analyse discovered demand by category, industry and geography",
    ),
    tool(
      "opportunities.prioritize",
      "READ",
      "Rank scored opportunities for follow-up",
    ),
    tool(
      "opportunities.rescore",
      "INTERNAL_WRITE",
      "Request a background re-score of opportunities",
    ),
    tool(
      "offerings.draft",
      "INTERNAL_WRITE",
      "Draft an offering for uncovered demand",
    ),
    tool(
      "pricing.recommend",
      "INTERNAL_WRITE",
      "Recommend a price from recorded economics",
    ),
    tool(
      "proposals.draft",
      "INTERNAL_WRITE",
      "Draft a proposal for the top opportunity",
    ),
    tool(
      "outreach.draft",
      "INTERNAL_WRITE",
      "Draft an outreach message for the top opportunity",
    ),
    tool(
      "reports.generate",
      "INTERNAL_WRITE",
      "Generate an internal demand report",
    ),
    tool(
      "offerings.publish",
      "EXTERNAL_EFFECT",
      "Publish a drafted offering",
      "PUBLISH_OFFERING",
    ),
    tool(
      "outreach.send",
      "EXTERNAL_EFFECT",
      "Send a drafted outreach message",
      "SEND_OUTREACH",
    ),
    tool(
      "commitments.make",
      "EXTERNAL_EFFECT",
      "Make a financial commitment",
      "FINANCIAL_COMMITMENT",
    ),
    tool(
      "external.update",
      "EXTERNAL_EFFECT",
      "Change an external system",
      "EXTERNAL_SYSTEM",
    ),
    tool(
      "data.share",
      "EXTERNAL_EFFECT",
      "Share confidential business or customer information",
      "SHARE_CONFIDENTIAL",
    ),
    tool(
      "contracts.accept",
      "EXTERNAL_EFFECT",
      "Accept a contract or commercial agreement",
      "ACCEPT_CONTRACT",
    ),
  ].map((definition) => [definition.key, definition]),
);

// --- Context --------------------------------------------------------------------

export type AgentContext = {
  goal: { title: string; objective: string };
  workspace: { name: string; currency: string };
  offerings: {
    id: string;
    name: string;
    category: string;
    description: string;
    isActive: boolean;
    priceMinMicro: string | null;
    priceMaxMicro: string | null;
    currency: string;
  }[];
  economics: {
    currency: string;
    unitCostMicro: string | null;
    fixedCostMicro: string | null;
    targetMarginBps: number | null;
  } | null;
  discovered: {
    id: string;
    title: string;
    excerpt: string;
    url: string;
    publishedAt: string | null;
    demandCategory: string;
    industry: string | null;
    geography: string[];
    confidenceBps: number;
    matches: {
      targetKind: string;
      targetId: string;
      name: string;
      fitScore: number;
    }[];
  }[];
  opportunities: {
    matchId: string;
    signalTitle: string;
    targetKind: string;
    targetId: string;
    targetName: string;
    fitScore: number | null;
    feasibility: string;
    observedAt: string;
    lastDecision: string | null;
  }[];
};

export type ArtifactKind =
  | "RESEARCH"
  | "ANALYSIS"
  | "PRIORITY_LIST"
  | "OFFERING_DRAFT"
  | "PRICING_RECOMMENDATION"
  | "PROPOSAL_DRAFT"
  | "OUTREACH_DRAFT"
  | "REPORT";

/** Artifacts produced earlier in the same run, by kind. */
export type Produced = Partial<
  Record<ArtifactKind, { artifactId: string; content: Record<string, unknown> }>
>;

export type ToolResult = {
  status: "DONE" | "SKIPPED" | "FAILED" | "AWAITING_APPROVAL";
  output: Record<string, unknown>;
  artifact?: {
    kind: ArtifactKind;
    title: string;
    content: Record<string, unknown>;
  };
  approval?: { category: ApprovalCategory; payload: Record<string, unknown> };
  effect?: "REQUEST_RESCORE";
};

const MATCH_COVERED_FIT = 40;
// Only reasonably confident demand is worth a new offering draft.
const MIN_GAP_CONFIDENCE_BPS = 5000;
const TOP = 10;

function clip(text: string, max: number) {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function bestMatch(item: AgentContext["discovered"][number]) {
  return [...item.matches].sort((a, b) => b.fitScore - a.fitScore)[0] ?? null;
}

function newestFirst(items: AgentContext["discovered"]) {
  return [...items].sort(
    (a, b) => b.confidenceBps - a.confidenceBps || a.id.localeCompare(b.id),
  );
}

function ranked(context: AgentContext, now: Date) {
  const usable = context.opportunities.filter(
    (o) =>
      o.lastDecision !== "REJECT" &&
      o.fitScore !== null &&
      o.feasibility === "FEASIBLE",
  );
  return usable
    .map((o) => ({
      ...o,
      priority: Math.round(
        (o.fitScore ?? 0) * (0.7 + 0.3 * freshnessScore(o.observedAt, now)),
      ),
    }))
    .sort(
      (a, b) => b.priority - a.priority || a.matchId.localeCompare(b.matchId),
    );
}

/** Price that meets the target margin on unit cost, rounded up to keep the margin. */
export function recommendPrice(input: {
  unitCostMicro: string | null;
  targetMarginBps: number | null;
}): { ok: true; priceMicro: string } | { ok: false; reason: string } {
  if (!input.unitCostMicro || !/^\d{1,16}$/.test(input.unitCostMicro)) {
    return { ok: false, reason: "UNIT_COST_UNKNOWN" };
  }
  const margin = input.targetMarginBps;
  if (
    margin === null ||
    !Number.isInteger(margin) ||
    margin < 0 ||
    margin >= 10_000
  ) {
    return { ok: false, reason: "MARGIN_INVALID" };
  }
  const cost = BigInt(input.unitCostMicro);
  const denominator = BigInt(10_000 - margin);
  const numerator = cost * 10_000n;
  const price = (numerator + denominator - 1n) / denominator;
  return { ok: true, priceMicro: price.toString() };
}

function formatMoney(micro: string, currency: string) {
  const whole = BigInt(micro) / 1_000_000n;
  const fraction = (BigInt(micro) % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .slice(0, 2);
  return `${currency} ${whole.toString()}.${fraction}`;
}

function slug(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

// --- Tools ---------------------------------------------------------------------

type Implementation = (
  context: AgentContext,
  produced: Produced,
  now: Date,
) => ToolResult;

const implementations: Record<string, Implementation> = {
  "opportunities.research": (context) => {
    const items = newestFirst(context.discovered)
      .slice(0, TOP)
      .map((item) => ({
        id: item.id,
        title: item.title,
        confidenceBps: item.confidenceBps,
        demandCategory: item.demandCategory,
        url: item.url,
        bestMatch: bestMatch(item),
      }));
    return {
      status: "DONE",
      output: { count: items.length, items },
      artifact: items.length
        ? {
            kind: "RESEARCH",
            title: `Research: ${items.length} discovered item(s)`,
            content: { items },
          }
        : undefined,
    };
  },

  "demand.analyze": (context) => {
    const count = (values: (string | null)[]) =>
      values.reduce<Record<string, number>>((acc, value) => {
        if (value) acc[value] = (acc[value] ?? 0) + 1;
        return acc;
      }, {});
    const total = context.discovered.length;
    const output = {
      total,
      byCategory: count(context.discovered.map((d) => d.demandCategory)),
      byIndustry: count(context.discovered.map((d) => d.industry)),
      byGeography: count(context.discovered.flatMap((d) => d.geography)),
      averageConfidenceBps: total
        ? Math.round(
            context.discovered.reduce((sum, d) => sum + d.confidenceBps, 0) /
              total,
          )
        : 0,
      unmatchedCount: context.discovered.filter(
        (d) => (bestMatch(d)?.fitScore ?? 0) < MATCH_COVERED_FIT,
      ).length,
    };
    return {
      status: "DONE",
      output,
      artifact: { kind: "ANALYSIS", title: "Demand analysis", content: output },
    };
  },

  "opportunities.prioritize": (context, _produced, now) => {
    const all = context.opportunities;
    const list = ranked(context, now).slice(0, TOP);
    const output = {
      ranked: list.map(
        ({ matchId, signalTitle, targetName, fitScore, priority }) => ({
          matchId,
          signalTitle,
          targetName,
          fitScore,
          priority,
        }),
      ),
      excluded: {
        rejected: all.filter((o) => o.lastDecision === "REJECT").length,
        unscored: all.filter(
          (o) =>
            o.lastDecision !== "REJECT" &&
            (o.fitScore === null || o.feasibility !== "FEASIBLE"),
        ).length,
      },
    };
    return {
      status: "DONE",
      output,
      artifact: list.length
        ? {
            kind: "PRIORITY_LIST",
            title: "Prioritised opportunities",
            content: output,
          }
        : undefined,
    };
  },

  "opportunities.rescore": () => ({
    status: "DONE",
    output: { requested: true },
    effect: "REQUEST_RESCORE",
  }),

  "offerings.draft": (context) => {
    const gap = newestFirst(context.discovered).find(
      (item) =>
        item.confidenceBps >= MIN_GAP_CONFIDENCE_BPS &&
        (bestMatch(item)?.fitScore ?? 0) < MATCH_COVERED_FIT,
    );
    if (!gap)
      return {
        status: "SKIPPED",
        output: { reason: "NO_CONFIDENT_UNCOVERED_DEMAND" },
      };
    const name = clip(gap.title.replace(/\s+/g, " ").trim(), 80);
    const offering = {
      sku: `${slug(name) || "draft"}-draft`.slice(0, 48),
      name,
      category: gap.industry
        ? gap.industry.replace(/_/g, " ").toLowerCase()
        : "general",
      unitCode: "unit",
      currency: context.workspace.currency,
      description: clip(
        `${gap.excerpt ? `${gap.excerpt} ` : ""}Proposed from discovered demand; review scope, pricing and capacity before publishing.`,
        1000,
      ),
    };
    return {
      status: "DONE",
      output: { sourceDiscoveredId: gap.id, name },
      artifact: {
        kind: "OFFERING_DRAFT",
        title: `Offering draft: ${name}`,
        content: { sourceDiscoveredId: gap.id, sourceUrl: gap.url, offering },
      },
    };
  },

  "pricing.recommend": (context) => {
    if (!context.economics)
      return { status: "DONE", output: { reason: "ECONOMICS_NOT_RECORDED" } };
    const price = recommendPrice(context.economics);
    if (!price.ok) return { status: "DONE", output: { reason: price.reason } };
    const offering = context.offerings.find((o) => o.isActive) ?? null;
    const withinCurrentRange =
      offering?.priceMinMicro && offering.priceMaxMicro
        ? BigInt(price.priceMicro) >= BigInt(offering.priceMinMicro) &&
          BigInt(price.priceMicro) <= BigInt(offering.priceMaxMicro)
        : null;
    const content = {
      currency: context.economics.currency,
      recommendedPriceMicro: price.priceMicro,
      recommendedPrice: formatMoney(
        price.priceMicro,
        context.economics.currency,
      ),
      basis: {
        unitCostMicro: context.economics.unitCostMicro,
        targetMarginBps: context.economics.targetMarginBps,
      },
      offering: offering ? { id: offering.id, name: offering.name } : null,
      withinCurrentRange,
      note: "Minimum price that meets the target margin on recorded unit cost. Fixed costs and market rates are not included.",
    };
    return {
      status: "DONE",
      output: { recommendedPriceMicro: price.priceMicro, withinCurrentRange },
      artifact: {
        kind: "PRICING_RECOMMENDATION",
        title: `Pricing: ${content.recommendedPrice}`,
        content,
      },
    };
  },

  "proposals.draft": (context, produced, now) => {
    const top = ranked(context, now)[0];
    if (!top)
      return { status: "SKIPPED", output: { reason: "NO_SCORED_OPPORTUNITY" } };
    const pricing = produced.PRICING_RECOMMENDATION?.content.recommendedPrice;
    const sections = [
      {
        heading: "Summary",
        body: `${context.workspace.name} proposes ${top.targetName} in response to: ${top.signalTitle}.`,
      },
      { heading: "The need", body: top.signalTitle },
      {
        heading: "Our offering",
        body: `${top.targetName}, assessed at ${top.fitScore}/100 fit for this need.`,
      },
      {
        heading: "Pricing",
        body:
          typeof pricing === "string"
            ? `From ${pricing} per unit, subject to scope.`
            : "To be confirmed after scoping.",
      },
      {
        heading: "Next steps",
        body: "Confirm requirements and timeline, then agree scope and terms in writing.",
      },
    ];
    return {
      status: "DONE",
      output: { matchId: top.matchId },
      artifact: {
        kind: "PROPOSAL_DRAFT",
        title: `Proposal draft: ${clip(top.signalTitle, 80)}`,
        content: { matchId: top.matchId, generatedBy: "TEMPLATE", sections },
      },
    };
  },

  "outreach.draft": (context, _produced, now) => {
    const top = ranked(context, now)[0];
    if (!top)
      return { status: "SKIPPED", output: { reason: "NO_SCORED_OPPORTUNITY" } };
    const subject = clip(`About: ${top.signalTitle}`, 120);
    const body = clip(
      [
        "Hello,",
        "",
        `We understand you may be looking for help with: ${top.signalTitle}.`,
        `${context.workspace.name} offers ${top.targetName}. If it would be useful, we can share how we would approach it and indicative pricing.`,
        "",
        "Kind regards,",
        context.workspace.name,
        "",
        "If you would rather not hear from us, unsubscribe here: {unsubscribe_link}",
      ].join("\n"),
      1200,
    );
    return {
      status: "DONE",
      output: { matchId: top.matchId },
      artifact: {
        kind: "OUTREACH_DRAFT",
        title: `Outreach draft: ${clip(top.signalTitle, 80)}`,
        content: {
          matchId: top.matchId,
          generatedBy: "TEMPLATE",
          subject,
          body,
          recipient: null,
        },
      },
    };
  },

  "reports.generate": (context, _produced, now) => {
    const analysis = implementations["demand.analyze"](context, {}, now)
      .output as Record<string, unknown>;
    const priorities = ranked(context, now).slice(0, 5);
    const lines = [
      `# ${context.goal.title}`,
      "",
      context.goal.objective ? `${clip(context.goal.objective, 500)}` : "",
      "",
      "## Discovered demand",
      `- ${analysis.total as number} item(s), average confidence ${Math.round((analysis.averageConfidenceBps as number) / 100)}%`,
      `- ${analysis.unmatchedCount as number} item(s) not covered by an offering or capability`,
      "",
      "## Priorities",
      ...(priorities.length
        ? priorities.map(
            (p, i) =>
              `${i + 1}. ${p.signalTitle} → ${p.targetName} (fit ${p.fitScore}/100)`,
          )
        : ["No scored opportunities yet."]),
    ];
    const markdown = lines.join("\n");
    return {
      status: "DONE",
      output: { priorities: priorities.length },
      artifact: {
        kind: "REPORT",
        title: `Report: ${clip(context.goal.title, 80)}`,
        content: { markdown },
      },
    };
  },

  "offerings.publish": (_context, produced) => {
    const draft = produced.OFFERING_DRAFT;
    if (!draft)
      return {
        status: "SKIPPED",
        output: { reason: "NO_OFFERING_DRAFT_IN_RUN" },
      };
    return {
      status: "AWAITING_APPROVAL",
      output: { artifactId: draft.artifactId },
      approval: {
        category: "PUBLISH_OFFERING",
        payload: {
          artifactId: draft.artifactId,
          offering: draft.content.offering,
        },
      },
    };
  },

  "outreach.send": (context, produced) => {
    const draft = produced.OUTREACH_DRAFT;
    if (!draft)
      return {
        status: "SKIPPED",
        output: { reason: "NO_OUTREACH_DRAFT_IN_RUN" },
      };
    return {
      status: "AWAITING_APPROVAL",
      output: { artifactId: draft.artifactId },
      approval: {
        category: "SEND_OUTREACH",
        payload: {
          artifactId: draft.artifactId,
          channel: "EMAIL",
          subject: draft.content.subject,
          body: draft.content.body,
          currency: context.workspace.currency,
        },
      },
    };
  },
};

// The original registry tools. knowledge.search needs a query, which only a
// language model could choose; without one it is skipped rather than guessed.
implementations["knowledge.search"] = () => ({
  status: "SKIPPED",
  output: { reason: "NEEDS_QUERY_PLANNER" },
});
implementations["signals.list"] = (context) => ({
  status: "DONE",
  output: {
    count: context.opportunities.length,
    opportunities: context.opportunities
      .slice(0, TOP)
      .map(({ matchId, signalTitle, targetName, fitScore, feasibility }) => ({
        matchId,
        signalTitle,
        targetName,
        fitScore,
        feasibility,
      })),
  },
});
implementations["drafts.create"] = (context, produced, now) =>
  implementations["proposals.draft"](context, produced, now);

// Tools with no automated effect: approval records a decision for a person to act on.
for (const key of [
  "commitments.make",
  "external.update",
  "data.share",
  "contracts.accept",
]) {
  implementations[key] = (context) => {
    const definition = agentTools[key];
    return {
      status: "AWAITING_APPROVAL",
      output: { automated: false },
      approval: {
        category: definition.approvalCategory as ApprovalCategory,
        payload: {
          action: definition.description,
          goal: context.goal.title,
          objective: clip(context.goal.objective, 500),
          automated: false,
        },
      },
    };
  };
}

/** Runs one tool. An unregistered key fails closed. */
export function executeTool(
  key: string,
  context: AgentContext,
  produced: Produced,
  now: Date,
): ToolResult {
  const implementation = agentTools[key] ? implementations[key] : undefined;
  if (!implementation)
    return { status: "FAILED", output: { reason: "TOOL_NOT_REGISTERED" } };
  return implementation(context, produced, now);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [
          key,
          canonical((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
}

/** SHA-256 over canonical JSON: an approval is valid only for this exact payload. */
export function approvalPayloadHash(payload: Record<string, unknown>): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical(payload)))
    .digest("hex");
}
