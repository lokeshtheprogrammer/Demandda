import {
  classifySignal,
  dedupeKey,
  matchAgainstTwin,
  parseCkan,
  parseFeed,
  parseMappedJson,
  parseOcds,
  robotsAllows,
  toCandidate,
  type FieldMap,
  type RawItem,
  type SourceCategory,
  type TwinVocabulary,
} from "@demandda/domain/demand-discovery";
import { safeFetch, SafeFetchError } from "./safe-fetch.js";
import type { QueryDb, Refusal } from "./rescore.js";

// Automatic demand discovery connectors. The worker fetches only the endpoint a
// member configured (and confirmed the workspace may use), honours robots.txt
// for public web resources, throttles requests per host, and stores structured
// metadata only. Every write carries the poll's fence.

export type SourceKind =
  "RSS" | "OPEN_DATA_CKAN" | "PROCUREMENT_OCDS" | "HTTP_JSON" | "CSV_IMPORT";

export type SourceConfig = {
  url?: string;
  query?: string;
  authHeader?: string;
  authScheme?: string;
  fields?: FieldMap;
};

export type ClaimedSource = {
  id: string;
  kind: SourceKind;
  category: SourceCategory;
  name: string;
  config: SourceConfig;
  credentialRef: string | null;
  maxItems: number;
};

export type SourceClaim = {
  ok: true;
  runId: string;
  fenceToken: number;
  source: ClaimedSource;
  twin: TwinVocabulary;
};

export type StoredItem = {
  dedupeKey: string;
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
};

export type SourceStore = {
  due(limit: number): Promise<{ tenantId: string; sourceId: string }[]>;
  claim(
    tenantId: string,
    sourceId: string,
    worker: string,
    leaseSeconds: number,
  ): Promise<SourceClaim | Refusal>;
  store(
    tenantId: string,
    runId: string,
    fence: number,
    items: StoredItem[],
  ): Promise<{ ok: true; stored: number; duplicates: number } | Refusal>;
  finish(
    tenantId: string,
    runId: string,
    fence: number,
    status: "SUCCEEDED" | "FAILED",
    fetched: number,
    stored: number,
    duplicates: number,
    skipped: number,
    errorCode: string | null,
  ): Promise<{ ok: true } | Refusal>;
};

/** A configuration or policy failure. The poll is recorded as FAILED with this code. */
export class SourceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SourceError";
  }
}

const unrecognised = (fn: string) =>
  new Error(`${fn}: unrecognised result from guarded function`);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function callJson(
  db: QueryDb,
  fn: string,
  sql: string,
  params: unknown[],
) {
  const { rows } = await db.query<{ result: unknown }>(sql, params);
  const result = rows[0]?.result;
  if (!isRecord(result)) throw unrecognised(fn);
  return result;
}

const refusal = (result: Record<string, unknown>): Refusal | null =>
  typeof result.code === "string" ? { ok: false, code: result.code } : null;

export function postgresSourceStore(db: QueryDb): SourceStore {
  return {
    async due(limit) {
      const { rows } = await db.query<{ tenant_id: string; source_id: string }>(
        "SELECT due_tenant_id::text AS tenant_id, due_source_id::text AS source_id FROM public.worker_sources_due($1::integer)",
        [limit],
      );
      return rows.map((row) => ({
        tenantId: row.tenant_id,
        sourceId: row.source_id,
      }));
    },
    async claim(tenantId, sourceId, worker, leaseSeconds) {
      const fn = "worker_source_claim";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_source_claim($1::uuid, $2::uuid, $3, $4::integer) AS result",
        [tenantId, sourceId, worker, leaseSeconds],
      );
      const refused = refusal(result);
      if (refused) return refused;
      const data = result.data;
      if (
        !isRecord(data) ||
        typeof data.runId !== "string" ||
        typeof data.fenceToken !== "number" ||
        !isRecord(data.source) ||
        typeof data.source.kind !== "string" ||
        !isRecord(data.source.config) ||
        typeof data.source.maxItems !== "number" ||
        !isRecord(data.twin) ||
        !Array.isArray(data.twin.targets)
      ) {
        throw unrecognised(fn);
      }
      return {
        ok: true,
        runId: data.runId,
        fenceToken: data.fenceToken,
        source: data.source as unknown as ClaimedSource,
        twin: data.twin as unknown as TwinVocabulary,
      };
    },
    async store(tenantId, runId, fence, items) {
      const fn = "worker_source_store";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_source_store($1::uuid, $2::uuid, $3::bigint, $4::jsonb) AS result",
        [tenantId, runId, fence, JSON.stringify(items)],
      );
      const refused = refusal(result);
      if (refused) return refused;
      const data = result.data;
      if (
        !isRecord(data) ||
        typeof data.stored !== "number" ||
        typeof data.duplicates !== "number"
      ) {
        throw unrecognised(fn);
      }
      return { ok: true, stored: data.stored, duplicates: data.duplicates };
    },
    async finish(
      tenantId,
      runId,
      fence,
      status,
      fetched,
      stored,
      duplicates,
      skipped,
      errorCode,
    ) {
      const fn = "worker_source_finish";
      const result = await callJson(
        db,
        fn,
        "SELECT public.worker_source_finish($1::uuid, $2::uuid, $3::bigint, $4, $5::integer, $6::integer, $7::integer, $8::integer, $9) AS result",
        [
          tenantId,
          runId,
          fence,
          status,
          fetched,
          stored,
          duplicates,
          skipped,
          errorCode,
        ],
      );
      const refused = refusal(result);
      if (refused) return refused;
      if (!isRecord(result.data)) throw unrecognised(fn);
      return { ok: true };
    },
  };
}

