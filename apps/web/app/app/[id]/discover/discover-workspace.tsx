"use client";
import { useRouter } from "next/navigation";
import {
  useId,
  useRef,
  useState,
  useEffect,
  type FormEvent,
  type KeyboardEvent,
} from "react";

export type Revision = {
  revision: number;
  title: string;
  summary: string;
  observedAt: string;
  sourceReference: string | null;
  createdAt: string;
};

export type Decision = {
  id: string;
  action: "ACCEPT" | "DEFER" | "REJECT";
  reason: string;
  createdAt: string;
};

export type Target = {
  id: string;
  name: string;
  category: string;
  description?: string;
  unitCode?: string;
  currency?: string;
  priceMinMicro?: string | null;
  priceMaxMicro?: string | null;
  isActive: boolean;
};

export type Requirement = {
  key: string;
  required: boolean;
  state: string;
  satisfied: boolean | null;
};

export type Match = {
  id: string;
  targetKind: "OFFERING" | "CAPABILITY";
  target: Target;
  fitScore: number | null;
  scoringVersion: number;
  feasibility: {
    status: "FEASIBLE" | "INFEASIBLE" | "UNKNOWN";
    reasons: string[];
    requirements: Requirement[];
  } | null;
  evidence: {
    claim: string;
    sourceKind: string;
    sourceReference: string | null;
    observedAt: string;
  }[];
  decisions: Decision[];
  createdAt: string;
  stale?: string[];
  capacityState?: string | null;
  demand?: {
    requestedUnits: string;
    windowStart: string;
    windowEnd: string;
  } | null;
  scoredAt?: string;
  rescoreCount?: number;
};

export type Signal = {
  id: string;
  sourceKind: string;
  title: string;
  summary: string;
  observedAt: string;
  sourceReference: string | null;
  revision: number;
  revisions: Revision[];
  matches: Match[];
  requestedUnits?: string | null;
  windowStart?: string | null;
  windowEnd?: string | null;
};

export type Economics = {
  currency: string;
  unitCostMicro: string | null;
  fixedCostMicro: string | null;
  targetMarginBps: number | null;
  validFrom: string;
};

export type DiscoverData = {
  signals: Signal[];
  offerings: { id: string; name: string }[];
  capabilities: { id: string; name: string }[];
  capabilityLinks: {
    capabilityId: string;
    offeringId: string;
    offeringName: string;
    offeringActive: boolean;
  }[];
  scoringConfig: {
    version: number;
    evidenceBps: number;
    freshnessBps: number;
    commercialBps: number;
  };
  economics: Economics | null;
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  canDecide: boolean;
  canConfigure?: boolean;
  data: DiscoverData;
};

const staleLabels: Record<string, string> = {
  SIGNAL_REVISED: "the signal was revised",
  SCORING_CONFIG_CHANGED: "the scoring weights changed",
  EVIDENCE_CHANGED: "the evidence changed",
  TARGET_CHANGED: "the offering or capability changed",
  CAPACITY_CHANGED: "capacity changed",
  ECONOMICS_CHANGED: "the economics changed",
  FACT_CHANGED: "the business facts changed",
};

const capacityLabels: Record<string, string> = {
  FEASIBLE: "Capacity available for the requested window",
  INSUFFICIENT: "Not enough capacity in the requested window",
  UNVERIFIED: "Capacity is not verified",
  UNKNOWN_QUANTITY: "Capacity quantity is unknown",
  NO_CAPACITY: "No capacity is linked",
  NOT_REQUESTED: "No capacity window requested",
};

// Reads the optional quantity and window fields shared by the create and
// revise forms. Returns an error message or the fields to send.
function windowFields(
  fields: FormData,
): { error: string } | { body: Record<string, string> } {
  const units = String(fields.get("requestedUnits") ?? "").trim();
  const start = String(fields.get("windowStart") ?? "").trim();
  const end = String(fields.get("windowEnd") ?? "").trim();
  if (Boolean(start) !== Boolean(end))
    return { error: "Enter both the window start and end, or neither." };
  if ((start || end) && !units)
    return {
      error: "Enter requested units when specifying a capacity window.",
    };
  if (units && !/^\d+(\.\d{1,6})?$/.test(units))
    return { error: "Enter the quantity as a number with up to 6 decimals." };
  if (units && Number(units) <= 0)
    return { error: "The quantity must be greater than zero." };
  if (units && !start)
    return { error: "A requested quantity needs a window start and end." };
  const body: Record<string, string> = {};
  if (start && end) {
    const from = new Date(start);
    const until = new Date(end);
    if (Number.isNaN(from.getTime()) || Number.isNaN(until.getTime()))
      return { error: "Enter valid window dates." };
    if (until <= from)
      return { error: "The window end must be after the start." };
    if (until.getTime() - from.getTime() > 366 * 86_400_000)
      return { error: "The window can span at most 366 days." };
    body.windowStart = from.toISOString();
    body.windowEnd = until.toISOString();
  }
  if (units) body.requestedUnits = units;
  return { body };
}

