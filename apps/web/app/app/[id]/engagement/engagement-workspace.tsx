"use client";
import { useState, type FormEvent } from "react";

export type EngagementLead = {
  id: string;
  displayName: string;
  sourceKind: string;
  attribution: string;
  stage: string;
  revision: number;
  updatedAt: string;
};

export type EngagementDraft = {
  id: string;
  leadId: string | null;
  destination: string;
  costMicro: string;
  currency: string;
  expiresAt: string;
  envelopeSha256: string;
  review: { decision: string; reviewerId: string } | null;
  dispatched: boolean;
};

export type EngagementData = {
  leads: EngagementLead[];
  drafts: EngagementDraft[];
  consents: { leadId: string; status: string; recordedAt: string }[];
  outbox: {
    id: string;
    status: string;
    attempts: number;
    providerReference: string | null;
    lastError: string | null;
    updatedAt: string;
  }[];
  killSwitch: { engaged: boolean; reason: string };
  connectors: {
    provider: string;
    enabled: boolean;
    verifiedUntil: string | null;
    live: boolean;
  }[];
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  canReview: boolean;
  canGovern: boolean;
  data: EngagementData;
};

const stages = [
  "NEW",
  "QUALIFYING",
  "QUALIFIED",
  "QUOTED",
  "BOOKED",
  "WON",
  "LOST",
  "DISQUALIFIED",
];

const errorMessages: Record<string, string> = {
  INVALID_ENGAGEMENT: "Check the entries and try again.",
  ENGAGEMENT_WRITE_FORBIDDEN: "Your role cannot make this change.",
  LEAD_NOT_FOUND: "That lead was not found.",
  LEAD_TRANSITION_INVALID:
    "That stage change is not allowed from the current stage.",
  AI_CONFLICT: "The lead changed since you loaded it. Refresh and try again.",
  DRAFT_NOT_FOUND: "That draft was not found.",
  SEPARATION_OF_DUTIES:
    "A draft cannot be approved by the person who wrote it.",
  DRAFT_EXPIRED: "That draft has expired. Create a new draft.",
  APPROVAL_REQUIRED: "Approve this exact draft before dispatch.",
  DISPATCH_ALREADY_AUTHORIZED: "This draft is already queued for dispatch.",
  KILL_SWITCH_ENGAGED:
    "The kill switch is on. Nothing is dispatched until it is off.",
  CONNECTOR_UNVERIFIED:
    "The NRITAX.AI connector is not verified and enabled for this workspace.",
  CONSENT_REQUIRED:
    "Recorded consent for this lead is required before dispatch.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  CSRF_REJECTED: "Your session has changed. Sign in again.",
  ENGAGEMENT_SERVICE_UNAVAILABLE:
    "The engagement service is unavailable. Try again shortly.",
  WORKSPACE_SERVICE_UNAVAILABLE: "The workspace service is unavailable.",
};

const digits = /^[0-9]{1,16}$/;
const currencyCode = /^[A-Z]{3}$/;

function when(iso: string) {
  return new Date(iso).toLocaleString("en-GB", { timeZone: "UTC" }) + " UTC";
}

