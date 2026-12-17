"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";

export type AgentTool = {
  key: string;
  riskClass: "READ" | "INTERNAL_WRITE" | "EXTERNAL_EFFECT";
  approvalCategory: string | null;
  description: string;
  enabled: boolean;
};

export type AgentArtifact = {
  id: string;
  runId: string;
  ordinal: number;
  kind: string;
  title: string;
  content: Record<string, unknown>;
  status: "DRAFT" | "DISCARDED" | "APPLIED";
  createdAt: string;
};

export type ApprovalRequest = {
  id: string;
  runId: string;
  toolKey: string;
  category: string;
  artifactId: string | null;
  payload: Record<string, unknown>;
  payloadHash: string;
  status:
    | "PENDING"
    | "APPROVED"
    | "REJECTED"
    | "EXECUTED"
    | "EXECUTION_FAILED"
    | "MANUAL_ACTION";
  reason: string | null;
  decidedAt: string | null;
  executedAt: string | null;
  result: Record<string, unknown> | null;
  requestedAt: string;
};

export type AgentOverview = {
  tools: AgentTool[];
  artifacts: AgentArtifact[];
  approvals: ApprovalRequest[];
  role: string;
};

type Props = {
  id: string;
  csrf: string;
  canConfigure: boolean;
  isOwner: boolean;
  data: AgentOverview;
  leads: { id: string; displayName: string }[];
};

const riskLabels: Record<AgentTool["riskClass"], string> = {
  READ: "Reads workspace data",
  INTERNAL_WRITE: "Writes drafts inside the workspace",
  EXTERNAL_EFFECT: "Affects the outside world: always needs approval",
};

const categoryLabels: Record<string, string> = {
  PUBLISH_OFFERING: "Publish an offering",
  SEND_OUTREACH: "Send outreach",
  FINANCIAL_COMMITMENT: "Financial commitment (owner only)",
  EXTERNAL_SYSTEM: "Change an external system",
  SHARE_CONFIDENTIAL: "Share confidential information",
  ACCEPT_CONTRACT: "Accept a contract (owner only)",
};

const statusLabels: Record<ApprovalRequest["status"], string> = {
  PENDING: "Waiting for a decision",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  EXECUTED: "Approved and carried out",
  EXECUTION_FAILED: "Approved, but carrying it out failed",
  MANUAL_ACTION: "Approved: a person must carry it out",
};

const errorLabels: Record<string, string> = {
  APPROVAL_HASH_MISMATCH:
    "The request changed after you opened it. Refresh and review it again.",
  OWNER_APPROVAL_REQUIRED: "Only the workspace owner can decide this.",
  AGENT_WRITE_FORBIDDEN: "Your role cannot decide approvals.",
  APPROVAL_NOT_PENDING: "Someone already decided this request.",
  CSRF_REJECTED: "Your session expired. Refresh the page and try again.",
};

function formatTime(value: string | null) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function ApprovalPreview({ request }: { request: ApprovalRequest }) {
  const payload = request.payload;
  if (request.category === "SEND_OUTREACH") {
    return (
      <div className="agent-preview">
        <p>
          <strong>Channel:</strong> {text(payload.channel) || "Email"}
        </p>
        <p>
          <strong>Subject:</strong> {text(payload.subject)}
        </p>
        <pre>{text(payload.body)}</pre>
      </div>
    );
  }
  if (
    request.category === "PUBLISH_OFFERING" &&
    payload.offering &&
    typeof payload.offering === "object"
  ) {
    const offering = payload.offering as Record<string, unknown>;
    return (
      <dl className="agent-preview">
        {["name", "sku", "category", "unitCode", "currency", "description"].map(
          (key) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{text(offering[key])}</dd>
            </div>
          ),
        )}
      </dl>
    );
  }
  return (
    <div className="agent-preview">
      <p>
        <strong>Action:</strong> {text(payload.action)}
      </p>
      <p>
        <strong>Goal:</strong> {text(payload.goal)}
      </p>
      {text(payload.objective) && <p>{text(payload.objective)}</p>}
      <p className="discover-note">
        Approving records the decision. Demandda does not carry this out
        automatically.
      </p>
    </div>
  );
}

