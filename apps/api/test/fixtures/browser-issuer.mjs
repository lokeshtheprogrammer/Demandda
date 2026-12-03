import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
} from "node:crypto";
import { createServer } from "node:http";

const issuer = "http://127.0.0.1:4210";
const app = "http://localhost:3110";
const callback = app + "/api/v1/auth/callback";
const clientId = "browser-fixture";
const secret = "browser-fixture-only";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = {
  ...keys.publicKey.export({ format: "jwk" }),
  kid: "browser-fixture",
  alg: "RS256",
  use: "sig",
};
const codes = new Map();
const segment = (value) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

createServer(async (request, response) => {
  const url = new URL(request.url, issuer);
  function json(body, status = 200) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(body));
  }

  if (url.pathname === "/.well-known/openid-configuration") {
    return json({
      issuer,
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/token",
      jwks_uri: issuer + "/jwks",
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      token_endpoint_auth_methods_supported: ["client_secret_post"],
      id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url.pathname === "/jwks") return json({ keys: [jwk] });

  if (url.pathname === "/authorize") {
    const parameters = url.searchParams;
    if (
      parameters.get("redirect_uri") !== callback ||
      parameters.get("client_id") !== clientId ||
      parameters.get("response_type") !== "code" ||
      parameters.get("code_challenge_method") !== "S256" ||
      !parameters.get("state") ||
      !parameters.get("nonce") ||
      !parameters.get("code_challenge")
    ) {
      return json({ error: "invalid_request" }, 400);
    }
    const code = randomBytes(24).toString("base64url");
    codes.set(code, {
      nonce: parameters.get("nonce"),
      challenge: parameters.get("code_challenge"),
      expires: Date.now() + 30_000,
    });
    const location = new URL(callback);
    location.searchParams.set("code", code);
    location.searchParams.set("state", parameters.get("state"));
    response.writeHead(302, {
      Location: location.href,
      "Cache-Control": "no-store",
    });
    return response.end();
  }

  if (url.pathname !== "/token" || request.method !== "POST")
    return json({}, 404);
  let body = "";
  for await (const chunk of request) body += chunk;
  const form = new URLSearchParams(body);
  const code = form.get("code");
  const grant = codes.get(code);
  codes.delete(code);
  const challenge = createHash("sha256")
    .update(form.get("code_verifier") ?? "")
    .digest("base64url");
  if (
    !grant ||
    grant.expires <= Date.now() ||
    grant.challenge !== challenge ||
    form.get("client_id") !== clientId ||
    form.get("client_secret") !== secret ||
    form.get("redirect_uri") !== callback ||
    form.get("grant_type") !== "authorization_code"
  ) {
    return json({ error: "invalid_grant" }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const unsigned =
    segment({ alg: "RS256", kid: "browser-fixture" }) +
    "." +
    segment({
      iss: issuer,
      sub: "browser-fixture-user",
      email: "browser-fixture@example.invalid",
      email_verified: true,
      aud: clientId,
      nonce: grant.nonce,
      email: "browser-fixture@example.invalid",
      email_verified: true,
      iat: now,
      exp: now + 60,
    });
  const signature = sign(
    "sha256",
    Buffer.from(unsigned),
    keys.privateKey,
  ).toString("base64url");
  return json({
    access_token: "browser-fixture-access",
    token_type: "Bearer",
    id_token: unsigned + "." + signature,
  });
}).listen(4210, "127.0.0.1");
