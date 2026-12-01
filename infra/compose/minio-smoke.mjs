import { createHash, createHmac } from "node:crypto";

const endpoint = process.env.MINIO_ENDPOINT ?? "http://minio:9000";
const accessKey = process.env.MINIO_ROOT_USER;
const secretKey = process.env.MINIO_ROOT_PASSWORD;
const bucket = "demandda-smoke";

if (!accessKey || !secretKey)
  throw new Error("MinIO smoke credentials are required");

const hash = (value) => createHash("sha256").update(value).digest("hex");
const hmac = (key, value) => createHmac("sha256", key).update(value).digest();

async function s3(method, path, body = "", accepted = [200]) {
  const now = new Date();
  const stamp = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = stamp.slice(0, 8);
  const payloadHash = hash(body);
  const host = new URL(endpoint).host;
  const headers = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${stamp}\n`;
  const signed = "host;x-amz-content-sha256;x-amz-date";
  const scope = `${day}/us-east-1/s3/aws4_request`;
  const canonical = `${method}\n${path}\n\n${headers}\n${signed}\n${payloadHash}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${stamp}\n${scope}\n${hash(canonical)}`;
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${secretKey}`, day), "us-east-1"), "s3"),
    "aws4_request",
  );
  const signature = createHmac("sha256", signingKey)
    .update(stringToSign)
    .digest("hex");
  const response = await fetch(`${endpoint}${path}`, {
    method,
    body: body || undefined,
    headers: {
      Host: host,
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": stamp,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
    },
  });
  if (!accepted.includes(response.status))
    throw new Error(
      `${method} ${path} failed: ${response.status} ${await response.text()}`,
    );
  return response;
}

if (process.env.MINIO_EXPECT_PERSISTED === "1") {
  const persisted = await s3("GET", `/${bucket}/proof.txt`);
  if ((await persisted.text()) !== "persisted-private-object")
    throw new Error("MinIO object did not persist");
}
await s3("PUT", `/${bucket}`, "", [200, 409]);
await s3("PUT", `/${bucket}/proof.txt`, "persisted-private-object");
const object = await s3("GET", `/${bucket}/proof.txt`);
if ((await object.text()) !== "persisted-private-object")
  throw new Error("MinIO object did not round-trip");
console.log("MinIO private object smoke check passed");