function ArtifactBody({ artifact }: { artifact: AgentArtifact }) {
  const content = artifact.content;
  if (artifact.kind === "REPORT") return <pre>{text(content.markdown)}</pre>;
  if (artifact.kind === "OUTREACH_DRAFT") {
    return (
      <>
        <p>
          <strong>Subject:</strong> {text(content.subject)}
        </p>
        <pre>{text(content.body)}</pre>
      </>
    );
  }
  if (artifact.kind === "PROPOSAL_DRAFT" && Array.isArray(content.sections)) {
    return (
      <>
        {(content.sections as { heading: string; body: string }[]).map(
          (section) => (
            <div key={section.heading}>
              <h4>{section.heading}</h4>
              <p>{section.body}</p>
            </div>
          ),
        )}
      </>
    );
  }
  if (artifact.kind === "PRICING_RECOMMENDATION") {
    return (
      <>
        <p>
          <strong>Recommended:</strong> {text(content.recommendedPrice)}
        </p>
        <p className="discover-note">{text(content.note)}</p>
      </>
    );
  }
  return <pre>{JSON.stringify(content, null, 2)}</pre>;
}

export function AgentWorkspace({
  id,
  csrf,
  canConfigure,
  isOwner,
  data,
  leads,
}: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [handoffs, setHandoffs] = useState<
    Record<string, { leadId: string; destination: string }>
  >({});

  async function post(url: string, body: Record<string, unknown>) {
    if (pending) return null;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body),
      });
      const payload = (await response.json().catch(() => ({}))) as {
        code?: string;
        data?: Record<string, unknown>;
      };
      if (!response.ok) {
        setError(
          (payload.code && errorLabels[payload.code]) ??
            "The change could not be saved.",
        );
        return null;
      }
      router.refresh();
      return payload.data ?? {};
    } catch {
      setError("The change could not be saved.");
      return null;
    } finally {
      setPending(false);
    }
  }

  async function toggleTool(tool: AgentTool) {
    const done = await post(`/api/v1/workspaces/${id}/ai`, {
      operation: "set_tool_enabled",
      toolKey: tool.key,
      enabled: !tool.enabled,
    });
    if (done)
      setNotice(`${tool.key} ${tool.enabled ? "turned off" : "turned on"}.`);
  }

  async function decide(
    request: ApprovalRequest,
    decision: "APPROVE" | "REJECT",
  ) {
    const handoff = handoffs[request.id];
    const done = await post(`/api/v1/workspaces/${id}/agent`, {
      operation: "decide",
      approvalId: request.id,
      decision,
      expectedHash: request.payloadHash,
      ...(decision === "APPROVE" &&
      handoff?.leadId &&
      handoff.destination.trim()
        ? {
            handoff: {
              leadId: handoff.leadId,
              destination: handoff.destination.trim(),
            },
          }
        : {}),
    });
    if (done) {
      const status = done.status as ApprovalRequest["status"] | undefined;
      setNotice(status ? statusLabels[status] : "Decision saved.");
    }
  }

  async function discard(artifact: AgentArtifact) {
    const done = await post(`/api/v1/workspaces/${id}/agent`, {
      operation: "discard_artifact",
      artifactId: artifact.id,
    });
    if (done) setNotice("Draft discarded.");
  }

  const pendingRequests = data.approvals.filter(
    (request) => request.status === "PENDING",
  );
  const decidedRequests = data.approvals.filter(
    (request) => request.status !== "PENDING",
  );
  const groups: AgentTool["riskClass"][] = [
    "READ",
    "INTERNAL_WRITE",
    "EXTERNAL_EFFECT",
  ];

  return (
    <>
      {error && (
        <p className="discover-error" role="alert">
          {error}
        </p>
      )}
      {notice && (
        <p className="discover-status" role="status">
          {notice}
        </p>
      )}

      <section className="discover-panel" aria-labelledby="approvals-heading">
        <h2 id="approvals-heading">
          Waiting for approval ({pendingRequests.length})
        </h2>
        {pendingRequests.length === 0 ? (
          <p>Nothing is waiting.</p>
        ) : (
          <ul className="sources-feed">
            {pendingRequests.map((request) => {
              const ownerOnly = [
                "FINANCIAL_COMMITMENT",
                "ACCEPT_CONTRACT",
              ].includes(request.category);
              const allowed = canConfigure && (!ownerOnly || isOwner);
              return (
                <li key={request.id} className="sources-item">
                  <div className="sources-item-head">
                    <h3>
                      {categoryLabels[request.category] ?? request.category}
                    </h3>
                    <span className="sources-meta">
                      {formatTime(request.requestedAt)}
                    </span>
                  </div>
                  <p className="sources-meta">
                    Requested by tool {request.toolKey}
                  </p>
                  <ApprovalPreview request={request} />
                  {request.category === "SEND_OUTREACH" && allowed && (
                    <div className="discover-form">
                      <label>
                        Lead
                        <select
                          value={handoffs[request.id]?.leadId ?? ""}
                          onChange={(event) =>
                            setHandoffs((current) => ({
                              ...current,
                              [request.id]: {
                                leadId: event.target.value,
                                destination:
                                  current[request.id]?.destination ?? "",
                              },
                            }))
                          }
                        >
                          <option value="">Choose later in Engagement</option>
                          {leads.map((lead) => (
                            <option key={lead.id} value={lead.id}>
                              {lead.displayName}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label>
                        Send to
                        <input
                          placeholder="email:name@example.com"
                          maxLength={300}
                          value={handoffs[request.id]?.destination ?? ""}
                          onChange={(event) =>
                            setHandoffs((current) => ({
                              ...current,
                              [request.id]: {
                                leadId: current[request.id]?.leadId ?? "",
                                destination: event.target.value,
                              },
                            }))
                          }
                        />
                      </label>
                      <p className="discover-note">
                        Approving with a lead creates a draft in Engagement. A
                        different member must still review it, and the lead must
                        have consented, before it can be dispatched.
                      </p>
                    </div>
                  )}
                  {allowed ? (
                    <div className="sources-actions">
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => void decide(request, "APPROVE")}
                      >
                        Approve
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending}
                        onClick={() => void decide(request, "REJECT")}
                      >
                        Reject
                      </button>
                    </div>
                  ) : (
                    <p className="discover-note">
                      {ownerOnly
                        ? "Only the workspace owner can decide this."
                        : "An owner or administrator decides this."}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {decidedRequests.length > 0 && (
          <details>
            <summary>Decided ({decidedRequests.length})</summary>
            <ul className="discover-list">
              {decidedRequests.map((request) => (
                <li key={request.id}>
                  <strong>
                    {categoryLabels[request.category] ?? request.category}
                  </strong>
                  : {statusLabels[request.status]}
                  {request.decidedAt
                    ? `, ${formatTime(request.decidedAt)}`
                    : ""}
                  {request.result && text(request.result.note) && (
                    <p className="discover-note">{text(request.result.note)}</p>
                  )}
                  {request.result && text(request.result.code) && (
                    <p className="discover-error">
                      Reason: {text(request.result.code)}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="artifacts-heading">
        <h2 id="artifacts-heading">Drafts and reports</h2>
        <p className="discover-note">
          Drafts are written from templates using your workspace data. Review
          and edit them before using them anywhere.
        </p>
        {data.artifacts.length === 0 ? (
          <p>
            No drafts yet. Run the AI employee with drafting tools turned on.
          </p>
        ) : (
          <ul className="sources-feed">
            {data.artifacts.map((artifact) => (
              <li key={artifact.id} className="sources-item">
                <div className="sources-item-head">
                  <h3>{artifact.title}</h3>
                  <span className="sources-meta">
                    {artifact.status === "DRAFT"
                      ? "Draft"
                      : artifact.status === "APPLIED"
                        ? "Used"
                        : "Discarded"}
                  </span>
                </div>
                <details>
                  <summary>Show</summary>
                  <ArtifactBody artifact={artifact} />
                </details>
                {canConfigure && artifact.status === "DRAFT" && (
                  <div className="sources-actions">
                    <button
                      type="button"
                      className="secondary"
                      disabled={pending}
                      onClick={() => void discard(artifact)}
                    >
                      Discard
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="tools-heading">
        <h2 id="tools-heading">Tools</h2>
        <p className="discover-note">
          Every tool is off until turned on. A run can only use tools that are
          on.
        </p>
        {groups.map((group) => (
          <div key={group}>
            <h3>{riskLabels[group]}</h3>
            <ul className="discover-list">
              {data.tools
                .filter((tool) => tool.riskClass === group)
                .map((tool) => (
                  <li key={tool.key} className="rescore-match-row">
                    <span>
                      <strong>{tool.key}</strong>: {tool.description}
                      {tool.approvalCategory
                        ? ` (${categoryLabels[tool.approvalCategory] ?? tool.approvalCategory})`
                        : ""}
                    </span>
                    <span className="rescore-when">
                      {tool.enabled ? "On" : "Off"}
                    </span>
                    {canConfigure && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending}
                        onClick={() => void toggleTool(tool)}
                      >
                        {tool.enabled ? "Turn off" : "Turn on"}
                      </button>
                    )}
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </section>
    </>
  );
}