function localInput(value: string | null | undefined) {
  return value ? value.slice(0, 16) : "";
}

const sourceKinds = [
  ["CUSTOMER_REQUEST", "Customer request"],
  ["RFQ", "Request for quote"],
  ["SEARCH_TREND", "Search trend"],
  ["MARKET_REPORT", "Market report"],
  ["REFERRAL", "Referral"],
  ["OTHER", "Other"],
] as const;

const decisionLabels = {
  ACCEPT: "Accept",
  DEFER: "Defer",
  REJECT: "Reject",
} as const;

const tabNames = [
  "Summary",
  "Economics",
  "Feasibility",
  "Evidence",
  "Decision",
  "History",
];

const errorMessages: Record<string, string> = {
  INVALID_DISCOVER: "Check the entries and try again.",
  DISCOVER_WRITE_FORBIDDEN: "Your role cannot make this change.",
  DEMAND_SIGNAL_NOT_FOUND: "That demand signal was not found.",
  OPPORTUNITY_TARGET_NOT_FOUND: "That offering or capability was not found.",
  OFFERING_NOT_FOUND: "That offering is not active in this workspace.",
  LINK_NOT_FOUND: "That offering is not linked to this capability.",
  SCORING_CONFIG_STALE:
    "The scoring weights changed while you were working. Refresh and try again.",
  MATCH_EXISTS:
    "That signal is already scored against this offering or capability.",
  MATCH_NOT_FOUND: "That match was not found.",
  REVISION_CONFLICT: "The signal changed. Refresh and try again.",
  MATCH_INPUTS_STALE: "The match inputs changed. Re-score it and try again.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
};

// Money is stored in micro units. A missing value is reported as Unknown,
// never as zero.
function money(micro: string | null | undefined, currency: string | undefined) {
  if (micro === null || micro === undefined || !currency) return "Unknown";
  const amount = Number(micro) / 1_000_000;
  return new Intl.NumberFormat("en-IN", { style: "currency", currency }).format(
    amount,
  );
}

function priceRange(target: Target) {
  if (
    !target.currency ||
    (target.priceMinMicro == null && target.priceMaxMicro == null)
  )
    return "Unknown";
  const min = money(target.priceMinMicro, target.currency);
  const max = money(target.priceMaxMicro, target.currency);
  if (target.priceMinMicro == null) return `Up to ${max}`;
  if (target.priceMaxMicro == null) return `From ${min}`;
  return `${min} to ${max}`;
}

function day(value: string) {
  return value.slice(0, 10);
}

