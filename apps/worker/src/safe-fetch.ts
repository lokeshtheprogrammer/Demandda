// Outbound fetch for tenant-supplied URLs (T-13). Every hop is judged by
// assessUrl, resolved, judged again by assessResolution (every answer must be
// public), and then connected to the first vetted address only, so a DNS
// rebind between the check and the connect cannot redirect the request.
// Redirects are followed by hand so each Location gets the same treatment.
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { assessResolution, assessUrl } from "@demandda/domain/url-safety";

export type SafeFetchErrorCode =
  | "BLOCKED_URL"
  | "BLOCKED_ADDRESS"
  | "TOO_MANY_REDIRECTS"
  | "RESPONSE_TOO_LARGE"
  | "ENCODING_REJECTED"
  | "TIMEOUT"
  | "HTTP_ERROR";

export class SafeFetchError extends Error {
  constructor(
    readonly code: SafeFetchErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

export interface PinnedRequest {
  url: URL;
  /** The vetted address the connection must go to. */
  address: string;
  port: number;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface PinnedResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: AsyncIterable<Uint8Array>;
  /** Releases the connection when the body is not read to the end. */
  abort?: () => void;
}

export interface SafeFetchOptions {
  resolve?: (hostname: string) => Promise<string[]>;
  request?: (request: PinnedRequest) => Promise<PinnedResponse>;
  maxBytes?: number;
  maxRedirects?: number;
  timeoutMs?: number;
  /**
   * Extra request headers (for example an API key for a licensed provider).
   * They are sent only to the original host: a redirect to another host drops
   * them, so a credential can never follow a redirect to a third party.
   */
  extraHeaders?: Record<string, string>;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string | null;
  body: Buffer;
}

const redirectStatuses = new Set([301, 302, 303, 307, 308]);

async function systemResolve(hostname: string) {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map((answer) => answer.address);
}

function header(
  headers: PinnedResponse["headers"],
  name: string,
): string | null {
  const value = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(value)) return value.join(", ");
  return typeof value === "string" ? value : null;
}

/** Default transport: node:http(s) with DNS replaced by the vetted address. */
export function pinnedRequest(request: PinnedRequest): Promise<PinnedResponse> {
  const family = isIP(request.address) === 6 ? 6 : 4;
  const pinnedLookup: LookupFunction = (_hostname, options, callback) => {
    if (options.all) callback(null, [{ address: request.address, family }]);
    else callback(null, request.address, family);
  };
  const secure = request.url.protocol === "https:";
  const hostname = request.url.hostname.replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const outgoing = (secure ? https : http).request(
      {
        protocol: request.url.protocol,
        host: hostname,
        port: request.port,
        path: request.url.pathname + request.url.search,
        method: "GET",
        headers: request.headers,
        lookup: pinnedLookup,
        agent: false,
        signal: request.signal,
        ...(secure && isIP(hostname) === 0 ? { servername: hostname } : {}),
      },
      (incoming) =>
        resolve({
          status: incoming.statusCode ?? 0,
          headers: incoming.headers,
          body: incoming,
          abort: () => incoming.destroy(),
        }),
    );
    outgoing.on("error", reject);
    outgoing.end();
  });
}

async function readCapped(response: PinnedResponse, maxBytes: number) {
  const declared = Number(header(response.headers, "content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    response.abort?.();
    throw new SafeFetchError("RESPONSE_TOO_LARGE");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      response.abort?.();
      throw new SafeFetchError("RESPONSE_TOO_LARGE");
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks, total);
}

async function fetchHops(
  url: string,
  options: Required<Omit<SafeFetchOptions, "timeoutMs">>,
  signal: AbortSignal,
): Promise<SafeFetchResult> {
  let current = url;
  let originHost: string | null = null;
  for (let hop = 0; ; hop += 1) {
    const judged = assessUrl(current);
    if (!judged.ok)
      throw new SafeFetchError(
        judged.reason === "BLOCKED_ADDRESS" ? "BLOCKED_ADDRESS" : "BLOCKED_URL",
        judged.reason + (judged.detail ? ": " + judged.detail : ""),
      );
    const addresses = judged.literalAddress
      ? [judged.literalAddress]
      : await options.resolve(judged.hostname);
    const resolution = assessResolution(addresses);
    if (!resolution.ok)
      throw new SafeFetchError("BLOCKED_ADDRESS", resolution.range);

    const target = new URL(judged.href);
    // Credentials stay with the original origin (scheme, host and port) and
    // are never sent over plain HTTP.
    originHost ??= target.origin;
    const sameOrigin =
      target.origin === originHost && target.protocol === "https:";
    const response = await options.request({
      url: target,
      address: addresses[0],
      port: judged.port,
      headers: {
        ...(sameOrigin ? options.extraHeaders : {}),
        accept: "*/*",
        "accept-encoding": "identity",
        "user-agent": "demandda-fetcher/1",
      },
      signal,
    });

    const encoding = header(response.headers, "content-encoding");
    if (encoding && encoding.trim().toLowerCase() !== "identity") {
      response.abort?.();
      throw new SafeFetchError("ENCODING_REJECTED", encoding);
    }

    const location = header(response.headers, "location");
    if (redirectStatuses.has(response.status) && location) {
      response.abort?.();
      if (hop >= options.maxRedirects)
        throw new SafeFetchError("TOO_MANY_REDIRECTS");
      try {
        current = new URL(location, target).href;
      } catch {
        throw new SafeFetchError("BLOCKED_URL", "INVALID_URL");
      }
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      response.abort?.();
      throw new SafeFetchError("HTTP_ERROR", String(response.status));
    }
    return {
      status: response.status,
      finalUrl: target.href,
      contentType: header(response.headers, "content-type"),
      body: await readCapped(response, options.maxBytes),
    };
  }
}

export async function safeFetch(
  url: string,
  {
    resolve = systemResolve,
    request = pinnedRequest,
    maxBytes = 2_000_000,
    maxRedirects = 3,
    timeoutMs = 10_000,
    extraHeaders = {},
  }: SafeFetchOptions = {},
): Promise<SafeFetchResult> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SafeFetchError("TIMEOUT"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      fetchHops(
        url,
        { resolve, request, maxBytes, maxRedirects, extraHeaders },
        controller.signal,
      ),
      timeout,
    ]);
  } catch (error) {
    if (error instanceof SafeFetchError) throw error;
    if (controller.signal.aborted) throw new SafeFetchError("TIMEOUT");
    throw new SafeFetchError(
      "HTTP_ERROR",
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    clearTimeout(timer);
  }
}
