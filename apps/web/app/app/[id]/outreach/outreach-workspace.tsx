"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

type Provider =
  | "EMAIL_SMTP"
  | "EMAIL_GMAIL"
  | "EMAIL_MICROSOFT"
  | "WHATSAPP_CLOUD"
  | "LINKEDIN_MANUAL";

export type ChannelConfig = {
  provider: Provider;
  channel: "EMAIL" | "WHATSAPP" | "LINKEDIN";
  enabled: boolean;
  verifiedUntil: string | null;
  credentialRef: string | null;
  senderIdentity: string | null;
  accountRef: string | null;
  hourlyLimit: number;
  dailyLimit: number;
  settings: Record<string, string>;
};

export type OutreachOverview = {
  channels: ChannelConfig[];
  killSwitch: boolean;
  readyToDispatch: {
    draftId: string;
    destination: string;
    payload: string;
    leadId: string | null;
    expiresAt: string;
  }[];
  manualQueue: {
    outboxId: string;
    destination: string;
    payload: string;
    createdAt: string;
  }[];
  recent: {
    outboxId: string;
    provider: Provider;
    channel: string;
    destination: string;
    status: string;
    attempts: number;
    lastError: string | null;
    providerReference: string | null;
    updatedAt: string;
    events: { event: string; detail: string; occurredAt: string }[];
  }[];
  suppressions: {
    id: string;
    channel: string;
    addressHint: string;
    reason: string;
    source: string;
    createdAt: string;
  }[];
  role: string;
};

type Props = {
  id: string;
  csrf: string;
  isOwner: boolean;
  canConfigure: boolean;
  canReview: boolean;
  data: OutreachOverview;
};

const providerLabels: Record<Provider, string> = {
  EMAIL_SMTP: "Email through your SMTP server",
  EMAIL_GMAIL: "Email through Google Workspace (Gmail API)",
  EMAIL_MICROSOFT: "Email through Microsoft 365 (Graph)",
  WHATSAPP_CLOUD: "WhatsApp (Meta Cloud API)",
  LINKEDIN_MANUAL: "LinkedIn (you send it by hand)",
};

const statusLabels: Record<string, string> = {
  PENDING: "Queued",
  IN_FLIGHT: "Sending",
  SENT: "Sent",
  UNKNOWN_OUTCOME: "Outcome unknown: check before resending",
  FAILED: "Not sent",
};

const errorLabels: Record<string, string> = {
  CHANNEL_NOT_READY: "Turn the channel on and record a verification first.",
  CONSENT_REQUIRED: "The lead has no current consent for outreach.",
  RECIPIENT_SUPPRESSED: "This recipient is on the suppression list.",
  APPROVAL_REQUIRED:
    "The draft needs a matching approval from a different member.",
  KILL_SWITCH_ENGAGED: "The engagement kill switch is on.",
  CHANNEL_ALREADY_ENABLED:
    "Another provider is already on for this channel. Turn it off first.",
  OUTREACH_WRITE_FORBIDDEN: "Your role cannot make this change.",
  DISPATCH_ALREADY_AUTHORIZED: "This draft was already dispatched.",
  RECIPIENT_INVALID: "The recipient address is not valid for this channel.",
  INVALID_OUTREACH: "Check the values and try again.",
  CSRF_REJECTED: "Your session expired. Refresh the page and try again.",
};

