import { test } from "node:test";
import assert from "node:assert/strict";
import {
  presignS3Url,
  signingKey,
  loadS3Settings,
} from "../dist/storage/sigv4.js";

// Vectors from the AWS Signature Version 4 documentation (IAM example key and
// the S3 query-string presigning example). These are public documentation
// values, not credentials.
const awsSecret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
const awsAccess = "AKIAIOSFODNN7EXAMPLE";

test("signing key matches the AWS documented derivation vector", () => {
  const key = signingKey(awsSecret, "20120215", "us-east-1", "iam");
  assert.equal(
    key.toString("hex"),
    "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d",
  );
});

test("presigned GET matches the AWS documented S3 example URL", () => {
  const url = presignS3Url(
    {
      endpoint: new URL("https://s3.amazonaws.com"),
      region: "us-east-1",
      bucket: "examplebucket",
      accessKeyId: awsAccess,
      secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      pathStyle: false,
    },
    "GET",
    "test.txt",
    86400,
    new Date("2013-05-24T00:00:00Z"),
  );
  assert.equal(
    url,
    "https://examplebucket.s3.amazonaws.com/test.txt?" +
      "X-Amz-Algorithm=AWS4-HMAC-SHA256" +
      "&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request" +
      "&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host" +
      "&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404",
  );
});

test("presigned PUT uses the same algorithm with a different method and signature", () => {
  const settings = {
    endpoint: new URL("https://s3.amazonaws.com"),
    region: "us-east-1",
    bucket: "examplebucket",
    accessKeyId: awsAccess,
    secretAccessKey: awsSecret,
    pathStyle: false,
  };
  const now = new Date("2013-05-24T00:00:00Z");
  const get = presignS3Url(settings, "GET", "test.txt", 86400, now);
  const put = presignS3Url(settings, "PUT", "test.txt", 86400, now);
  assert.notEqual(get, put);
  assert.match(
    put,
    /^https:\/\/examplebucket\.s3\.amazonaws\.com\/test\.txt\?/,
  );
  assert.match(put, /X-Amz-Signature=[0-9a-f]{64}$/);
});

test("path-style addressing puts bucket in the path and keeps key segments encoded", () => {
  const url = presignS3Url(
    {
      endpoint: new URL("http://127.0.0.1:9000"),
      region: "us-east-1",
      bucket: "demandda-local",
      accessKeyId: "minio",
      secretAccessKey: "minio-secret-test-value",
      pathStyle: true,
    },
    "PUT",
    "workspaces/a b/storage/x+y.txt",
    900,
    new Date("2026-12-03T10:00:00Z"),
  );
  assert.match(
    url,
    /^http:\/\/127\.0\.0\.1:9000\/demandda-local\/workspaces\/a%20b\/storage\/x%2By\.txt\?/,
  );
});

test("the presigned URL never contains the secret key", () => {
  const secret = "very-distinctive-secret-value-7731";
  const url = presignS3Url(
    {
      endpoint: new URL("https://s3.example.test"),
      region: "eu-west-1",
      bucket: "b",
      accessKeyId: "AKIATEST",
      secretAccessKey: secret,
      pathStyle: true,
    },
    "GET",
    "k",
    60,
    new Date("2026-12-03T10:00:00Z"),
  );
  assert.equal(url.includes(secret), false);
});

test("expiry and key shape are validated", () => {
  const settings = {
    endpoint: new URL("https://s3.example.test"),
    region: "us-east-1",
    bucket: "b",
    accessKeyId: "AKIATEST",
    secretAccessKey: "s",
    pathStyle: true,
  };
  const now = new Date("2026-12-03T10:00:00Z");
  assert.throws(() => presignS3Url(settings, "GET", "k", 0, now), RangeError);
  assert.throws(
    () => presignS3Url(settings, "GET", "k", 604801, now),
    RangeError,
  );
  assert.throws(
    () => presignS3Url(settings, "GET", "/absolute", 60, now),
    RangeError,
  );
});

test("loadS3Settings returns null unless every required variable is present", () => {
  assert.equal(loadS3Settings({}), null);
  assert.equal(
    loadS3Settings({ S3_ENDPOINT: "https://s3.example.test", S3_BUCKET: "b" }),
    null,
  );
  const settings = loadS3Settings({
    S3_ENDPOINT: "http://127.0.0.1:9000",
    S3_BUCKET: "b",
    S3_ACCESS_KEY_ID: "a",
    S3_SECRET_ACCESS_KEY: "s",
    S3_FORCE_PATH_STYLE: "true",
  });
  assert.equal(settings.region, "us-east-1");
  assert.equal(settings.pathStyle, true);
});