export function DiscoverWorkspace({
  id,
  csrf,
  canEdit,
  canDecide,
  canConfigure = false,
  data,
}: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<{
    signalId: string;
    matchId: string;
  } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);

  const selectedSignal = selected
    ? (data.signals.find((signal) => signal.id === selected.signalId) ?? null)
    : null;
  const selectedMatch =
    selectedSignal && selected
      ? (selectedSignal.matches.find(
          (match) => match.id === selected.matchId,
        ) ?? null)
      : null;

  // Resolves to the response body's data (an object, possibly empty) on
  // success, or null when the change was refused.
  async function send(
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    if (pending) return null;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/discover`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        const failure = (await response.json().catch(() => ({}))) as {
          code?: string;
        };
        setError(
          (failure.code && errorMessages[failure.code]) ??
            "The change could not be saved.",
        );
        return null;
      }
      const payload = (await response.json().catch(() => ({}))) as {
        data?: Record<string, unknown>;
      };
      router.refresh();
      return payload.data ?? {};
    } catch {
      setError("The change could not be saved.");
      return null;
    } finally {
      setPending(false);
    }
  }

  async function onRevise(signal: Signal, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const extra = windowFields(fields);
    if ("error" in extra) {
      setError(extra.error);
      return;
    }
    const reference = String(fields.get("sourceReference") ?? "").trim();
    const saved = await send({
      operation: "revise_signal",
      demandSignalId: signal.id,
      expectedRevision: signal.revision,
      title: String(fields.get("title") ?? ""),
      summary: String(fields.get("summary") ?? ""),
      // The revise form does not edit the observed date; the API requires it,
      // so the signal keeps its original one.
      observedAt: signal.observedAt,
      ...(reference ? { sourceReference: reference } : {}),
      ...extra.body,
    });
    if (saved) {
      setNotice(
        `Revised to revision ${Number(saved.revision ?? signal.revision + 1)}; ${Number(saved.rescored ?? 0)} matches re-scored.`,
      );
    }
  }

  async function onScoring(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const weights = ["evidenceBps", "freshnessBps", "commercialBps"].map(
      (name) => Number(fields.get(name) ?? ""),
    );
    if (weights.some((value) => !Number.isInteger(value) || value < 0)) {
      setError("Enter each weight as a whole number of basis points.");
      return;
    }
    if (weights.reduce((sum, value) => sum + value, 0) !== 10000) {
      setError("The three weights must add up to 10000 basis points.");
      return;
    }
    const saved = await send({
      operation: "set_scoring_config",
      evidenceBps: weights[0],
      freshnessBps: weights[1],
      commercialBps: weights[2],
    });
    if (saved) {
      setNotice(
        `Scoring weights saved as version ${Number(saved.version ?? data.scoringConfig.version + 1)}; ${Number(saved.rescored ?? 0)} matches re-scored.`,
      );
    }
  }

  // Links an active offering to a capability. Capacity for the capability is
  // verified through its linked offerings only.
  async function onLink(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const saved = await send({
      operation: "link_capability",
      capabilityId: String(fields.get("capabilityId") ?? ""),
      offeringId: String(fields.get("offeringId") ?? ""),
    });
    if (saved) setNotice("Offering linked to the capability.");
  }

  async function onRescore(target: { matchId?: string }) {
    const saved = await send({ operation: "rescore", ...target });
    if (saved) {
      setNotice(`${Number(saved.rescored ?? 0)} matches re-scored.`);
    }
  }

  const staleCount = data.signals.reduce(
    (count, signal) =>
      count +
      signal.matches.filter((match) => (match.stale ?? []).length > 0).length,
    0,
  );

  async function onSignal(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const observedOn = String(fields.get("observedOn") ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(observedOn)) {
      setError("Choose the date the signal was observed.");
      return;
    }
    const extra = windowFields(fields);
    if ("error" in extra) {
      setError(extra.error);
      return;
    }
    const reference = String(fields.get("sourceReference") ?? "").trim();
    const saved = await send({
      ...extra.body,
      operation: "create_signal",
      sourceKind: String(fields.get("sourceKind") ?? ""),
      title: String(fields.get("title") ?? ""),
      summary: String(fields.get("summary") ?? ""),
      observedAt: new Date(`${observedOn}T00:00:00.000Z`).toISOString(),
      ...(reference ? { sourceReference: reference } : {}),
    });
    if (saved) {
      form.reset();
      setNotice("Demand signal saved.");
    }
  }

  async function onMatch(signal: Signal, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = String(fields.get("target") ?? "");
    const [targetKind, targetId] = value.split(":");
    if (
      !targetId ||
      (targetKind !== "OFFERING" && targetKind !== "CAPABILITY")
    ) {
      setError("Choose an offering or capability to score.");
      return;
    }
    const extra = windowFields(fields);
    if ("error" in extra) {
      setError(extra.error);
      return;
    }
    if (
      await send({
        operation: "create_match",
        demandSignalId: signal.id,
        targetKind,
        targetId,
        ...extra.body,
      })
    ) {
      setNotice("Match scored.");
    }
  }

  async function onDecision(match: Match, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const saved = await send({
      operation: "record_decision",
      matchId: match.id,
      action: String(fields.get("action") ?? ""),
      reason: String(fields.get("reason") ?? ""),
    });
    if (saved) {
      form.reset();
      setNotice("Decision recorded.");
    }
  }

  function openDetails(
    signalId: string,
    matchId: string,
    trigger: HTMLButtonElement,
  ) {
    opener.current = trigger;
    setSelected({ signalId, matchId });
  }

  function closeDetails() {
    setSelected(null);
    opener.current?.focus();
  }

  const targets = [
    ...data.offerings.map((item) => ({
      value: `OFFERING:${item.id}`,
      label: item.name,
    })),
    ...data.capabilities.map((item) => ({
      value: `CAPABILITY:${item.id}`,
      label: item.name,
    })),
  ];
  const economics = data.economics;

  return (
    <>
      {canEdit ? (
        <section
          aria-labelledby="new-signal-heading"
          className="discover-panel"
        >
          <h2 id="new-signal-heading">Add a demand signal</h2>
          <form className="discover-form" onSubmit={onSignal}>
            <label>
              Signal title
              <input name="title" required minLength={3} maxLength={200} />
            </label>
            <label>
              <span id="signal-source-label">Source</span>
              <select
                aria-labelledby="signal-source-label"
                name="sourceKind"
                defaultValue="CUSTOMER_REQUEST"
              >
                {sourceKinds.map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Observed on
              <input name="observedOn" type="date" required />
            </label>
            <label>
              Source reference (optional)
              <input name="sourceReference" maxLength={2048} />
            </label>
            <label className="discover-wide">
              Summary (optional)
              <textarea name="summary" rows={3} maxLength={2000} />
            </label>
            <label>
              Requested quantity (optional)
              <input name="requestedUnits" inputMode="decimal" maxLength={24} />
            </label>
            <label>
              Window start (optional)
              <input name="windowStart" type="datetime-local" />
            </label>
            <label>
              Window end (optional)
              <input name="windowEnd" type="datetime-local" />
            </label>
            <button type="submit" disabled={pending}>
              Save signal
            </button>
          </form>
        </section>
      ) : (
        <p className="discover-note">
          Your role can view demand signals but cannot add them.
        </p>
      )}

      <div role="status" className="discover-status" aria-live="polite">
        {notice}
      </div>
      {error ? (
        <p role="alert" className="discover-error">
          {error}
        </p>
      ) : null}

      <section aria-labelledby="scoring-heading" className="discover-panel">
        <h2 id="scoring-heading">Scoring weights</h2>
        <p className="discover-meta">
          Current version {data.scoringConfig.version}
        </p>
        {canConfigure ? (
          <form className="discover-form" onSubmit={onScoring}>
            <label>
              Evidence weight (basis points)
              <input
                name="evidenceBps"
                type="number"
                min={0}
                max={10000}
                step={1}
                required
                defaultValue={data.scoringConfig.evidenceBps}
              />
            </label>
            <label>
              Freshness weight (basis points)
              <input
                name="freshnessBps"
                type="number"
                min={0}
                max={10000}
                step={1}
                required
                defaultValue={data.scoringConfig.freshnessBps}
              />
            </label>
            <label>
              Commercial weight (basis points)
              <input
                name="commercialBps"
                type="number"
                min={0}
                max={10000}
                step={1}
                required
                defaultValue={data.scoringConfig.commercialBps}
              />
            </label>
            <p className="discover-meta discover-wide">
              The three weights must add up to 10000.
            </p>
            <button type="submit" disabled={pending}>
              Save scoring weights
            </button>
          </form>
        ) : (
          <p className="discover-meta">
            Evidence {data.scoringConfig.evidenceBps} · freshness{" "}
            {data.scoringConfig.freshnessBps} · commercial{" "}
            {data.scoringConfig.commercialBps} basis points. Only owners and
            admins can change the weights.
          </p>
        )}
        {canEdit && staleCount > 0 ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => onRescore({})}
          >
            Re-score all stale ({staleCount})
          </button>
        ) : null}
      </section>

      <section
        aria-labelledby="capability-links-heading"
        className="discover-panel"
      >
        <h2 id="capability-links-heading">Capability capacity links</h2>
        <p className="discover-meta">
          A capability is verified for capacity only through the active
          offerings linked to it.
        </p>
        {data.capabilityLinks.length === 0 ? (
          <p>No offerings are linked to a capability yet.</p>
        ) : (
          <ul aria-label="Linked offerings">
            {data.capabilityLinks.map((link) => {
              const capability = data.capabilities.find(
                (item) => item.id === link.capabilityId,
              );
              const capabilityName = capability?.name ?? "Capability";
              return (
                <li key={`${link.capabilityId}:${link.offeringId}`}>
                  {capabilityName} linked to {link.offeringName}
                  {link.offeringActive ? "" : " (offering inactive)"}
                  {canDecide ? (
                    <>
                      {" "}
                      <button
                        type="button"
                        disabled={pending}
                        aria-label={`Unlink ${link.offeringName} from ${capabilityName}`}
                        onClick={() =>
                          send({
                            operation: "unlink_capability",
                            capabilityId: link.capabilityId,
                            offeringId: link.offeringId,
                          })
                        }
                      >
                        Unlink
                      </button>
                    </>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        {canDecide &&
        data.capabilities.length > 0 &&
        data.offerings.length > 0 ? (
          <form onSubmit={onLink} className="workspace-form">
            <label>
              Capability
              <select name="capabilityId" required>
                {data.capabilities.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Offering
              <select name="offeringId" required>
                {data.offerings.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" disabled={pending}>
              Link offering
            </button>
          </form>
        ) : null}
      </section>

      <section aria-labelledby="signals-heading">
        <h2 id="signals-heading">Demand signals</h2>
        {data.signals.length === 0 ? (
          <p>No demand signals recorded yet.</p>
        ) : (
          <div className="discover-signals">
            {data.signals.map((signal) => (
              <section
                key={signal.id}
                aria-labelledby={`signal-${signal.id}`}
                className="discover-panel"
              >
                <h3 id={`signal-${signal.id}`}>{signal.title}</h3>
                <p className="discover-meta">
                  {sourceKinds.find(
                    ([value]) => value === signal.sourceKind,
                  )?.[1] ?? signal.sourceKind}{" "}
                  · observed {day(signal.observedAt)} · revision{" "}
                  {signal.revision}
                </p>
                {signal.summary ? <p>{signal.summary}</p> : null}
                {signal.windowStart && signal.windowEnd ? (
                  <p className="discover-meta">
                    {signal.requestedUnits
                      ? `Requested ${signal.requestedUnits} units`
                      : "Window"}{" "}
                    from {day(signal.windowStart)} to {day(signal.windowEnd)}
                  </p>
                ) : null}

                {canEdit ? (
                  <details className="discover-revise">
                    <summary>Revise signal</summary>
                    <form
                      className="discover-form"
                      aria-label={`Revise ${signal.title}`}
                      onSubmit={(event) => onRevise(signal, event)}
                    >
                      <label>
                        Signal title
                        <input
                          name="title"
                          required
                          minLength={3}
                          maxLength={200}
                          defaultValue={signal.title}
                        />
                      </label>
                      <label>
                        Source reference (optional)
                        <input
                          name="sourceReference"
                          maxLength={2048}
                          defaultValue={signal.sourceReference ?? ""}
                        />
                      </label>
                      <label className="discover-wide">
                        Summary (optional)
                        <textarea
                          name="summary"
                          rows={3}
                          maxLength={2000}
                          defaultValue={signal.summary}
                        />
                      </label>
                      <label>
                        Requested quantity (optional)
                        <input
                          name="requestedUnits"
                          inputMode="decimal"
                          maxLength={24}
                          defaultValue={signal.requestedUnits ?? ""}
                        />
                      </label>
                      <label>
                        Window start (optional)
                        <input
                          name="windowStart"
                          type="datetime-local"
                          defaultValue={localInput(signal.windowStart)}
                        />
                      </label>
                      <label>
                        Window end (optional)
                        <input
                          name="windowEnd"
                          type="datetime-local"
                          defaultValue={localInput(signal.windowEnd)}
                        />
                      </label>
                      <button type="submit" disabled={pending}>
                        Save revision
                      </button>
                    </form>
                  </details>
                ) : null}

                {canEdit && targets.length > 0 ? (
                  <form
                    className="discover-match-form"
                    onSubmit={(event) => onMatch(signal, event)}
                  >
                    <label>
                      <span id={`target-label-${signal.id}`}>
                        Offering or capability to score
                      </span>
                      <select
                        aria-labelledby={`target-label-${signal.id}`}
                        name="target"
                        defaultValue={targets[0].value}
                      >
                        {data.offerings.length > 0 ? (
                          <optgroup label="Offerings">
                            {data.offerings.map((item) => (
                              <option
                                key={item.id}
                                value={`OFFERING:${item.id}`}
                              >
                                {item.name}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                        {data.capabilities.length > 0 ? (
                          <optgroup label="Capabilities">
                            {data.capabilities.map((item) => (
                              <option
                                key={item.id}
                                value={`CAPABILITY:${item.id}`}
                              >
                                {item.name}
                              </option>
                            ))}
                          </optgroup>
                        ) : null}
                      </select>
                    </label>
                    <label>
                      <span>Requested units (optional)</span>
                      <input
                        name="requestedUnits"
                        inputMode="decimal"
                        maxLength={24}
                      />
                    </label>
                    <label>
                      <span>Capacity window start (optional)</span>
                      <input name="windowStart" type="datetime-local" />
                    </label>
                    <label>
                      <span>Capacity window end (optional)</span>
                      <input name="windowEnd" type="datetime-local" />
                    </label>
                    <button type="submit" disabled={pending}>
                      Score match
                    </button>
                  </form>
                ) : null}

                {signal.matches.length === 0 ? (
                  <p className="discover-meta">
                    No opportunities scored for this signal yet.
                  </p>
                ) : (
                  <ul className="discover-cards">
                    {signal.matches.map((match) => (
                      <li key={match.id}>
                        <CommercialOpportunity
                          match={match}
                          economics={economics}
                          onOpen={(trigger) =>
                            openDetails(signal.id, match.id, trigger)
                          }
                        />
                        {match.demand ? (
                          <p className="discover-meta">
                            Requested {match.demand.requestedUnits} units from{" "}
                            {day(match.demand.windowStart)} to{" "}
                            {day(match.demand.windowEnd)} (UTC)
                          </p>
                        ) : null}
                        <p className="discover-meta">
                          {match.capacityState
                            ? (capacityLabels[match.capacityState] ??
                              match.capacityState)
                            : "Capacity not assessed"}
                        </p>
                        {(match.stale ?? []).length > 0 ? (
                          <div className="discover-stale">
                            <p>
                              <strong>Needs re-scoring:</strong>{" "}
                              {(match.stale ?? [])
                                .map((reason) => staleLabels[reason] ?? reason)
                                .join("; ")}
                              .
                            </p>
                            {canEdit ? (
                              <button
                                type="button"
                                disabled={pending}
                                aria-label={`Re-score ${match.target.name}`}
                                onClick={() => onRescore({ matchId: match.id })}
                              >
                                Re-score
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        )}
      </section>

      {selectedSignal && selectedMatch ? (
        <DetailDrawer
          key={selectedMatch.id}
          signal={selectedSignal}
          match={selectedMatch}
          economics={economics}
          canDecide={canDecide}
          pending={pending}
          onClose={closeDetails}
          onDecision={(event) => onDecision(selectedMatch, event)}
        />
      ) : null}
    </>
  );
}

// The flagship card: fit score, the 2x2 economics grid, and the drawer trigger.
function CommercialOpportunity({
  match,
  economics,
  onOpen,
}: {
  match: Match;
  economics: Economics | null;
  onOpen: (trigger: HTMLButtonElement) => void;
}) {
  const titleId = useId();
  const latest = match.decisions[0] ?? null;
  const fit =
    match.fitScore !== null
      ? `${match.fitScore}/100 fit`
      : match.feasibility?.status === "INFEASIBLE"
        ? "Not feasible"
        : "Fit unknown";
  return (
    <article aria-labelledby={titleId} className="discover-card">
      <p className="discover-meta">
        {match.targetKind === "OFFERING" ? "Offering" : "Capability"}
      </p>
      <h4 id={titleId}>{match.target.name}</h4>
      <p className="discover-fit">
        <strong>{fit}</strong>
      </p>
      <EconomicsGrid target={match.target} economics={economics} />
      <p className="discover-meta">
        {latest
          ? `Latest decision: ${decisionLabels[latest.action]}`
          : "No decision recorded"}
      </p>
      <button
        type="button"
        className="discover-open"
        aria-label={`View details for ${match.target.name}`}
        onClick={(event) => onOpen(event.currentTarget)}
      >
        View details
      </button>
    </article>
  );
}

function EconomicsGrid({
  target,
  economics,
}: {
  target: Target;
  economics: Economics | null;
}) {
  const cells = [
    ["Price range", priceRange(target)],
    ["Unit cost", money(economics?.unitCostMicro, economics?.currency)],
    ["Fixed cost", money(economics?.fixedCostMicro, economics?.currency)],
    [
      "Target margin",
      economics?.targetMarginBps == null
        ? "Unknown"
        : `${economics.targetMarginBps / 100}%`,
    ],
  ] as const;
  return (
    <dl className="discover-economics">
      {cells.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function DetailDrawer({
  signal,
  match,
  economics,
  canDecide,
  pending,
  onClose,
  onDecision,
}: {
  signal: Signal;
  match: Match;
  economics: Economics | null;
  canDecide: boolean;
  pending: boolean;
  onClose: () => void;
  onDecision: (event: FormEvent<HTMLFormElement>) => void;
}) {
  const [active, setActive] = useState(0);
  const dialog = useRef<HTMLDivElement | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const uid = useId();
  const titleId = `${uid}-title`;

  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>("button")?.focus();
  }, []);

  // Escape must close the drawer even when focus has moved (for example to a
  // button that was disabled while a decision was saving).
  useEffect(() => {
    function onEscape(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [onClose]);

  function focusTab(index: number) {
    const next = (index + tabNames.length) % tabNames.length;
    setActive(next);
    tabRefs.current[next]?.focus();
  }

  function onTabKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowRight") focusTab(active + 1);
    else if (event.key === "ArrowLeft") focusTab(active - 1);
    else if (event.key === "Home") focusTab(0);
    else if (event.key === "End") focusTab(tabNames.length - 1);
    else return;
    event.preventDefault();
  }

  function onDialogKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Tab" || !dialog.current) return;
    const focusable = Array.from(
      dialog.current.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex='0']",
      ),
    );
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="discover-overlay">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="discover-drawer"
        onKeyDown={onDialogKey}
      >
        <div className="discover-drawer-head">
          <h2 id={titleId}>{match.target.name}</h2>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
        <div
          role="tablist"
          aria-label="Opportunity details"
          className="discover-tabs"
          onKeyDown={onTabKey}
        >
          {tabNames.map((name, index) => (
            <button
              key={name}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              id={`${uid}-tab-${index}`}
              role="tab"
              type="button"
              aria-selected={active === index}
              aria-controls={`${uid}-panel`}
              tabIndex={active === index ? 0 : -1}
              onClick={() => setActive(index)}
            >
              {name}
            </button>
          ))}
        </div>
        <div
          role="tabpanel"
          id={`${uid}-panel`}
          aria-labelledby={`${uid}-tab-${active}`}
          className="discover-panel-body"
        >
          {active === 0 ? <SummaryPanel signal={signal} match={match} /> : null}
          {active === 1 ? (
            <EconomicsPanel target={match.target} economics={economics} />
          ) : null}
          {active === 2 ? <FeasibilityPanel match={match} /> : null}
          {active === 3 ? (
            <EvidencePanel signal={signal} match={match} />
          ) : null}
          {active === 4 ? (
            <DecisionPanel
              match={match}
              canDecide={canDecide}
              pending={pending}
              onDecision={onDecision}
            />
          ) : null}
          {active === 5 ? <HistoryPanel signal={signal} match={match} /> : null}
        </div>
      </div>
    </div>
  );
}

function SummaryPanel({ signal, match }: { signal: Signal; match: Match }) {
  return (
    <>
      <h3>Demand signal</h3>
      <dl className="discover-facts">
        <div>
          <dt>Source</dt>
          <dd>{signal.sourceKind.replace(/_/g, " ").toLowerCase()}</dd>
        </div>
        <div>
          <dt>Observed</dt>
          <dd>{day(signal.observedAt)}</dd>
        </div>
        <div>
          <dt>Fit</dt>
          <dd>
            {match.fitScore !== null ? `${match.fitScore}/100` : "Not scored"}
          </dd>
        </div>
      </dl>
      <p>{signal.summary || "No summary recorded."}</p>
      <p className="discover-meta">
        The fit combines evidence coverage for the offering or capability, how
        recent the signal is, and how many of its words appear in the offering
        description. Scoring settings version {match.scoringVersion}.
      </p>
    </>
  );
}

function EconomicsPanel({
  target,
  economics,
}: {
  target: Target;
  economics: Economics | null;
}) {
  return (
    <>
      <h3>Economics</h3>
      <EconomicsGrid target={target} economics={economics} />
      <p className="discover-meta">
        Unknown means no value is recorded. It is never treated as zero.
        {economics ? ` Figures are in ${economics.currency}.` : ""}
      </p>
    </>
  );
}

function FeasibilityPanel({ match }: { match: Match }) {
  const feasibility = match.feasibility;
  if (!feasibility) return <p>No feasibility assessment is recorded.</p>;
  return (
    <>
      <h3>Feasibility: {feasibility.status.toLowerCase()}</h3>
      {feasibility.reasons.length === 0 ? (
        <p>No blocking reasons.</p>
      ) : (
        <ul>
          {feasibility.reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      )}
      <ul className="discover-list">
        {feasibility.requirements.map((item) => (
          <li key={item.key}>
            {item.key}: {item.required ? "required" : "optional"},{" "}
            {item.state.toLowerCase()},{" "}
            {item.satisfied === null
              ? "unknown"
              : item.satisfied
                ? "satisfied"
                : "not satisfied"}
          </li>
        ))}
      </ul>
    </>
  );
}

function EvidencePanel({ signal, match }: { signal: Signal; match: Match }) {
  return (
    <>
      <h3>Signal source</h3>
      <p>
        {signal.sourceKind.replace(/_/g, " ").toLowerCase()} ·{" "}
        {signal.sourceReference ?? "No source reference recorded"}
      </p>
      <h3>Evidence for {match.target.name}</h3>
      {match.evidence.length === 0 ? (
        <p>No evidence records are linked yet.</p>
      ) : (
        <ul className="discover-list">
          {match.evidence.map((item, index) => (
            <li key={`${item.claim}-${index}`}>
              {item.claim} · {item.sourceKind.toLowerCase()}
              {item.sourceReference ? ` · ${item.sourceReference}` : ""} ·{" "}
              {day(item.observedAt)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function DecisionPanel({
  match,
  canDecide,
  pending,
  onDecision,
}: {
  match: Match;
  canDecide: boolean;
  pending: boolean;
  onDecision: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <>
      <h3>Decision</h3>
      {canDecide ? (
        <form className="discover-form" onSubmit={onDecision}>
          <fieldset>
            <legend>Decision</legend>
            {(
              Object.keys(decisionLabels) as (keyof typeof decisionLabels)[]
            ).map((action) => (
              <label key={action} className="discover-radio">
                <input
                  type="radio"
                  name="action"
                  value={action}
                  defaultChecked={action === "DEFER"}
                />
                {decisionLabels[action]}
              </label>
            ))}
          </fieldset>
          <label>
            Reason (5 to 500 characters)
            <textarea
              name="reason"
              required
              minLength={5}
              maxLength={500}
              rows={3}
            />
          </label>
          <button type="submit" disabled={pending}>
            Record decision
          </button>
        </form>
      ) : (
        <p>Only owners, admins and reviewers can record decisions.</p>
      )}
      <h3>Recorded decisions</h3>
      {match.decisions.length === 0 ? (
        <p>No decisions recorded yet.</p>
      ) : (
        <ul className="discover-list">
          {match.decisions.map((decision) => (
            <li key={decision.id}>
              {decisionLabels[decision.action]} on {day(decision.createdAt)}:{" "}
              {decision.reason}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function HistoryPanel({ signal, match }: { signal: Signal; match: Match }) {
  return (
    <>
      <h3>Signal revisions</h3>
      <ol className="discover-list">
        {signal.revisions.map((revision) => (
          <li key={revision.revision}>
            Revision {revision.revision}: {revision.title}, observed{" "}
            {day(revision.observedAt)}, recorded {day(revision.createdAt)}
          </li>
        ))}
      </ol>
      <h3>Decisions</h3>
      {match.decisions.length === 0 ? (
        <p>No decisions recorded yet.</p>
      ) : (
        <ol className="discover-list">
          {match.decisions.map((decision) => (
            <li key={decision.id}>
              {day(decision.createdAt)}: {decisionLabels[decision.action]}
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
