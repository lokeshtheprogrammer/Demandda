import assert from "node:assert/strict";
import test from "node:test";
import {
  assessAddress,
  assessResolution,
  assessUrl,
} from "../dist/url-safety.js";

const rejected = (url, reason) => {
  const result = assessUrl(url);
  assert.equal(result.ok, false, `${url} must be rejected`);
  assert.equal(result.reason, reason, `${url} rejection reason`);
};

test("T-13: metadata, loopback and private IPv4 literals are rejected", () => {
  rejected("http://169.254.169.254/latest/meta-data/", "BLOCKED_ADDRESS");
  rejected("http://127.0.0.1/", "BLOCKED_ADDRESS");
  rejected("http://10.0.0.5/", "BLOCKED_ADDRESS");
  rejected("http://172.16.0.1/", "BLOCKED_ADDRESS");
  rejected("http://192.168.1.1/", "BLOCKED_ADDRESS");
  rejected("http://100.64.0.1/", "BLOCKED_ADDRESS");
  rejected("http://0.0.0.0/", "BLOCKED_ADDRESS");
  rejected("http://224.0.0.1/", "BLOCKED_ADDRESS");
  assert.equal(
    assessUrl("http://169.254.169.254/").detail,
    "link-local-metadata",
  );
});

test("T-13: alternate IPv4 spellings are judged by the address they denote", () => {
  for (const url of [
    "http://2130706433/",
    "http://0x7f.0.0.1/",
    "http://0177.0.0.1/",
    "http://127.1/",
    "http://0xa9fea9fe/",
  ])
    rejected(url, "BLOCKED_ADDRESS");
});

test("T-13: loopback, mapped, unique-local, link-local and NAT64 IPv6 are rejected", () => {
  rejected("http://[::1]/", "BLOCKED_ADDRESS");
  rejected("http://[::]/", "BLOCKED_ADDRESS");
  rejected("http://[::ffff:127.0.0.1]/", "BLOCKED_ADDRESS");
  rejected("http://[::ffff:a9fe:a9fe]/", "BLOCKED_ADDRESS");
  rejected("http://[fd00::1]/", "BLOCKED_ADDRESS");
  rejected("http://[fe80::1]/", "BLOCKED_ADDRESS");
  rejected("http://[ff02::1]/", "BLOCKED_ADDRESS");
  rejected("http://[64:ff9b::a9fe:a9fe]/", "BLOCKED_ADDRESS");
  rejected("http://[2001:db8::1]/", "BLOCKED_ADDRESS");
  rejected("http://[fe80::1%25eth0]/", "INVALID_URL");
});

test("T-13: local and single-label hostnames are rejected before resolution", () => {
  rejected("http://localhost/", "BLOCKED_HOSTNAME");
  rejected("http://localhost./", "BLOCKED_HOSTNAME");
  rejected("http://app.localhost/", "BLOCKED_HOSTNAME");
  rejected("http://printer.local/", "BLOCKED_HOSTNAME");
  rejected("http://metadata.google.internal/", "BLOCKED_HOSTNAME");
  rejected("http://intranet/", "BLOCKED_HOSTNAME");
});

test("T-13: schemes, credentials and unsafe ports are rejected", () => {
  rejected("file:///etc/passwd", "UNSUPPORTED_SCHEME");
  rejected("gopher://example.com/", "UNSUPPORTED_SCHEME");
  rejected("ftp://example.com/", "UNSUPPORTED_SCHEME");
  rejected("https://user:secret@example.com/", "CREDENTIALS_IN_URL");
  rejected("https://example.com:22/", "UNSAFE_PORT");
  rejected("http://example.com:6379/", "UNSAFE_PORT");
  rejected("not a url", "INVALID_URL");
  rejected("https://example.com/" + "a".repeat(2100), "INVALID_URL");
});

test("public hosts and public literals pass with their effective port", () => {
  const named = assessUrl("https://example.com/pricing");
  assert.deepEqual(named, {
    ok: true,
    href: "https://example.com/pricing",
    hostname: "example.com",
    port: 443,
    literalAddress: null,
  });
  assert.equal(assessUrl("http://example.com:443/").ok, true);
  assert.equal(assessUrl("http://93.184.216.34/").ok, true);
  assert.equal(assessUrl("http://[2606:4700::1111]/").ok, true);
  assert.equal(assessUrl("https://example.com:8443/", [443, 8443]).ok, true);
});

test("T-13: a resolution is safe only when every address is public", () => {
  assert.deepEqual(assessResolution(["93.184.216.34"]), {
    ok: true,
    family: 4,
  });
  assert.equal(assessResolution(["93.184.216.34", "10.0.0.1"]).ok, false);
  assert.equal(assessResolution(["2606:4700::1111", "::1"]).ok, false);
  assert.equal(assessResolution([]).ok, false);
  assert.equal(assessAddress("::ffff:8.8.8.8").ok, true);
  assert.equal(assessAddress("not-an-address").reason, "INVALID_ADDRESS");
  assert.equal(assessAddress("1.2.3.4.5").reason, "INVALID_ADDRESS");
  assert.equal(assessAddress("1:2:3:4:5:6:7:8:9").reason, "INVALID_ADDRESS");
});