export function EngagementWorkspace({
  id,
  csrf,
  canEdit,
  canReview,
  canGovern,
  data,
}: Props) {
  const [state, setState] = useState<EngagementData>(data);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [leadName, setLeadName] = useState("");
  const [leadSource, setLeadSource] = useState("REFERRAL");
  const [leadAttribution, setLeadAttribution] = useState("");
  const [moveLead, setMoveLead] = useState("");
  const [moveStage, setMoveStage] = useState("QUALIFYING");
  const [consentLead, setConsentLead] = useState("");
  const [consentStatus, setConsentStatus] = useState("GRANTED");
  const [consentSource, setConsentSource] = useState("");
  const [draftLead, setDraftLead] = useState("");
  const [draftDestination, setDraftDestination] = useState("");
  const [draftPayload, setDraftPayload] = useState("");
  const [draftCost, setDraftCost] = useState("0");
  const [draftCurrency, setDraftCurrency] = useState("INR");
  const [draftExpiry, setDraftExpiry] = useState("");

  const nritax = state.connectors.find((c) => c.provider === "NRITAX_AI");
  const connectorLive = nritax?.live === true;

  async function refresh() {
    const response = await fetch(`/api/v1/workspaces/${id}/engagement`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (response.ok) {
      const body = (await response.json()) as { data: EngagementData };
      setState(body.data);
    }
  }

  async function act(operation: string, payload: Record<string, unknown>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/engagement`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-csrf-token": csrf },
        credentials: "same-origin",
        body: JSON.stringify({ operation, ...payload }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        code?: string;
        data?: Record<string, unknown>;
      };
      if (!response.ok) {
        setError(
          errorMessages[body.code ?? ""] ?? "The change could not be saved.",
        );
        return null;
      }
      await refresh();
      return body.data ?? {};
    } catch {
      setError(
        "The change could not be saved. Check your connection and try again.",
      );
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function createLead(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const created = await act("create_lead", {
      displayName: leadName,
      sourceKind: leadSource,
      attribution: leadAttribution,
    });
    if (created) {
      setLeadName("");
      setLeadAttribution("");
      setNotice("Lead added at the NEW stage.");
    }
  }

  async function transition(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const lead = state.leads.find((l) => l.id === moveLead);
    if (!lead) {
      setError("Choose a lead.");
      return;
    }
    if (
      await act("transition_lead", {
        leadId: lead.id,
        revision: lead.revision,
        toStage: moveStage,
      })
    ) {
      setNotice("Stage updated.");
    }
  }

  async function recordConsent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      await act("record_consent", {
        leadId: consentLead,
        status: consentStatus,
        source: consentSource,
      })
    ) {
      setConsentSource("");
      setNotice("Consent recorded in the history.");
    }
  }

  async function createDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!digits.test(draftCost)) {
      setError("Enter the cost as whole micro-units, digits only.");
      return;
    }
    if (!currencyCode.test(draftCurrency)) {
      setError("Enter the currency as three capital letters.");
      return;
    }
    const expiresAt = draftExpiry ? new Date(draftExpiry).toISOString() : "";
    const created = await act("create_draft", {
      leadId: draftLead || undefined,
      destination: draftDestination,
      payload: draftPayload,
      costMicro: draftCost,
      currency: draftCurrency,
      policyVersion: "v1",
      expiresAt,
    });
    if (created) {
      setDraftPayload("");
      setNotice(
        "Draft created. Its envelope is fixed; a reviewer must approve it before dispatch.",
      );
    }
  }

  async function review(draftId: string, decision: "APPROVE" | "REJECT") {
    if (await act("review_draft", { draftId, decision })) {
      setNotice(decision === "APPROVE" ? "Draft approved." : "Draft rejected.");
    }
  }

  async function dispatch(draftId: string) {
    if (await act("dispatch_draft", { draftId })) {
      setNotice("Queued for dispatch through the outbox.");
    }
  }

  async function setKillSwitch(engaged: boolean) {
    const reason = engaged ? "Engaged from the engagement page" : "";
    if (await act("set_kill_switch", { engaged, reason })) {
      setNotice(engaged ? "Kill switch engaged." : "Kill switch released.");
    }
  }

  async function enableConnector() {
    if (await act("set_connector", { provider: "NRITAX_AI", enabled: true })) {
      setNotice("Connector enabled.");
    }
  }

  return (
    <div className="engagement-workspace">
      <section aria-labelledby="connector-heading">
        <h2 id="connector-heading">Connector</h2>
        <p
          className={connectorLive ? "engagement-live" : "engagement-disabled"}
        >
          <strong>NRITAX.AI: {connectorLive ? "enabled" : "disabled"}.</strong>{" "}
          {connectorLive
            ? "Dispatch goes through the outbox while the kill switch is off."
            : "Drafts can be prepared and approved, but nothing is sent until the connector is authorized, verified and enabled."}
        </p>
        {canGovern && (
          <button
            type="button"
            disabled={busy || !nritax?.verifiedUntil || nritax?.enabled}
            onClick={enableConnector}
          >
            Enable connector
          </button>
        )}
      </section>

      <section aria-labelledby="kill-heading">
        <h2 id="kill-heading">Kill switch</h2>
        <p>
          {state.killSwitch.engaged
            ? `Engaged${state.killSwitch.reason ? `: ${state.killSwitch.reason}` : ""}. Nothing dispatches.`
            : "Off. Approved drafts can dispatch."}
        </p>
        {canGovern && (
          <button
            type="button"
            disabled={busy}
            onClick={() => setKillSwitch(!state.killSwitch.engaged)}
          >
            {state.killSwitch.engaged
              ? "Release kill switch"
              : "Engage kill switch"}
          </button>
        )}
      </section>

      {notice && <p role="status">{notice}</p>}
      {error && (
        <p role="alert" className="assistant-error">
          {error}
        </p>
      )}

      <section aria-labelledby="pipeline-heading">
        <h2 id="pipeline-heading">Lead pipeline</h2>
        {state.leads.length === 0 ? (
          <p>No leads yet.</p>
        ) : (
          <table>
            <caption>Leads, most recently changed first</caption>
            <thead>
              <tr>
                <th scope="col">Lead</th>
                <th scope="col">Source</th>
                <th scope="col">Stage</th>
                <th scope="col">Updated</th>
              </tr>
            </thead>
            <tbody>
              {state.leads.map((lead) => (
                <tr key={lead.id}>
                  <td>{lead.displayName}</td>
                  <td>{lead.sourceKind}</td>
                  <td>{lead.stage}</td>
                  <td>{when(lead.updatedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        {canEdit && (
          <form onSubmit={createLead} aria-labelledby="lead-form-heading">
            <h3 id="lead-form-heading">Add a lead</h3>
            <label htmlFor="lead-name">Lead name</label>
            <input
              id="lead-name"
              value={leadName}
              onChange={(e) => setLeadName(e.target.value)}
              required
              minLength={2}
              maxLength={120}
            />
            <label htmlFor="lead-source">Source</label>
            <select
              id="lead-source"
              value={leadSource}
              onChange={(e) => setLeadSource(e.target.value)}
            >
              <option value="REFERRAL">Referral</option>
              <option value="WEBSITE">Website</option>
              <option value="PARTNER">Partner</option>
              <option value="OUTBOUND">Outbound</option>
              <option value="OTHER">Other</option>
            </select>
            <label htmlFor="lead-attribution">Attribution (optional)</label>
            <input
              id="lead-attribution"
              value={leadAttribution}
              onChange={(e) => setLeadAttribution(e.target.value)}
              maxLength={120}
            />
            <button type="submit" disabled={busy}>
              Add lead
            </button>
          </form>
        )}

        {canEdit && state.leads.length > 0 && (
          <form onSubmit={transition} aria-labelledby="move-form-heading">
            <h3 id="move-form-heading">Move a lead</h3>
            <label htmlFor="move-lead">Lead</label>
            <select
              id="move-lead"
              value={moveLead}
              onChange={(e) => setMoveLead(e.target.value)}
              required
            >
              <option value="">Choose a lead</option>
              {state.leads.map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.displayName} ({lead.stage})
                </option>
              ))}
            </select>
            <label htmlFor="move-stage">New stage</label>
            <select
              id="move-stage"
              value={moveStage}
              onChange={(e) => setMoveStage(e.target.value)}
            >
              {stages.map((stage) => (
                <option key={stage} value={stage}>
                  {stage}
                </option>
              ))}
            </select>
            <button type="submit" disabled={busy}>
              Move lead
            </button>
          </form>
        )}
      </section>

      {canEdit && state.leads.length > 0 && (
        <section aria-labelledby="consent-heading">
          <h2 id="consent-heading">Consent</h2>
          <form onSubmit={recordConsent}>
            <label htmlFor="consent-lead">Lead</label>
            <select
              id="consent-lead"
              value={consentLead}
              onChange={(e) => setConsentLead(e.target.value)}
              required
            >
              <option value="">Choose a lead</option>
              {state.leads.map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.displayName}
                </option>
              ))}
            </select>
            <label htmlFor="consent-status">Consent</label>
            <select
              id="consent-status"
              value={consentStatus}
              onChange={(e) => setConsentStatus(e.target.value)}
            >
              <option value="GRANTED">Granted</option>
              <option value="WITHDRAWN">Withdrawn</option>
            </select>
            <label htmlFor="consent-source">Where consent was given</label>
            <input
              id="consent-source"
              value={consentSource}
              onChange={(e) => setConsentSource(e.target.value)}
              required
              maxLength={120}
            />
            <button type="submit" disabled={busy}>
              Record consent
            </button>
          </form>
        </section>
      )}

      <section aria-labelledby="drafts-heading">
        <h2 id="drafts-heading">Approval inbox</h2>
        <p>
          Each draft is approved against its exact envelope hash. Editing
          creates a new draft, so an earlier approval never carries over.
        </p>
        {state.drafts.length === 0 ? (
          <p>No drafts yet.</p>
        ) : (
          <ul className="engagement-drafts">
            {state.drafts.map((draft) => (
              <li key={draft.id}>
                <p>
                  <strong>To {draft.destination}</strong> · cost{" "}
                  {draft.costMicro} micro-{draft.currency} · expires{" "}
                  {when(draft.expiresAt)}
                </p>
                <p>
                  Envelope SHA-256 <code>{draft.envelopeSha256}</code>
                </p>
                <p>
                  {draft.dispatched
                    ? "Queued for dispatch."
                    : draft.review
                      ? `Review: ${draft.review.decision === "APPROVE" ? "approved" : "rejected"}.`
                      : "Awaiting review."}
                </p>
                {canReview && !draft.review && (
                  <div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => review(draft.id, "APPROVE")}
                    >
                      Approve this draft
                    </button>{" "}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => review(draft.id, "REJECT")}
                    >
                      Reject this draft
                    </button>
                  </div>
                )}
                {canGovern &&
                  draft.review?.decision === "APPROVE" &&
                  !draft.dispatched && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => dispatch(draft.id)}
                    >
                      Queue for dispatch
                    </button>
                  )}
              </li>
            ))}
          </ul>
        )}

        {canEdit && (
          <form onSubmit={createDraft} aria-labelledby="draft-form-heading">
            <h3 id="draft-form-heading">New draft</h3>
            <label htmlFor="draft-lead">Lead (needed for dispatch)</label>
            <select
              id="draft-lead"
              value={draftLead}
              onChange={(e) => setDraftLead(e.target.value)}
            >
              <option value="">No lead</option>
              {state.leads.map((lead) => (
                <option key={lead.id} value={lead.id}>
                  {lead.displayName}
                </option>
              ))}
            </select>
            <label htmlFor="draft-destination">Destination</label>
            <input
              id="draft-destination"
              value={draftDestination}
              onChange={(e) => setDraftDestination(e.target.value)}
              required
              minLength={3}
              maxLength={200}
            />
            <label htmlFor="draft-payload">Message</label>
            <textarea
              id="draft-payload"
              value={draftPayload}
              onChange={(e) => setDraftPayload(e.target.value)}
              required
              maxLength={4000}
            />
            <label htmlFor="draft-cost">Cost in micro-units</label>
            <input
              id="draft-cost"
              value={draftCost}
              onChange={(e) => setDraftCost(e.target.value)}
              inputMode="numeric"
              required
            />
            <label htmlFor="draft-currency">Currency</label>
            <input
              id="draft-currency"
              value={draftCurrency}
              onChange={(e) => setDraftCurrency(e.target.value.toUpperCase())}
              maxLength={3}
              required
            />
            <label htmlFor="draft-expiry">Expires (UTC, within 30 days)</label>
            <input
              id="draft-expiry"
              type="datetime-local"
              value={draftExpiry}
              onChange={(e) => setDraftExpiry(e.target.value)}
              required
            />
            <button type="submit" disabled={busy}>
              Create draft
            </button>
          </form>
        )}
      </section>

      <section aria-labelledby="outbox-heading">
        <h2 id="outbox-heading">Outbox</h2>
        {state.outbox.length === 0 ? (
          <p>Nothing queued.</p>
        ) : (
          <ul>
            {state.outbox.map((row) => (
              <li key={row.id}>
                {row.status} · attempts {row.attempts}
                {row.providerReference
                  ? ` · reference ${row.providerReference}`
                  : ""}
                {row.lastError ? ` · ${row.lastError}` : ""}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
