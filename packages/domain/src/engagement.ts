import { createHash } from "node:crypto";

export type DraftState =
  "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "REVOKED" | "DISPATCHED";
export type EngagementDraft = {
  id: string;
  tenantId: string;
  revision: number;
  destination: string;
  payload: string;
  costMicro: bigint;
  currency: string;
  policyVersion: string;
  expiresAt: Date;
  state: DraftState;
};

export function draftFingerprint(
  draft: Pick<
    EngagementDraft,
    | "tenantId"
    | "id"
    | "revision"
    | "destination"
    | "payload"
    | "costMicro"
    | "currency"
    | "policyVersion"
    | "expiresAt"
  >,
): string {
  const value = JSON.stringify({
    tenantId: draft.tenantId,
    draftId: draft.id,
    revision: draft.revision,
    destination: draft.destination,
    payload: draft.payload,
    costMicro: draft.costMicro.toString(),
    currency: draft.currency,
    policyVersion: draft.policyVersion,
    expiresAt: draft.expiresAt.toISOString(),
  });
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** An approval is valid only for the exact immutable payload, before expiry and with active consent. */
export function mayDispatch(
  draft: EngagementDraft,
  approvedFingerprint: string,
  now: Date,
  consentActive: boolean,
): boolean {
  return (
    draft.state === "APPROVED" &&
    consentActive &&
    draft.expiresAt > now &&
    draftFingerprint(draft) === approvedFingerprint
  );
}

export function mayTransitionDraft(from: DraftState, to: DraftState): boolean {
  const transitions: Record<DraftState, readonly DraftState[]> = {
    DRAFT: ["PENDING_APPROVAL"],
    PENDING_APPROVAL: ["DRAFT", "APPROVED", "REVOKED"],
    APPROVED: ["REVOKED", "DISPATCHED"],
    REVOKED: [],
    DISPATCHED: [],
  };
  return transitions[from].includes(to);
}
