import { createHash, createHmac } from "node:crypto";

// Pure-Node AWS Signature Version 4 query-string presigning for S3-compatible
// storage. Secrets stay inside this module: nothing here logs or returns them.

export interface S3Settings {
  readonly endpoint: URL;
  readonly region: string;
  readonly bucket: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly pathStyle: boolean;
}

export type PresignMethod = "GET" | "PUT" | "DELETE";

const maxExpirySeconds = 604800;

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function encodeKey(key: string): string {
  return key.split("/").map(encodeRfc3986).join("/");
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

export function amzDate(now: Date): string {
  return now.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

export function signingKey(
  secretAccessKey: string,
  date: string,
  region: string,
  service: string,
): Buffer {
  const kDate = hmac("AWS4" + secretAccessKey, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

export function presignS3Url(
  settings: S3Settings,
  method: PresignMethod,
  key: string,
  expiresSeconds: number,
  now: Date,
): string {
  if (
    !Number.isInteger(expiresSeconds) ||
    expiresSeconds < 1 ||
    expiresSeconds > maxExpirySeconds
  ) {
    throw new RangeError("Presign expiry must be 1..604800 seconds");
  }
  if (key.length === 0 || key.startsWith("/")) {
    throw new RangeError("Object key must be a non-empty relative key");
  }

  const timestamp = amzDate(now);
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${settings.region}/s3/aws4_request`;

  const base = new URL(settings.endpoint.href);
  const basePath = base.pathname.replace(/\/+$/, "");
  let host: string;
  let canonicalUri: string;
  if (settings.pathStyle) {
    host = base.host;
    canonicalUri = `${basePath}/${encodeRfc3986(settings.bucket)}/${encodeKey(key)}`;
  } else {
    host = `${settings.bucket}.${base.host}`;
    canonicalUri = `${basePath}/${encodeKey(key)}`;
  }

  const params: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${settings.accessKeyId}/${scope}`],
    ["X-Amz-Date", timestamp],
    ["X-Amz-Expires", String(expiresSeconds)],
    ["X-Amz-SignedHeaders", "host"],
  ];
  const canonicalQuery = params
    .map(
      ([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const,
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    timestamp,
    scope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signature = createHmac(
    "sha256",
    signingKey(settings.secretAccessKey, date, settings.region, "s3"),
  )
    .update(stringToSign, "utf8")
    .digest("hex");

  return `${base.protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

// Reads S3 settings from the environment. Returns null when storage is not
// configured; the routes then answer STORAGE_NOT_CONFIGURED.
export function loadS3Settings(env: NodeJS.ProcessEnv): S3Settings | null {
  const endpoint = env.S3_ENDPOINT;
  const bucket = env.S3_BUCKET;
  const accessKeyId = env.S3_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
  const parsed = new URL(endpoint);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return {
    endpoint: parsed,
    region: env.S3_REGION || "us-east-1",
    bucket,
    accessKeyId,
    secretAccessKey,
    pathStyle: env.S3_FORCE_PATH_STYLE === "true",
  };
}