const lastErrorLabels: Record<string, string> = {
  RECIPIENT_SUPPRESSED: "Recipient unsubscribed or is suppressed",
  CREDENTIAL_MISSING: "The channel credential is not set on the worker",
  UNSUBSCRIBE_NOT_CONFIGURED: "Unsubscribe links are not configured",
  CANCELLED_BY_MEMBER: "Cancelled",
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

function profileUrl(destination: string): string | undefined {
  const value = destination.replace(/^linkedin:/i, "");
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      /(^|\.)linkedin\.com$/.test(url.hostname)
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function OutreachWorkspace({
  id,
  csrf,
  isOwner,
  canConfigure,
  canReview,
  data,
}: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [provider, setProvider] = useState<Provider>("EMAIL_SMTP");

  async function post(body: Record<string, unknown>, success: string) {
    if (pending) return null;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/outreach`, {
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
      setNotice(success);
      router.refresh();
      return payload.data ?? {};
    } catch {
      setError("The change could not be saved.");
      return null;
    } finally {
      setPending(false);
    }
  }

  function saveChannel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? "").trim();
    const settings: Record<string, string> = {};
    if (provider === "WHATSAPP_CLOUD") {
      if (text("templateName")) settings.templateName = text("templateName");
      if (text("templateLanguage"))
        settings.templateLanguage = text("templateLanguage");
    }
    const body: Record<string, unknown> = {
      operation: "set_channel",
      provider,
      enabled: fields.get("enabled") === "on",
      hourlyLimit: Number(text("hourlyLimit")),
      dailyLimit: Number(text("dailyLimit")),
      settings,
    };
    if (provider !== "LINKEDIN_MANUAL")
      body.credentialRef = text("credentialRef");
    if (provider.startsWith("EMAIL_"))
      body.senderIdentity = text("senderIdentity");
    if (provider === "WHATSAPP_CLOUD") body.accountRef = text("accountRef");
    void post(body, "Channel saved.");
  }

  function verify(channel: ChannelConfig) {
    const until = new Date(Date.now() + 30 * 86_400_000).toISOString();
    void post(
      {
        operation: "set_channel_verification",
        provider: channel.provider,
        verifiedUntil: until,
      },
      "Verification recorded for 30 days.",
    );
  }

  function suppress(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    void post(
      {
        operation: "suppress",
        channel: String(fields.get("channel")),
        address: String(fields.get("address") ?? "").trim(),
        reason: "MANUAL",
      },
      "Added to the suppression list.",
    ).then((done) => {
      if (done) form.reset();
    });
  }

  function lift(suppressionId: string) {
    const reason = window.prompt(
      "Why may this recipient be contacted again? (for example, written re-consent)",
    );
    if (!reason || reason.trim().length < 5) return;
    void post(
      { operation: "lift_suppression", suppressionId, reason: reason.trim() },
      "Suppression lifted.",
    );
  }

  function recordBounce(outboxId: string) {
    const detail = window.prompt("Bounce details (optional)") ?? "";
    void post(
      { operation: "record_bounce", outboxId, detail: detail.slice(0, 300) },
      "Bounce recorded; the address is now suppressed.",
    );
  }

  const now = Date.now();
  const configured = (p: Provider) =>
    data.channels.find((channel) => channel.provider === p);
  const current = configured(provider);

  return (
    <>
      {data.killSwitch && (
        <p className="discover-error" role="alert">
          The engagement kill switch is on. Nothing is dispatched or sent until
          it is turned off in Engagement.
        </p>
      )}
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

      <section className="discover-panel" aria-labelledby="dispatch-heading">
        <h2 id="dispatch-heading">Approved and ready to dispatch</h2>
        {data.readyToDispatch.length === 0 ? (
          <p>
            No approved channel drafts. Write a draft in Engagement addressed to
            email:, whatsapp: or linkedin:.
          </p>
        ) : (
          <ul className="sources-feed">
            {data.readyToDispatch.map((draft) => (
              <li key={draft.draftId} className="sources-item">
                <div className="sources-item-head">
                  <h3>{draft.destination}</h3>
                  <span className="sources-meta">
                    expires {formatTime(draft.expiresAt)}
                  </span>
                </div>
                <pre>{draft.payload}</pre>
                {canConfigure && (
                  <div className="sources-actions">
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() =>
                        void post(
                          { operation: "dispatch", draftId: draft.draftId },
                          "Dispatched. The worker sends it within the channel's limits.",
                        )
                      }
                    >
                      Dispatch
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="manual-heading">
        <h2 id="manual-heading">
          Send by hand on LinkedIn ({data.manualQueue.length})
        </h2>
        <p className="discover-note">
          LinkedIn does not allow automated messages for this use. Open the
          profile, send the approved text yourself, then mark it sent so it is
          tracked.
        </p>
        {data.manualQueue.length === 0 ? (
          <p>Nothing to send.</p>
        ) : (
          <ul className="sources-feed">
            {data.manualQueue.map((item) => {
              const href = profileUrl(item.destination);
              return (
                <li key={item.outboxId} className="sources-item">
                  <h3>
                    {href ? (
                      <a href={href} target="_blank" rel="noopener noreferrer">
                        {href}
                      </a>
                    ) : (
                      item.destination
                    )}
                  </h3>
                  <pre>{item.payload}</pre>
                  <div className="sources-actions">
                    <button
                      type="button"
                      className="secondary"
                      onClick={() =>
                        void navigator.clipboard?.writeText(item.payload)
                      }
                    >
                      Copy message
                    </button>
                    {canReview && (
                      <>
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() =>
                            void post(
                              {
                                operation: "mark_manual_sent",
                                outboxId: item.outboxId,
                              },
                              "Marked as sent.",
                            )
                          }
                        >
                          I sent it
                        </button>
                        <button
                          type="button"
                          className="secondary"
                          disabled={pending}
                          onClick={() =>
                            void post(
                              {
                                operation: "cancel_manual",
                                outboxId: item.outboxId,
                              },
                              "Cancelled.",
                            )
                          }
                        >
                          Cancel
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="recent-heading">
        <h2 id="recent-heading">Recent outreach</h2>
        {data.recent.length === 0 ? (
          <p>Nothing sent yet.</p>
        ) : (
          <ul className="discover-list">
            {data.recent.map((item) => (
              <li key={item.outboxId}>
                <div className="rescore-match-row">
                  <span>{item.destination}</span>
                  <span className="rescore-when">
                    {statusLabels[item.status] ?? item.status}
                    {item.lastError && item.status !== "SENT"
                      ? `: ${lastErrorLabels[item.lastError] ?? item.lastError}`
                      : ""}{" "}
                    · {formatTime(item.updatedAt)}
                  </span>
                  {canReview &&
                    item.channel === "EMAIL" &&
                    item.status === "SENT" && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending}
                        onClick={() => recordBounce(item.outboxId)}
                      >
                        Record bounce
                      </button>
                    )}
                </div>
                {item.events.length > 0 && (
                  <p className="sources-meta">
                    {item.events
                      .map(
                        (event) =>
                          `${event.event.toLowerCase()} ${formatTime(event.occurredAt)}`,
                      )
                      .join(" · ")}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="suppression-heading">
        <h2 id="suppression-heading">
          Do not contact ({data.suppressions.length})
        </h2>
        <p className="discover-note">
          Unsubscribes, opt-outs, bounces and complaints are added
          automatically. Only a hash of each address is stored.
        </p>
        {data.suppressions.length > 0 && (
          <ul className="discover-list">
            {data.suppressions.map((entry) => (
              <li key={entry.id} className="rescore-match-row">
                <span>
                  {entry.channel.toLowerCase()}:{" "}
                  {entry.addressHint || "(address hidden)"}
                </span>
                <span className="rescore-when">
                  {entry.reason.toLowerCase()} · {formatTime(entry.createdAt)}
                </span>
                {isOwner && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={pending}
                    onClick={() => lift(entry.id)}
                  >
                    Lift
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {canReview && (
          <form className="discover-form" onSubmit={suppress}>
            <label>
              Channel
              <select name="channel" defaultValue="EMAIL">
                <option value="EMAIL">Email</option>
                <option value="WHATSAPP">WhatsApp</option>
                <option value="LINKEDIN">LinkedIn</option>
              </select>
            </label>
            <label>
              Address, number or profile URL
              <input name="address" required maxLength={300} />
            </label>
            <button type="submit" disabled={pending}>
              Add to the list
            </button>
          </form>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="channels-heading">
        <h2 id="channels-heading">Channels</h2>
        <ul className="discover-list">
          {(Object.keys(providerLabels) as Provider[]).map((p) => {
            const channel = configured(p);
            const verified = channel?.verifiedUntil
              ? new Date(channel.verifiedUntil).getTime() > now
              : false;
            return (
              <li key={p} className="rescore-match-row">
                <span>{providerLabels[p]}</span>
                <span className="rescore-when">
                  {!channel
                    ? "Not set up"
                    : `${channel.enabled ? "On" : "Off"} · ${p === "LINKEDIN_MANUAL" ? "manual" : verified ? `verified until ${formatTime(channel.verifiedUntil)}` : "not verified"} · ${channel.hourlyLimit}/hour, ${channel.dailyLimit}/day`}
                </span>
                {canConfigure && channel && p !== "LINKEDIN_MANUAL" && (
                  <button
                    type="button"
                    className="secondary"
                    disabled={pending}
                    onClick={() => verify(channel)}
                  >
                    Record verification
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {canConfigure && (
          <form className="discover-form" onSubmit={saveChannel} key={provider}>
            <h3>Set up a channel</h3>
            <label>
              Provider
              <select
                value={provider}
                onChange={(event) =>
                  setProvider(event.target.value as Provider)
                }
              >
                {(Object.keys(providerLabels) as Provider[]).map((p) => (
                  <option key={p} value={p}>
                    {providerLabels[p]}
                  </option>
                ))}
              </select>
            </label>
            {provider !== "LINKEDIN_MANUAL" && (
              <label>
                Credential name on the worker
                <input
                  name="credentialRef"
                  required
                  pattern="[A-Z][A-Z0-9_]{1,47}"
                  defaultValue={current?.credentialRef ?? ""}
                  placeholder="ACME_SMTP"
                />
              </label>
            )}
            {provider.startsWith("EMAIL_") && (
              <label>
                Send as
                <input
                  name="senderIdentity"
                  required
                  maxLength={200}
                  defaultValue={current?.senderIdentity ?? ""}
                  placeholder="Acme Advisors <hello@acme.example>"
                />
              </label>
            )}
            {provider === "WHATSAPP_CLOUD" && (
              <>
                <label>
                  Phone number ID
                  <input
                    name="accountRef"
                    required
                    pattern="[0-9A-Za-z_-]{1,64}"
                    defaultValue={current?.accountRef ?? ""}
                  />
                </label>
                <label>
                  Approved template name
                  <input
                    name="templateName"
                    pattern="[a-z0-9_]{1,512}"
                    defaultValue={current?.settings.templateName ?? ""}
                  />
                </label>
                <label>
                  Template language
                  <input
                    name="templateLanguage"
                    pattern="[a-z]{2,3}(_[A-Z]{2})?"
                    defaultValue={current?.settings.templateLanguage ?? "en"}
                  />
                </label>
              </>
            )}
            <label>
              Per hour
              <input
                name="hourlyLimit"
                type="number"
                min={1}
                max={1000}
                required
                defaultValue={current?.hourlyLimit ?? 20}
              />
            </label>
            <label>
              Per day
              <input
                name="dailyLimit"
                type="number"
                min={1}
                max={10000}
                required
                defaultValue={current?.dailyLimit ?? 100}
              />
            </label>
            <label className="rescore-toggle">
              <input
                type="checkbox"
                name="enabled"
                defaultChecked={current?.enabled ?? false}
              />
              On
            </label>
            <p className="discover-note">
              {provider === "LINKEDIN_MANUAL"
                ? "LinkedIn messages are never sent automatically; they wait in the manual queue above."
                : "Credentials are never entered here. An operator sets OUTREACH_CREDENTIAL_ followed by the credential name on the worker, as JSON. After a test send, record a verification."}
            </p>
            <button type="submit" disabled={pending}>
              Save channel
            </button>
          </form>
        )}
      </section>
    </>
  );
}
