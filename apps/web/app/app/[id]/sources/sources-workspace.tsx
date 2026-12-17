"use client";
import { useRouter } from "next/navigation";
import { useState, type ChangeEvent, type FormEvent } from "react";

export type DemandSource = {
  id: string;
  kind:
    "RSS" | "OPEN_DATA_CKAN" | "PROCUREMENT_OCDS" | "HTTP_JSON" | "CSV_IMPORT";
  category: string;
  name: string;
  url: string | null;
  enabled: boolean;
  pollIntervalMinutes: number;
  maxItemsPerPoll: number;
  credentialRef: string | null;
  termsConfirmedAt: string;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  consecutiveFailures: number;
  lastErrorCode: string | null;
  newCount: number;
};

export type PollRun = {
  id: string;
  sourceId: string;
  status: "RUNNING" | "SUCCEEDED" | "FAILED";
  fetched: number;
  stored: number;
  duplicates: number;
  skipped: number;
  errorCode: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type SourcesData = { sources: DemandSource[]; runs: PollRun[] };

export type DiscoveredSignal = {
  id: string;
  sourceId: string;
  sourceName: string;
  sourceCategory: string;
  url: string;
  title: string;
  excerpt: string;
  publishedAt: string | null;
  industry: string | null;
  geography: string[];
  demandCategory: string;
  confidenceBps: number;
  evidence: { kind: string; text: string }[];
  matches: {
    targetKind: "OFFERING" | "CAPABILITY";
    targetId: string;
    name: string;
    fitScore: number;
  }[];
  status: "NEW" | "PROMOTED" | "DISMISSED";
  demandSignalId: string | null;
  discoveredAt: string;
};

type Props = {
  id: string;
  csrf: string;
  canConfigure: boolean;
  canDismiss: boolean;
  canPromote: boolean;
  data: SourcesData;
  feed: DiscoveredSignal[];
};

const kindLabels: Record<DemandSource["kind"], string> = {
  RSS: "News or announcement feed (RSS/Atom)",
  OPEN_DATA_CKAN: "Government open-data portal (CKAN)",
  PROCUREMENT_OCDS: "Public procurement releases (OCDS)",
  HTTP_JSON: "Search API or licensed provider (JSON)",
  CSV_IMPORT: "Authorised CRM export (CSV import)",
};

const categoryLabels: Record<string, string> = {
  NEWS: "Public news",
  GOVERNMENT_OPEN_DATA: "Government open data",
  PUBLIC_PROCUREMENT: "Public procurement",
  INDUSTRY_REPORT: "Industry report",
  COMPANY_ANNOUNCEMENT: "Company announcement",
  CRM_IMPORT: "CRM import",
  SEARCH_API: "Search API",
  MARKET_INTELLIGENCE: "Licensed market intelligence",
};

const defaultCategory: Record<DemandSource["kind"], string> = {
  RSS: "NEWS",
  OPEN_DATA_CKAN: "GOVERNMENT_OPEN_DATA",
  PROCUREMENT_OCDS: "PUBLIC_PROCUREMENT",
  HTTP_JSON: "SEARCH_API",
  CSV_IMPORT: "CRM_IMPORT",
};

const demandLabels: Record<string, string> = {
  TENDER: "Tender or RFP",
  REGULATORY: "Regulatory change",
  EXPANSION: "Expansion",
  FUNDING: "Funding",
  PARTNERSHIP: "Partnership",
  HIRING: "Hiring",
  DEMAND_TREND: "Demand trend",
  GENERAL: "General",
};

const errorLabels: Record<string, string> = {
  ROBOTS_DISALLOWED:
    "The site's robots.txt does not allow this feed to be fetched.",
  CREDENTIAL_MISSING: "The credential is not configured on the worker.",
  CONFIG_INVALID: "The source settings are invalid.",
  PARSE_FAILED: "The response could not be read.",
  AUTO_DISABLED: "Turned off after ten failed polls in a row.",
  FETCH_TIMEOUT: "The source did not respond in time.",
  FETCH_HTTP_ERROR: "The source returned an error.",
  FETCH_BLOCKED_URL: "The URL is not allowed.",
  FETCH_BLOCKED_ADDRESS: "The URL resolves to a private address.",
  FETCH_RESPONSE_TOO_LARGE: "The response was too large.",
  LEASE_EXPIRED: "The worker stopped during the poll; it was recovered.",
};

const requestErrors: Record<string, string> = {
  SOURCES_WRITE_FORBIDDEN: "Your role cannot make this change.",
  DISCOVER_WRITE_FORBIDDEN: "Your role cannot add signals to the pipeline.",
  TERMS_NOT_CONFIRMED: "Confirm that the workspace may use this source.",
  INVALID_SOURCES: "Check the source details and try again.",
  CSV_INVALID: "The CSV could not be read. Check the column names.",
  CSV_TOO_LARGE:
    "The CSV is too large. Import up to 500 rows (1 MB) at a time.",
  SOURCE_NOT_IMPORTABLE: "Only CRM import sources accept CSV files.",
  DISCOVERED_NOT_FOUND: "That item was already handled.",
  WORKSPACE_SUSPENDED: "This workspace is suspended.",
  CSRF_REJECTED: "Your session expired. Refresh the page and try again.",
};

function formatTime(value: string | null) {
  if (!value) return "Never";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Unknown"
    : date.toLocaleString(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
      });
}

function safeUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}

export function SourcesWorkspace({
  id,
  csrf,
  canConfigure,
  canDismiss,
  canPromote,
  data,
  feed,
}: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [items, setItems] = useState(feed);
  const [status, setStatus] = useState<DiscoveredSignal["status"]>("NEW");
  const [minConfidence, setMinConfidence] = useState("0");
  const [chosen, setChosen] = useState<Record<string, string[]>>({});
  const [kind, setKind] = useState<DemandSource["kind"]>("RSS");
  const [csvText, setCsvText] = useState("");

  const csvSources = data.sources.filter(
    (source) => source.kind === "CSV_IMPORT",
  );
  const sourceName = new Map(
    data.sources.map((source) => [source.id, source.name]),
  );

  async function post(body: Record<string, unknown>, success: string) {
    if (pending) return null;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/sources`, {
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
          (payload.code && requestErrors[payload.code]) ??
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

  async function loadFeed(
    nextStatus: DiscoveredSignal["status"],
    nextMin: string,
  ) {
    setStatus(nextStatus);
    setMinConfidence(nextMin);
    const query = new URLSearchParams({
      status: nextStatus,
      minConfidenceBps: nextMin,
    });
    try {
      const response = await fetch(
        `/api/v1/workspaces/${id}/sources/feed?${query.toString()}`,
        { cache: "no-store" },
      );
      if (!response.ok) {
        setError("Discovered demand could not be loaded.");
        return;
      }
      const payload = (await response.json()) as {
        data: { signals: DiscoveredSignal[] };
      };
      setItems(payload.data.signals);
    } catch {
      setError("Discovered demand could not be loaded.");
    }
  }

  async function handlePromote(item: DiscoveredSignal) {
    const done = await post(
      {
        operation: "promote",
        discoveredId: item.id,
        targetIds: chosen[item.id] ?? [],
      },
      "Added to the demand pipeline. Review it on the Discover page.",
    );
    if (done)
      setItems((current) => current.filter((entry) => entry.id !== item.id));
  }

  async function handleDismiss(item: DiscoveredSignal) {
    const done = await post(
      { operation: "dismiss", discoveredId: item.id },
      "Dismissed.",
    );
    if (done)
      setItems((current) => current.filter((entry) => entry.id !== item.id));
  }

  function toggleTarget(itemId: string, targetId: string, checked: boolean) {
    setChosen((current) => {
      const existing = current[itemId] ?? [];
      const next = checked
        ? [...existing, targetId]
        : existing.filter((value) => value !== targetId);
      return { ...current, [itemId]: next };
    });
  }

  function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const text = (name: string) => String(fields.get(name) ?? "").trim();
    const config: Record<string, unknown> = {};
    if (kind !== "CSV_IMPORT") config.url = text("url");
    if (kind === "OPEN_DATA_CKAN" && text("query"))
      config.query = text("query");
    if (kind === "HTTP_JSON") {
      const map: Record<string, string> = {
        title: text("fieldTitle"),
        url: text("fieldUrl"),
      };
      for (const [key, name] of [
        ["itemsPath", "fieldItems"],
        ["summary", "fieldSummary"],
        ["publishedAt", "fieldDate"],
      ]) {
        if (text(name)) map[key] = text(name);
      }
      config.fields = map;
      if (text("authHeader")) config.authHeader = text("authHeader");
    }
    const body: Record<string, unknown> = {
      operation: "create_source",
      kind,
      category: text("category") || defaultCategory[kind],
      name: text("name"),
      config,
      termsConfirmed: fields.get("terms") === "on",
    };
    if (kind !== "CSV_IMPORT") {
      body.pollIntervalMinutes = Number(text("interval"));
      body.maxItemsPerPoll = Number(text("maxItems"));
    }
    if (kind === "HTTP_JSON" && text("credentialRef"))
      body.credentialRef = text("credentialRef");
    void post(
      body,
      "Source added. The worker polls it within a few minutes.",
    ).then((done) => {
      if (done) form.reset();
    });
  }

  function handleToggle(source: DemandSource) {
    void post(
      {
        operation: "update_source",
        sourceId: source.id,
        enabled: !source.enabled,
        pollIntervalMinutes: source.pollIntervalMinutes,
        maxItemsPerPoll: source.maxItemsPerPoll,
      },
      source.enabled ? "Source paused." : "Source resumed.",
    );
  }

  function handleArchive(source: DemandSource) {
    if (
      !window.confirm(
        `Remove “${source.name}”? Discovered items stay in the feed.`,
      )
    )
      return;
    void post(
      { operation: "archive_source", sourceId: source.id },
      "Source removed.",
    );
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file) return;
    if (file.size > 1_000_000) {
      setError(requestErrors.CSV_TOO_LARGE);
      return;
    }
    setCsvText(await file.text());
  }

  function handleImport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const text = (name: string) => String(fields.get(name) ?? "").trim();
    const mapping: Record<string, string> = {
      title: text("colTitle"),
      url: text("colUrl"),
    };
    if (text("colSummary")) mapping.summary = text("colSummary");
    if (text("colDate")) mapping.publishedAt = text("colDate");
    void post(
      {
        operation: "import_csv",
        sourceId: text("sourceId"),
        csv: csvText,
        mapping,
      },
      "CSV imported. New rows appear in the discovered demand feed.",
    ).then((done) => {
      if (done) {
        setCsvText("");
        void loadFeed("NEW", minConfidence);
      }
    });
  }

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

      <section className="discover-panel" aria-labelledby="feed-heading">
        <h2 id="feed-heading">Discovered demand</h2>
        <p className="discover-note">
          Items found by your sources, scored against your offerings and
          capabilities. Only the link, title, a short excerpt and the evidence
          are kept, with email addresses and phone numbers removed. Nothing
          enters your pipeline until someone adds it.
        </p>
        <div className="discover-form sources-filter">
          <label>
            Show
            <select
              value={status}
              onChange={(event) =>
                void loadFeed(
                  event.target.value as DiscoveredSignal["status"],
                  minConfidence,
                )
              }
            >
              <option value="NEW">New</option>
              <option value="PROMOTED">Added to pipeline</option>
              <option value="DISMISSED">Dismissed</option>
            </select>
          </label>
          <label>
            Minimum confidence
            <select
              value={minConfidence}
              onChange={(event) => void loadFeed(status, event.target.value)}
            >
              <option value="0">Any</option>
              <option value="4000">40% or more</option>
              <option value="6000">60% or more</option>
              <option value="8000">80% or more</option>
            </select>
          </label>
        </div>
        {items.length === 0 ? (
          <p>No discovered demand here yet.</p>
        ) : (
          <ul className="sources-feed">
            {items.map((item) => {
              const href = safeUrl(item.url);
              return (
                <li key={item.id} className="sources-item">
                  <div className="sources-item-head">
                    <h3>
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {item.title}
                        </a>
                      ) : (
                        item.title
                      )}
                    </h3>
                    <span
                      className="sources-confidence"
                      aria-label={`Confidence ${Math.round(item.confidenceBps / 100)} percent`}
                    >
                      {Math.round(item.confidenceBps / 100)}%
                    </span>
                  </div>
                  <p className="sources-meta">
                    {item.sourceName} ·{" "}
                    {categoryLabels[item.sourceCategory] ?? item.sourceCategory}{" "}
                    ·{" "}
                    {item.publishedAt
                      ? `published ${formatTime(item.publishedAt)}`
                      : "no publication date"}
                  </p>
                  <ul className="sources-chips" aria-label="Classification">
                    <li>
                      {demandLabels[item.demandCategory] ?? item.demandCategory}
                    </li>
                    {item.industry && (
                      <li>{item.industry.replace(/_/g, " ").toLowerCase()}</li>
                    )}
                    {item.geography.map((code) => (
                      <li key={code}>{code}</li>
                    ))}
                  </ul>
                  {item.excerpt && <p>{item.excerpt}</p>}
                  {item.evidence.length > 0 && (
                    <details>
                      <summary>Why this was flagged</summary>
                      <ul>
                        {item.evidence.map((entry, index) => (
                          <li key={`${entry.kind}-${index}`}>{entry.text}</li>
                        ))}
                      </ul>
                    </details>
                  )}
                  {item.status === "NEW" && (
                    <fieldset className="sources-matches">
                      <legend>Suggested matches</legend>
                      {item.matches.length === 0 ? (
                        <p>
                          No offering or capability shares terms with this item.
                        </p>
                      ) : (
                        item.matches.map((match) => (
                          <label key={match.targetId}>
                            <input
                              type="checkbox"
                              disabled={!canPromote}
                              checked={(chosen[item.id] ?? []).includes(
                                match.targetId,
                              )}
                              onChange={(event) =>
                                toggleTarget(
                                  item.id,
                                  match.targetId,
                                  event.target.checked,
                                )
                              }
                            />
                            {match.name} (
                            {match.targetKind === "OFFERING"
                              ? "offering"
                              : "capability"}
                            ), fit {match.fitScore}/100
                          </label>
                        ))
                      )}
                    </fieldset>
                  )}
                  {item.status === "NEW" && (canPromote || canDismiss) && (
                    <div className="sources-actions">
                      {canPromote && (
                        <button
                          type="button"
                          disabled={pending}
                          onClick={() => void handlePromote(item)}
                        >
                          Add to pipeline
                          {(chosen[item.id] ?? []).length > 0
                            ? ` with ${(chosen[item.id] ?? []).length} match(es)`
                            : ""}
                        </button>
                      )}
                      {canDismiss && (
                        <button
                          type="button"
                          className="secondary"
                          disabled={pending}
                          onClick={() => void handleDismiss(item)}
                        >
                          Dismiss
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="discover-panel" aria-labelledby="sources-heading">
        <h2 id="sources-heading">Sources</h2>
        {data.sources.length === 0 ? (
          <p>No sources yet.</p>
        ) : (
          <ul className="discover-list sources-list">
            {data.sources.map((source) => (
              <li key={source.id}>
                <div className="sources-item-head">
                  <h3>{source.name}</h3>
                  <span>{source.enabled ? "On" : "Paused"}</span>
                </div>
                <p className="sources-meta">
                  {kindLabels[source.kind]} ·{" "}
                  {categoryLabels[source.category] ?? source.category}
                  {source.url ? ` · ${source.url}` : ""}
                </p>
                {source.kind !== "CSV_IMPORT" && (
                  <p className="sources-meta">
                    Last polled {formatTime(source.lastPolledAt)}
                    {source.enabled && source.nextPollAt
                      ? ` · next ${formatTime(source.nextPollAt)}`
                      : ""}{" "}
                    · every{" "}
                    {source.pollIntervalMinutes >= 60
                      ? `${source.pollIntervalMinutes / 60} h`
                      : `${source.pollIntervalMinutes} min`}
                  </p>
                )}
                {source.lastErrorCode && (
                  <p className="discover-error">
                    {errorLabels[source.lastErrorCode] ??
                      `Last poll failed (${source.lastErrorCode}).`}
                    {source.consecutiveFailures > 1
                      ? ` ${source.consecutiveFailures} failures in a row.`
                      : ""}
                  </p>
                )}
                <p className="sources-meta">
                  {source.newCount} new item(s) waiting
                </p>
                {canConfigure && (
                  <div className="sources-actions">
                    {source.kind !== "CSV_IMPORT" && (
                      <button
                        type="button"
                        className="secondary"
                        disabled={pending}
                        onClick={() => handleToggle(source)}
                      >
                        {source.enabled ? "Pause" : "Resume"}
                      </button>
                    )}
                    <button
                      type="button"
                      className="secondary"
                      disabled={pending}
                      onClick={() => handleArchive(source)}
                    >
                      Remove
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {data.runs.length > 0 && (
          <details>
            <summary>Recent polls</summary>
            <div className="rescore-table-wrap">
              <table className="rescore-runs">
                <thead>
                  <tr>
                    <th scope="col">Started</th>
                    <th scope="col">Source</th>
                    <th scope="col">Result</th>
                    <th scope="col">Found</th>
                    <th scope="col">New</th>
                    <th scope="col">Already seen</th>
                  </tr>
                </thead>
                <tbody>
                  {data.runs.map((run) => (
                    <tr key={run.id}>
                      <td>{formatTime(run.startedAt)}</td>
                      <td>
                        {sourceName.get(run.sourceId) ?? "Removed source"}
                      </td>
                      <td>
                        {run.status === "FAILED"
                          ? (errorLabels[run.errorCode ?? ""] ??
                            `Failed (${run.errorCode})`)
                          : run.status === "RUNNING"
                            ? "Running"
                            : "Succeeded"}
                      </td>
                      <td>{run.fetched}</td>
                      <td>{run.stored}</td>
                      <td>{run.duplicates}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}

        {canConfigure && (
          <form className="discover-form sources-add" onSubmit={handleCreate}>
            <h3>Add a source</h3>
            <label>
              Type
              <select
                name="kind"
                value={kind}
                onChange={(event) =>
                  setKind(event.target.value as DemandSource["kind"])
                }
              >
                {Object.entries(kindLabels).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Name
              <input name="name" required minLength={2} maxLength={120} />
            </label>
            {kind !== "CSV_IMPORT" && (
              <>
                <label>
                  Category
                  <select
                    name="category"
                    key={kind}
                    defaultValue={defaultCategory[kind]}
                  >
                    {Object.entries(categoryLabels)
                      .filter(([value]) => value !== "CRM_IMPORT")
                      .map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
                <label>
                  {kind === "OPEN_DATA_CKAN"
                    ? "Portal address (HTTPS)"
                    : "Feed or API address (HTTPS)"}
                  <input
                    name="url"
                    type="url"
                    required
                    pattern="https://.*"
                    maxLength={2048}
                    placeholder="https://"
                  />
                </label>
              </>
            )}
            {kind === "OPEN_DATA_CKAN" && (
              <label>
                Search terms
                <input name="query" maxLength={200} />
              </label>
            )}
            {kind === "HTTP_JSON" && (
              <>
                <label>
                  Items path (for example data.results)
                  <input name="fieldItems" maxLength={100} />
                </label>
                <label>
                  Title field
                  <input name="fieldTitle" required maxLength={100} />
                </label>
                <label>
                  Link field
                  <input name="fieldUrl" required maxLength={100} />
                </label>
                <label>
                  Summary field
                  <input name="fieldSummary" maxLength={100} />
                </label>
                <label>
                  Date field
                  <input name="fieldDate" maxLength={100} />
                </label>
                <label>
                  Credential name on the worker (optional)
                  <input
                    name="credentialRef"
                    pattern="[A-Z][A-Z0-9_]{1,47}"
                    maxLength={48}
                    placeholder="MARKET_API"
                  />
                </label>
                <label>
                  Credential header (optional)
                  <input
                    name="authHeader"
                    maxLength={64}
                    placeholder="authorization"
                  />
                </label>
              </>
            )}
            {kind !== "CSV_IMPORT" && (
              <>
                <label>
                  Check every
                  <select name="interval" defaultValue="360">
                    <option value="60">Hour</option>
                    <option value="360">6 hours</option>
                    <option value="1440">Day</option>
                    <option value="10080">Week</option>
                  </select>
                </label>
                <label>
                  Items per check
                  <input
                    name="maxItems"
                    type="number"
                    min={1}
                    max={200}
                    defaultValue={50}
                    required
                  />
                </label>
              </>
            )}
            <label className="sources-terms">
              <input type="checkbox" name="terms" required />I confirm this
              workspace is permitted to use this source under its terms, licence
              and usage limits
              {kind === "CSV_IMPORT"
                ? ", and that the CRM data may be used for this purpose"
                : ""}
              .
            </label>
            {kind === "HTTP_JSON" && (
              <p className="discover-note">
                API keys are never entered here. An operator sets the key on the
                worker as SOURCE_CREDENTIAL_ followed by the credential name.
              </p>
            )}
            <button type="submit" disabled={pending}>
              Add source
            </button>
          </form>
        )}
      </section>

      {canConfigure && (
        <section className="discover-panel" aria-labelledby="import-heading">
          <h2 id="import-heading">Import a CRM export</h2>
          {csvSources.length === 0 ? (
            <p>Add a source of type “Authorised CRM export” first.</p>
          ) : (
            <form className="discover-form" onSubmit={handleImport}>
              <label>
                Import into
                <select name="sourceId" required>
                  {csvSources.map((source) => (
                    <option key={source.id} value={source.id}>
                      {source.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                CSV file (up to 500 rows)
                <input
                  type="file"
                  accept=".csv,text/csv"
                  onChange={(event) => void handleFile(event)}
                />
              </label>
              <label>
                Title column
                <input
                  name="colTitle"
                  required
                  defaultValue="title"
                  maxLength={100}
                />
              </label>
              <label>
                Link column
                <input
                  name="colUrl"
                  required
                  defaultValue="url"
                  maxLength={100}
                />
              </label>
              <label>
                Notes column
                <input name="colSummary" maxLength={100} />
              </label>
              <label>
                Date column
                <input name="colDate" maxLength={100} />
              </label>
              <button type="submit" disabled={pending || csvText === ""}>
                Import
              </button>
            </form>
          )}
        </section>
      )}
    </>
  );
}