// --- Requests ------------------------------------------------------------------------

export type SourceRequest = {
  url: string;
  headers: Record<string, string>;
  checkRobots: boolean;
  format: "xml" | "json";
};

const CREDENTIAL_PREFIX = "SOURCE_CREDENTIAL_";

function httpsUrl(value: unknown): URL {
  if (typeof value !== "string") throw new SourceError("CONFIG_INVALID");
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") throw new SourceError("CONFIG_INVALID");
    return url;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    throw new SourceError("CONFIG_INVALID");
  }
}

/**
 * Parses SOURCE_CREDENTIAL_<ref>: JSON {"tenantIds": [...], "allowedHosts": [...],
 * "apiKey": "..."}. A credential not bound to this tenant is refused.
 */
export function boundCredential(
  raw: string | undefined,
  tenantId: string,
):
  | { ok: true; apiKey: string; allowedHosts: string[] }
  | { ok: false; code: string } {
  if (!raw) return { ok: false, code: "CREDENTIAL_MISSING" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: "CREDENTIAL_INVALID" };
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.apiKey !== "string" ||
    parsed.apiKey === ""
  ) {
    return { ok: false, code: "CREDENTIAL_INVALID" };
  }
  const tenants = Array.isArray(parsed.tenantIds) ? parsed.tenantIds : [];
  if (!tenants.includes(tenantId))
    return { ok: false, code: "CREDENTIAL_NOT_BOUND" };
  const hosts = Array.isArray(parsed.allowedHosts)
    ? parsed.allowedHosts
        .filter((host): host is string => typeof host === "string")
        .map((host) => host.toLowerCase())
    : [];
  if (hosts.length === 0)
    return { ok: false, code: "CREDENTIAL_HOST_NOT_ALLOWED" };
  return { ok: true, apiKey: parsed.apiKey, allowedHosts: hosts };
}

/** Builds the single request a source poll makes. Credentials come from env only. */
export function buildSourceRequest(
  source: Pick<ClaimedSource, "kind" | "config" | "credentialRef" | "maxItems">,
  env: Record<string, string | undefined>,
  tenantId: string,
): SourceRequest {
  const config = source.config ?? {};
  const base = httpsUrl(config.url);
  switch (source.kind) {
    case "RSS":
      return { url: base.href, headers: {}, checkRobots: true, format: "xml" };
    case "PROCUREMENT_OCDS":
      return { url: base.href, headers: {}, checkRobots: true, format: "json" };
    case "OPEN_DATA_CKAN": {
      const params = new URLSearchParams({
        q: typeof config.query === "string" ? config.query : "",
        rows: String(source.maxItems),
        sort: "metadata_modified desc",
      });
      const root = base.href.replace(/\/+$/, "");
      return {
        url: `${root}/api/3/action/package_search?${params.toString()}`,
        headers: {},
        checkRobots: true,
        format: "json",
      };
    }
    case "HTTP_JSON": {
      const headers: Record<string, string> = {};
      if (source.credentialRef) {
        // The operator binds each credential to the tenants allowed to use it
        // and the hosts it may be sent to, so a tenant cannot name another
        // tenant's key or send a key to a server of its choosing.
        const credential = boundCredential(
          env[CREDENTIAL_PREFIX + source.credentialRef],
          tenantId,
        );
        if (!credential.ok) throw new SourceError(credential.code);
        if (!credential.allowedHosts.includes(base.host.toLowerCase())) {
          throw new SourceError("CREDENTIAL_HOST_NOT_ALLOWED");
        }
        const secret = credential.apiKey;
        const name = (config.authHeader ?? "authorization").toLowerCase();
        if (!/^[a-z0-9-]{1,64}$/.test(name))
          throw new SourceError("CONFIG_INVALID");
        headers[name] = config.authScheme
          ? `${config.authScheme} ${secret}`
          : secret;
      }
      // A licensed API is governed by its contract, not by robots.txt.
      return { url: base.href, headers, checkRobots: false, format: "json" };
    }
    default:
      throw new SourceError("SOURCE_NOT_POLLABLE");
  }
}

function parseBody(
  source: ClaimedSource,
  request: SourceRequest,
  body: Buffer,
): RawItem[] {
  const text = body.toString("utf8");
  if (request.format === "xml") return parseFeed(text);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new SourceError("PARSE_FAILED");
  }
  switch (source.kind) {
    case "OPEN_DATA_CKAN":
      return parseCkan(json, source.config.url ?? "");
    case "PROCUREMENT_OCDS":
      return parseOcds(json, request.url);
    case "HTTP_JSON": {
      const fields = source.config.fields;
      if (
        !fields ||
        typeof fields.title !== "string" ||
        typeof fields.url !== "string"
      ) {
        throw new SourceError("CONFIG_INVALID");
      }
      return parseMappedJson(json, fields);
    }
    default:
      throw new SourceError("SOURCE_NOT_POLLABLE");
  }
}

// --- Fetching --------------------------------------------------------------------------

export type FetchResult = {
  status: number;
  finalUrl: string;
  contentType: string | null;
  body: Buffer;
};
export type SourceFetch = (
  url: string,
  options?: { headers?: Record<string, string>; maxBytes?: number },
) => Promise<FetchResult>;

/** The production fetcher: SSRF-safe, size-capped, credentials scoped to the origin. */
export const defaultSourceFetch: SourceFetch = (url, options = {}) =>
  safeFetch(url, {
    extraHeaders: options.headers,
    maxBytes: options.maxBytes ?? 2_000_000,
    timeoutMs: 15_000,
  });

/** Spaces requests to one host by a minimum interval, across polls in this process. */
export class HostThrottle {
  private readonly last = new Map<string, number>();
  constructor(
    private readonly minIntervalMs: number,
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly clock: () => number = Date.now,
  ) {}
  async wait(url: string) {
    const host = new URL(url).host;
    const previous = this.last.get(host);
    const now = this.clock();
    if (previous !== undefined && now - previous < this.minIntervalMs) {
      await this.sleep(this.minIntervalMs - (now - previous));
    }
    this.last.set(host, this.clock());
  }
}

export const ROBOTS_AGENT = "DemanddaBot";

async function robotsPermit(fetch: SourceFetch, url: string): Promise<boolean> {
  const target = new URL(url);
  let robots = "";
  try {
    const response = await fetch(`${target.origin}/robots.txt`, {
      maxBytes: 200_000,
    });
    robots = response.body.toString("utf8");
  } catch {
    // No reachable robots.txt means no published restriction.
    return true;
  }
  return robotsAllows(robots, ROBOTS_AGENT, target.pathname + target.search);
}

function fetchErrorCode(error: unknown): string | null {
  if (error instanceof SafeFetchError) return `FETCH_${error.code}`;
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string" && /^[A-Z][A-Z_]{1,40}$/.test(code))
      return `FETCH_${code}`;
  }
  return null;
}

// --- Polling -----------------------------------------------------------------------------

export type PollSummary =
  | {
      status: "SUCCEEDED";
      fetched: number;
      stored: number;
      duplicates: number;
      skipped: number;
    }
  | { status: "FAILED" | "SKIPPED" | "ABANDONED"; code: string };

export type PollOptions = {
  store: SourceStore;
  tenantId: string;
  sourceId: string;
  worker: string;
  leaseSeconds: number;
  now: () => Date;
  fetch: SourceFetch;
  env: Record<string, string | undefined>;
  throttle?: HostThrottle;
  log: (event: Record<string, unknown>) => void;
};

const OWNERSHIP_LOST = new Set([
  "LEASE_EXPIRED",
  "FENCE_REJECTED",
  "RUN_NOT_RUNNING",
  "RUN_NOT_FOUND",
]);
const STORE_BATCH = 100;
const MATCHES_PER_ITEM = 5;

class OwnershipLost extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

function toStoredItem(
  raw: RawItem,
  claim: SourceClaim,
  now: Date,
): StoredItem | null {
  const candidate = toCandidate(raw, now);
  if (!candidate) return null;
  const classification = classifySignal(
    candidate,
    claim.twin,
    claim.source.category,
    now,
  );
  const matches = matchAgainstTwin(
    candidate,
    claim.twin,
    now,
    MATCHES_PER_ITEM,
  ).map(({ targetKind, targetId, name, fitScore }) => ({
    targetKind,
    targetId,
    name,
    fitScore,
  }));
  return {
    dedupeKey: dedupeKey(claim.source.id, candidate),
    url: candidate.url,
    title: candidate.title,
    excerpt: candidate.excerpt,
    publishedAt: candidate.publishedAt,
    industry: classification.industry,
    geography: classification.geography,
    demandCategory: classification.demandCategory,
    confidenceBps: classification.confidenceBps,
    evidence: classification.evidence,
    matches,
  };
}

/** Polls one source from claim to finish. */
export async function pollSource(options: PollOptions): Promise<PollSummary> {
  const { store, tenantId, log } = options;
  const claim = await store.claim(
    tenantId,
    options.sourceId,
    options.worker,
    options.leaseSeconds,
  );
  if (!claim.ok) {
    log({ event: "source_claim_refused", code: claim.code });
    return { status: "SKIPPED", code: claim.code };
  }
  const { runId, fenceToken } = claim;
  const finishFailed = async (code: string): Promise<PollSummary> => {
    const finished = await store.finish(
      tenantId,
      runId,
      fenceToken,
      "FAILED",
      0,
      0,
      0,
      0,
      code,
    );
    if (!finished.ok) throw new OwnershipLost(finished.code);
    log({ event: "source_poll_failed", runId, code });
    return { status: "FAILED", code };
  };

  try {
    let raw: RawItem[];
    try {
      const request = buildSourceRequest(claim.source, options.env, tenantId);
      if (request.checkRobots) {
        await options.throttle?.wait(request.url);
        if (!(await robotsPermit(options.fetch, request.url))) {
          throw new SourceError("ROBOTS_DISALLOWED");
        }
      }
      await options.throttle?.wait(request.url);
      const response = await options.fetch(request.url, {
        headers: request.headers,
      });
      raw = parseBody(claim.source, request, response.body);
    } catch (error) {
      if (error instanceof SourceError) return await finishFailed(error.code);
      const code = fetchErrorCode(error);
      if (code) return await finishFailed(code);
      throw error;
    }

    const now = options.now();
    const fetched = raw.length;
    const items: StoredItem[] = [];
    let skipped = 0;
    for (const entry of raw.slice(0, claim.source.maxItems)) {
      const item = toStoredItem(entry, claim, now);
      if (item) items.push(item);
      else skipped += 1;
    }
    skipped += Math.max(0, fetched - claim.source.maxItems);

    let stored = 0;
    let duplicates = 0;
    for (let start = 0; start < items.length; start += STORE_BATCH) {
      const result = await store.store(
        tenantId,
        runId,
        fenceToken,
        items.slice(start, start + STORE_BATCH),
      );
      if (!result.ok) {
        if (OWNERSHIP_LOST.has(result.code))
          throw new OwnershipLost(result.code);
        return await finishFailed(result.code);
      }
      stored += result.stored;
      duplicates += result.duplicates;
    }

    const finished = await store.finish(
      tenantId,
      runId,
      fenceToken,
      "SUCCEEDED",
      fetched,
      stored,
      duplicates,
      skipped,
      null,
    );
    if (!finished.ok) throw new OwnershipLost(finished.code);
    log({
      event: "source_poll_finished",
      runId,
      fetched,
      stored,
      duplicates,
      skipped,
    });
    return { status: "SUCCEEDED", fetched, stored, duplicates, skipped };
  } catch (error) {
    if (error instanceof OwnershipLost) {
      log({ event: "source_poll_abandoned", runId, code: error.code });
      return { status: "ABANDONED", code: error.code };
    }
    await store
      .finish(tenantId, runId, fenceToken, "FAILED", 0, 0, 0, 0, "WORKER_ERROR")
      .catch(() => undefined);
    log({ event: "source_poll_error", runId, error: "WORKER_ERROR" });
    throw error;
  }
}

const BUCKET_MS = 60_000;

export async function enqueueDueSources(options: {
  store: Pick<SourceStore, "due">;
  limit: number;
  now: () => Date;
  enqueue: (
    jobId: string,
    data: { tenantId: string; targetId: string },
  ) => Promise<void>;
}): Promise<number> {
  const due = await options.store.due(options.limit);
  const bucket = Math.floor(options.now().getTime() / BUCKET_MS);
  for (const { tenantId, sourceId } of due) {
    // BullMQ rejects custom ids containing ":".
    await options.enqueue(`poll-${sourceId}-${bucket}`, {
      tenantId,
      targetId: sourceId,
    });
  }
  return due.length;
}
