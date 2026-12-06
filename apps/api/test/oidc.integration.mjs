import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { Pool } from "pg";
import { createApp } from "../dist/app.js";

const origin = "https://app.example.invalid";
// Per-run suffix keeps workspace slugs unique when the disposable database is reused locally.
const runSuffix = Date.now().toString(36);
const path = "/api/v1/auth";
const adminUrl = process.env.MIGRATION_DATABASE_URL;
const authUrl = process.env.DEMANDDA_TEST_AUTH_DATABASE_URL;

test("OIDC code exchange validates claims and creates revocable PostgreSQL sessions", async (t) => {
  assert.ok(adminUrl && authUrl, "Configure both disposable database URLs");
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const wrongKey = generateKeyPairSync("rsa", {
    modulusLength: 2048,
  }).privateKey;
  const jwk = {
    ...keys.publicKey.export({ format: "jwk" }),
    kid: "fixture",
    alg: "RS256",
    use: "sig",
  };
  let issuer;
  let grants = 0;
  let nextGrant;
  const provider = createServer(async (request, response) => {
    const json = (body, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.url === "/.well-known/openid-configuration") {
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
    if (request.url === "/jwks") return json({ keys: [jwk] });
    if (request.url !== "/token") return json({}, 404);
    grants++;
    let content = "";
    for await (const chunk of request) content += chunk;
    const body = new URLSearchParams(content);
    if (
      body.get("client_secret") !== "test-secret" ||
      body.get("redirect_uri") !== origin + path + "/callback" ||
      body.get("code") !== "fixture-code" ||
      createHash("sha256")
        .update(body.get("code_verifier") ?? "")
        .digest("base64url") !== nextGrant.challenge
    ) {
      return json({ error: "invalid_grant" }, 400);
    }
    const now = Math.floor(Date.now() / 1000);
    const segment = (value) =>
      Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = {
      iss: issuer,
      sub: "fixture-user",
      aud: "test-client",
      iat: now,
      exp: now + 60,
      nonce: nextGrant.nonce,
      email: "fixture@example.invalid",
      email_verified: true,
      ...nextGrant.claims,
    };
    const unsigned =
      segment({ alg: "RS256", kid: "fixture" }) + "." + segment(claims);
    const signature = sign(
      "sha256",
      Buffer.from(unsigned),
      nextGrant.wrongSignature ? wrongKey : keys.privateKey,
    );
    return json({
      access_token: "fixture-access",
      token_type: "Bearer",
      id_token: unsigned + "." + signature.toString("base64url"),
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => provider.close(resolve)));
  issuer = "http://127.0.0.1:" + provider.address().port;

  const admin = new Pool({ connectionString: adminUrl });
  t.after(() => admin.end());
  const app = await createApp({
    APP_ORIGIN: origin,
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: "test-client",
    OIDC_CLIENT_SECRET: "test-secret",
    EMAIL_LOOKUP_HMAC_SECRET: "test-email-lookup-secret",
    AUTH_DATABASE_URL: authUrl,
    OIDC_ALLOW_LOCAL_HTTP: "true",
  });
  await app.init();
  t.after(() => app.close());
  const ready = await app.inject({ url: "/api/v1/ready" });
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), {
    status: "ready",
    service: "demandda-api",
    database: "ok",
  });

  async function begin(prior) {
    const start = await app.inject({
      url: path + "/login",
      headers: prior ? { cookie: prior } : {},
    });
    assert.equal(start.statusCode, 302);
    const authorization = new URL(start.headers.location);
    assert.equal(
      authorization.searchParams.get("code_challenge_method"),
      "S256",
    );
    assert.match(start.headers["set-cookie"], /HttpOnly; Secure; SameSite=Lax/);
    nextGrant = {
      nonce: authorization.searchParams.get("nonce"),
      challenge: authorization.searchParams.get("code_challenge"),
    };
    return {
      state: authorization.searchParams.get("state"),
      cookie:
        start.headers["set-cookie"].split(";")[0] + (prior ? "; " + prior : ""),
    };
  }

  const callback = (attempt, state = attempt.state) =>
    app.inject({
      url:
        path +
        "/callback?" +
        new URLSearchParams({ code: "fixture-code", state }),
      headers: { cookie: attempt.cookie },
    });
  const session = (cookie) =>
    app.inject({ url: path + "/session", headers: { cookie } });
  const denied = (result) =>
    assert.equal(result.headers.location, origin + "/login?error=sign-in");

  assert.equal(
    (await session("__Host-growth_session=" + "x".repeat(43))).statusCode,
    401,
  );
  const invalidState = await begin();
  denied(await callback(invalidState, "wrong-state"));
  assert.equal(grants, 0);
  for (const invalid of [
    { wrongSignature: true },
    { claims: { nonce: "wrong-nonce" } },
    { claims: { aud: "wrong-audience" } },
    { claims: { iss: "https://wrong.example.invalid" } },
    { claims: { exp: 1 } },
  ]) {
    const attempt = await begin();
    Object.assign(nextGrant, invalid);
    denied(await callback(attempt));
  }

  const valid = await begin();
  const login = await callback(valid);
  assert.equal(login.headers.location, origin + "/app");
  const sessionHeader = login.headers["set-cookie"].find((value) =>
    value.startsWith("__Host-growth_session="),
  );
  assert.match(sessionHeader, /HttpOnly; Secure; SameSite=Lax/);
  const firstCookie = sessionHeader.split(";")[0];
  assert.equal((await session(firstCookie)).statusCode, 200);
  const preReplay = grants;
  denied(await callback(valid));
  assert.equal(grants, preReplay);

  const rotation = await callback(await begin(firstCookie));
  const rotatedCookie = rotation.headers["set-cookie"]
    .find((value) => value.startsWith("__Host-growth_session="))
    .split(";")[0];
  assert.notEqual(rotatedCookie, firstCookie);
  assert.equal((await session(firstCookie)).statusCode, 401);
  const signedIn = (await session(rotatedCookie)).json();
  const workspaces = "/api/v1/workspaces";
  const read = (cookie, suffix = "") =>
    app.inject({ url: workspaces + suffix, headers: { cookie } });
  const create = (cookie, csrf, payload) =>
    app.inject({
      method: "POST",
      url: workspaces,
      headers: { origin, cookie, "x-csrf-token": csrf },
      payload,
    });
  const details = {
    name: "First workspace",
    slug: `first-workspace-${runSuffix}`,
    timezone: "UTC",
    locale: "en",
    currency: "INR",
  };
  assert.equal(
    (await read("__Host-growth_session=" + "x".repeat(43))).statusCode,
    401,
  );
  assert.deepEqual((await read(rotatedCookie)).json(), { data: [] });
  assert.equal(
    (await create(rotatedCookie, "a".repeat(64), details)).statusCode,
    403,
  );
  assert.equal(
    (
      await create(rotatedCookie, signedIn.csrfToken, {
        ...details,
        role: "OWNER",
      })
    ).statusCode,
    422,
  );
  const created = await create(rotatedCookie, signedIn.csrfToken, details);
  assert.equal(created.statusCode, 201, created.payload);
  const { id: workspaceId } = created.json().data;
  assert.equal(
    (await read(rotatedCookie, "/" + workspaceId)).json().data.role,
    "OWNER",
  );
  assert.equal(
    (await create(rotatedCookie, signedIn.csrfToken, details)).statusCode,
    409,
  );
  assert.equal(
    (
      await admin.query(
        "SELECT count(*)::int AS count FROM audit_event WHERE tenant_id = $1 AND action = 'workspace.created'",
        [workspaceId],
      )
    ).rows[0].count,
    1,
  );

  const second = await begin();
  nextGrant.claims = {
    sub: "fixture-second-user",
    email: "second@example.invalid",
  };
  const secondLogin = await callback(second);
  const secondCookie = secondLogin.headers["set-cookie"]
    .find((value) => value.startsWith("__Host-growth_session="))
    .split(";")[0];
  assert.deepEqual((await read(secondCookie)).json(), { data: [] });
  assert.equal((await read(secondCookie, "/" + workspaceId)).statusCode, 404);
  const secondSession = (await session(secondCookie)).json();
  const secondWorkspace = await create(secondCookie, secondSession.csrfToken, {
    ...details,
    slug: `second-workspace-${runSuffix}`,
    name: "Second workspace",
  });
  assert.equal(secondWorkspace.statusCode, 201);
  assert.equal(
    (await read(rotatedCookie, "/" + secondWorkspace.json().data.id))
      .statusCode,
    404,
  );
  assert.deepEqual(
    (await read(rotatedCookie)).json().data.map((workspace) => workspace.id),
    [workspaceId],
  );

  const runtime = new Pool({ connectionString: authUrl, max: 1 });
  t.after(() => runtime.end());
  await assert.rejects(runtime.query("SELECT * FROM tenant_member"), {
    code: "42501",
  });
  const pooled = await runtime.connect();
  try {
    const firstToken = createHash("sha256")
      .update(rotatedCookie.split("=")[1])
      .digest("hex");
    const secondToken = createHash("sha256")
      .update(secondCookie.split("=")[1])
      .digest("hex");
    assert.equal(
      (
        await pooled.query(
          "SELECT count(*)::int AS count FROM authorized_workspaces($1, $2)",
          [firstToken, workspaceId],
        )
      ).rows[0].count,
      1,
    );
    assert.equal(
      (
        await pooled.query(
          "SELECT count(*)::int AS count FROM authorized_workspaces($1, $2)",
          [secondToken, workspaceId],
        )
      ).rows[0].count,
      0,
    );
    const settings = await pooled.query(
      "SELECT nullif(current_setting('app.tenant_id', true), '') AS tenant, nullif(current_setting('app.workspace_user_id', true), '') AS actor",
    );
    assert.deepEqual(settings.rows[0], { tenant: null, actor: null });
  } finally {
    pooled.release();
  }

  const profileUrl = workspaces + "/" + workspaceId + "/twin/profile";
  const profile = (cookie, payload) =>
    app.inject({
      url: profileUrl,
      method: payload ? "PUT" : "GET",
      headers: {
        cookie,
        origin,
        "x-csrf-token":
          cookie === secondCookie
            ? secondSession.csrfToken
            : signedIn.csrfToken,
      },
      payload,
    });
  const detailsForProfile = {
    industry: "Commercial nursery",
    websiteUrl: "",
    description: "Supplies ornamental plants to hotels.",
    regions: ["Tamil Nadu"],
    restrictions: ["Trade buyers only"],
    version: "0",
  };
  assert.deepEqual((await profile(rotatedCookie)).json(), { data: null });
  assert.equal((await profile(secondCookie)).statusCode, 404);
  assert.equal(
    (await profile(secondCookie, detailsForProfile)).statusCode,
    404,
  );
  assert.equal(
    (
      await profile(rotatedCookie, {
        ...detailsForProfile,
        websiteUrl: "file:///tmp/data",
      })
    ).statusCode,
    422,
  );
  const savedProfile = await profile(rotatedCookie, detailsForProfile);
  assert.equal(savedProfile.statusCode, 200, savedProfile.payload);
  assert.equal(savedProfile.json().data.version, "1");
  assert.equal(
    (await profile(rotatedCookie, detailsForProfile)).statusCode,
    409,
  );
  const revisedProfile = await profile(rotatedCookie, {
    ...detailsForProfile,
    version: "1",
    regions: ["Kerala"],
  });
  assert.equal(revisedProfile.statusCode, 200, revisedProfile.payload);
  assert.deepEqual((await profile(rotatedCookie)).json().data.regions, [
    "Kerala",
  ]);
  await admin.query(
    "INSERT INTO tenant_member (tenant_id, user_id, role, status) VALUES ($1, $2, 'ANALYST', 'ACTIVE')",
    [workspaceId, secondSession.userId],
  );
  assert.deepEqual((await profile(secondCookie)).json().data.regions, [
    "Kerala",
  ]);
  assert.equal(
    (await profile(secondCookie, { ...detailsForProfile, version: "2" }))
      .statusCode,
    403,
  );
  const auditedProfiles = await admin.query(
    "SELECT count(*)::integer AS count FROM audit_event WHERE tenant_id = $1 AND action = 'business_profile.saved'",
    [workspaceId],
  );
  assert.equal(auditedProfiles.rows[0].count, 2);
  await assert.rejects(runtime.query("SELECT * FROM business_profile"), {
    code: "42501",
  });
  // BEGIN A5
  for (const unsafeWebsite of [
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:8080/",
  ]) {
    const refused = await profile(rotatedCookie, {
      ...detailsForProfile,
      version: "2",
      websiteUrl: unsafeWebsite,
    });
    assert.equal(refused.statusCode, 422, unsafeWebsite);
    assert.deepEqual(refused.json(), { code: "UNSAFE_WEBSITE_URL" });
  }
  const publicWebsite = await profile(rotatedCookie, {
    ...detailsForProfile,
    version: "2",
    regions: ["Kerala"],
    websiteUrl: "https://nursery.example.invalid/",
  });
  assert.equal(publicWebsite.statusCode, 200, publicWebsite.payload);
  assert.equal(publicWebsite.json().data.version, "3");
  assert.deepEqual(publicWebsite.json().websiteIngestion, { state: "FAILED" });
  // END A5

  const teamUrl = workspaces + "/" + workspaceId + "/members";
  const roster = (cookie) => app.inject({ url: teamUrl, headers: { cookie } });
  const teamChange = (cookie, csrf, member, method, payload) =>
    app.inject({
      url: teamUrl + "/" + member.id,
      method,
      headers: { cookie, origin, "x-csrf-token": csrf },
      payload: { version: member.version, ...payload },
    });
  assert.equal((await roster(secondCookie)).statusCode, 403);
  const members = (await roster(rotatedCookie)).json().data;
  assert.equal(members.length, 2);
  const ownerMember = members.find((member) => member.isYou);
  const analyst = members.find((member) => !member.isYou);
  assert.equal(analyst.role, "ANALYST");
  assert.equal(
    (
      await teamChange(
        rotatedCookie,
        signedIn.csrfToken,
        ownerMember,
        "DELETE",
        {},
      )
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await teamChange(rotatedCookie, signedIn.csrfToken, analyst, "PATCH", {
        role: "OWNER",
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await teamChange(
        secondCookie,
        secondSession.csrfToken,
        analyst,
        "PATCH",
        { role: "ADMIN" },
      )
    ).statusCode,
    403,
  );
  const promoted = await teamChange(
    rotatedCookie,
    signedIn.csrfToken,
    analyst,
    "PATCH",
    { role: "ADMIN" },
  );
  assert.equal(promoted.statusCode, 200, promoted.payload);
  assert.equal(
    (await teamChange(rotatedCookie, signedIn.csrfToken, analyst, "DELETE", {}))
      .statusCode,
    409,
  );
  const adminMember = (await roster(rotatedCookie))
    .json()
    .data.find((member) => !member.isYou);
  assert.equal(adminMember.role, "ADMIN");
  assert.equal(
    (
      await teamChange(
        secondCookie,
        secondSession.csrfToken,
        ownerMember,
        "PATCH",
        { role: "OPERATOR" },
      )
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await teamChange(
        rotatedCookie,
        signedIn.csrfToken,
        adminMember,
        "DELETE",
        {},
      )
    ).statusCode,
    200,
  );
  assert.equal((await profile(secondCookie)).statusCode, 404);
  assert.equal((await read(secondCookie, "/" + workspaceId)).statusCode, 404);
  const auditedTeamChanges = await admin.query(
    "SELECT count(*)::integer AS count FROM audit_event WHERE tenant_id = $1 AND action IN ('member.role_changed', 'member.revoked')",
    [workspaceId],
  );
  assert.equal(auditedTeamChanges.rows[0].count, 2);

  const offeringsUrl = workspaces + "/" + workspaceId + "/twin/offerings";
  const newOffering = {
    sku: `plant-${runSuffix}`,
    name: "Commercial planter",
    description: "",
    category: "Plants",
    unitCode: "plant",
    currency: "INR",
    minOrder: "10.5",
    priceMin: "249.000001",
    priceMax: "250.10",
  };
  const offering = (cookie, payload) =>
    app.inject({
      url: offeringsUrl,
      method: payload ? "POST" : "GET",
      headers: {
        cookie,
        origin,
        "x-csrf-token":
          cookie === secondCookie
            ? secondSession.csrfToken
            : signedIn.csrfToken,
      },
      payload,
    });
  assert.deepEqual((await offering(rotatedCookie)).json(), { data: [] });
  assert.equal((await offering(secondCookie)).statusCode, 404);
  assert.equal(
    (await offering(rotatedCookie, { ...newOffering, priceMax: "2.49" }))
      .statusCode,
    422,
  );
  assert.equal(
    (await offering(rotatedCookie, { ...newOffering, priceMin: "2e2" }))
      .statusCode,
    422,
  );
  const createdOffering = await offering(rotatedCookie, newOffering);
  assert.equal(createdOffering.statusCode, 201, createdOffering.payload);
  const persistedOffering = (await offering(rotatedCookie)).json().data[0];
  assert.equal(persistedOffering.priceMinMicro, "249000001");
  assert.equal(persistedOffering.priceMaxMicro, "250100000");
  assert.equal(persistedOffering.minOrder, "10.500000");
  assert.equal(
    (
      await offering(rotatedCookie, {
        ...newOffering,
        sku: newOffering.sku.toUpperCase(),
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await offering(rotatedCookie, {
        ...newOffering,
        sku: "unknown",
        priceMin: "",
        priceMax: "",
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (await offering(rotatedCookie))
      .json()
      .data.find((item) => item.sku === "UNKNOWN").priceMinMicro,
    null,
  );
  await assert.rejects(runtime.query("SELECT * FROM business_offering"), {
    code: "42501",
  });

  const changeOffering = (cookie, csrfToken, method, payload) =>
    app.inject({
      url: offeringsUrl + "/" + persistedOffering.id,
      method,
      headers: { cookie, origin, "x-csrf-token": csrfToken },
      payload,
    });
  assert.equal(
    (
      await changeOffering(secondCookie, secondSession.csrfToken, "DELETE", {
        version: "1",
      })
    ).statusCode,
    404,
  );
  const capacityUrl = offeringsUrl + "/" + persistedOffering.id + "/capacity";
  const capacity = (cookie, csrfToken, payload) =>
    app.inject({
      url: capacityUrl,
      method: payload ? "POST" : "GET",
      headers: { cookie, origin, "x-csrf-token": csrfToken },
      payload,
    });
  const window = {
    from: "2027-01-01",
    until: "2027-01-08",
    available: "500.25",
  };
  assert.equal(
    (await capacity(secondCookie, secondSession.csrfToken)).statusCode,
    404,
  );
  assert.equal(
    (
      await capacity(rotatedCookie, signedIn.csrfToken, {
        ...window,
        from: "2027-02-30",
      })
    ).statusCode,
    422,
  );
  const declared = await capacity(rotatedCookie, signedIn.csrfToken, window);
  assert.equal(declared.statusCode, 201, declared.payload);
  const overlaps = await capacity(rotatedCookie, signedIn.csrfToken, {
    ...window,
    from: "2027-01-07",
    until: "2027-01-09",
  });
  assert.equal(overlaps.statusCode, 409);
  const adjacent = await capacity(rotatedCookie, signedIn.csrfToken, {
    from: "2027-01-08",
    until: "2027-01-15",
    available: "",
  });
  assert.equal(adjacent.statusCode, 201);
  const windows = (await capacity(rotatedCookie, signedIn.csrfToken)).json()
    .data;
  assert.equal(windows[0].available, "500.250000");
  assert.equal(windows[0].verification, "DECLARED");
  assert.equal(windows[1].available, null);
  const simultaneous = {
    from: "2027-01-15",
    until: "2027-01-22",
    available: "0",
  };
  const statuses = (
    await Promise.all([
      capacity(rotatedCookie, signedIn.csrfToken, simultaneous),
      capacity(rotatedCookie, signedIn.csrfToken, simultaneous),
    ])
  )
    .map((result) => result.statusCode)
    .sort();
  assert.deepEqual(statuses, [201, 409]);
  await assert.rejects(runtime.query("SELECT * FROM operational_capacity"), {
    code: "42501",
  });
  const withdraw = (cookie, csrfToken, windowId) =>
    app.inject({
      url: capacityUrl + "/" + windowId,
      method: "DELETE",
      headers: { cookie, origin, "x-csrf-token": csrfToken },
    });
  assert.equal(
    (await withdraw(secondCookie, secondSession.csrfToken, windows[0].id))
      .statusCode,
    404,
  );
  const removed = await withdraw(
    rotatedCookie,
    signedIn.csrfToken,
    windows[0].id,
  );
  assert.equal(removed.statusCode, 200, removed.payload);
  assert.equal(
    (await withdraw(rotatedCookie, signedIn.csrfToken, windows[0].id))
      .statusCode,
    409,
  );
  const replacement = await capacity(rotatedCookie, signedIn.csrfToken, {
    ...window,
    available: "480",
  });
  assert.equal(replacement.statusCode, 201, replacement.payload);
  const history = await admin.query(
    "SELECT withdrawn_at, available_qty::text AS quantity FROM operational_capacity WHERE id = $1",
    [windows[0].id],
  );
  assert.ok(history.rows[0].withdrawn_at);
  assert.equal(history.rows[0].quantity, "500.250000");
  assert.equal(
    (await capacity(rotatedCookie, signedIn.csrfToken))
      .json()
      .data.some((item) => item.id === windows[0].id),
    false,
  );
  await admin.query(
    "UPDATE operational_capacity SET reserved_qty = 1 WHERE id = $1",
    [replacement.json().data.id],
  );
  assert.equal(
    (
      await withdraw(
        rotatedCookie,
        signedIn.csrfToken,
        replacement.json().data.id,
      )
    ).statusCode,
    409,
  );

  const incompatible = await changeOffering(
    rotatedCookie,
    signedIn.csrfToken,
    "PATCH",
    { ...newOffering, unitCode: "crate", version: "1" },
  );
  assert.equal(incompatible.statusCode, 409);
  assert.equal(incompatible.json().code, "OFFERING_UNIT_HAS_CAPACITY");

  const updatedOffering = await changeOffering(
    rotatedCookie,
    signedIn.csrfToken,
    "PATCH",
    {
      ...newOffering,
      name: "Revised planter",
      version: "1",
    },
  );
  assert.equal(updatedOffering.statusCode, 200, updatedOffering.payload);
  assert.equal(updatedOffering.json().data.version, "2");
  assert.equal(
    (
      await changeOffering(rotatedCookie, signedIn.csrfToken, "DELETE", {
        version: "1",
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await changeOffering(rotatedCookie, signedIn.csrfToken, "PATCH", {
        ...newOffering,
        sku: "NEW-SKU",
        version: "2",
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await changeOffering(rotatedCookie, signedIn.csrfToken, "DELETE", {
        version: "2",
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await changeOffering(rotatedCookie, signedIn.csrfToken, "DELETE", {
        version: "3",
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (await offering(rotatedCookie))
      .json()
      .data.some((item) => item.id === persistedOffering.id),
    false,
  );
  const archived = await admin.query(
    "SELECT off.is_active, entity.archived_at FROM business_offering off JOIN twin_entity entity ON entity.id = off.entity_id AND entity.tenant_id = off.tenant_id WHERE off.id = $1",
    [persistedOffering.id],
  );
  assert.equal(archived.rows[0].is_active, false);
  assert.ok(archived.rows[0].archived_at);

  const settingsUrl = workspaces + "/" + workspaceId + "/settings";
  const initialSettings = await app.inject({
    url: settingsUrl,
    headers: { cookie: rotatedCookie },
  });
  assert.equal(initialSettings.statusCode, 200);
  assert.deepEqual(initialSettings.json().data, {
    onboardingStep: 0,
    retentionDays: null,
    notifications: {},
    dispatchPaused: false,
    version: "0",
  });
  const settingsPatch = await app.inject({
    method: "PATCH",
    url: settingsUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: {
      retentionDays: 90,
      notifications: { security: true },
      dispatchPaused: true,
    },
  });
  assert.equal(settingsPatch.statusCode, 200, settingsPatch.payload);
  assert.equal(settingsPatch.json().data.dispatchPaused, true);

  // Onboarding progress is not client-writable through settings.
  const stepWrite = await app.inject({
    method: "PATCH",
    url: settingsUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: { onboardingStep: 3 },
  });
  assert.equal(stepWrite.statusCode, 403, stepWrite.payload);
  assert.equal(stepWrite.json().code, "ONBOARDING_STEP_READ_ONLY");

  // Storage wiring without S3 configured: list works, writes are refused
  // before any reservation is made, and cross-origin writes are rejected.
  const storageUrl = workspaces + "/" + workspaceId + "/storage";
  const storageList = await app.inject({
    method: "GET",
    url: storageUrl,
    headers: { cookie: rotatedCookie },
  });
  assert.equal(storageList.statusCode, 200, storageList.payload);
  assert.deepEqual(storageList.json().data, []);
  const storageWrongOrigin = await app.inject({
    method: "POST",
    url: storageUrl,
    headers: {
      cookie: rotatedCookie,
      origin: "https://evil.example.invalid",
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: {
      operation: "request_delete",
      id: "00000000-0000-4000-8000-000000000000",
    },
  });
  assert.equal(storageWrongOrigin.statusCode, 403, storageWrongOrigin.payload);
  const storageNoS3 = await app.inject({
    method: "POST",
    url: storageUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: {
      operation: "create_upload",
      kind: "KNOWLEDGE_SOURCE",
      contentType: "text/plain",
      byteSize: 10,
      sha256: "a".repeat(64),
    },
  });
  assert.equal(storageNoS3.statusCode, 503, storageNoS3.payload);
  assert.equal(storageNoS3.json().code, "STORAGE_NOT_CONFIGURED");

  const invitationsUrl = workspaces + "/" + workspaceId + "/invitations";
  const wrongInvite = await app.inject({
    method: "POST",
    url: invitationsUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: { email: "wrong@example.invalid", role: "OPERATOR" },
  });
  assert.equal(wrongInvite.statusCode, 201);
  const wrongToken = wrongInvite.json().data.token;
  const wrongId = wrongInvite.json().data.id;
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { token: wrongToken },
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: `${invitationsUrl}/${wrongId}/revoke`,
        headers: {
          cookie: rotatedCookie,
          origin,
          "x-csrf-token": signedIn.csrfToken,
        },
        payload: {},
      })
    ).statusCode,
    200,
  );
  const goodInvite = await app.inject({
    method: "POST",
    url: invitationsUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: { email: "second@example.invalid", role: "OPERATOR" },
  });
  assert.equal(goodInvite.statusCode, 201);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { token: goodInvite.json().data.token },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { token: goodInvite.json().data.token },
      })
    ).statusCode,
    422,
  );
  const expiredInvite = await app.inject({
    method: "POST",
    url: invitationsUrl,
    headers: {
      cookie: rotatedCookie,
      origin,
      "x-csrf-token": signedIn.csrfToken,
    },
    payload: { email: "second@example.invalid", role: "OPERATOR" },
  });
  assert.equal(expiredInvite.statusCode, 201);
  await admin.query(
    "UPDATE tenant_invitation SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE id = $1",
    [expiredInvite.json().data.id],
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/invitations/accept",
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { token: expiredInvite.json().data.token },
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await app.inject({
        method: "PATCH",
        url: settingsUrl,
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { dispatchPaused: false },
      })
    ).statusCode,
    403,
  );

  const memberIds = await admin.query(
    "SELECT id, user_id FROM tenant_member WHERE tenant_id = $1",
    [workspaceId],
  );
  const ownerMemberId = memberIds.rows.find(
    (row) => row.user_id === signedIn.userId,
  ).id;
  const secondMemberId = memberIds.rows.find(
    (row) => row.user_id === secondSession.userId,
  ).id;
  await admin.query(
    "UPDATE identity_session SET issued_at = now() - interval '20 minutes' WHERE user_id = $1",
    [signedIn.userId],
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: workspaces + "/" + workspaceId + "/ownership-transfer",
        headers: {
          cookie: rotatedCookie,
          origin,
          "x-csrf-token": signedIn.csrfToken,
        },
        payload: { memberId: secondMemberId },
      })
    ).statusCode,
    403,
  );
  await admin.query(
    "UPDATE identity_session SET issued_at = now() WHERE user_id = $1",
    [signedIn.userId],
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: workspaces + "/" + workspaceId + "/ownership-transfer",
        headers: {
          cookie: rotatedCookie,
          origin,
          "x-csrf-token": signedIn.csrfToken,
        },
        payload: { memberId: secondMemberId },
      })
    ).statusCode,
    200,
  );
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: workspaces + "/" + workspaceId + "/ownership-transfer",
        headers: {
          cookie: secondCookie,
          origin,
          "x-csrf-token": secondSession.csrfToken,
        },
        payload: { memberId: ownerMemberId },
      })
    ).statusCode,
    200,
  );
  await admin.query(
    "UPDATE tenant_member SET role = 'ANALYST', status = 'REVOKED' WHERE tenant_id = $1 AND user_id = $2",
    [workspaceId, secondSession.userId],
  );

  const facts = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/twin/facts",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.deepEqual((await facts(rotatedCookie)).json(), { data: [] });
  assert.equal(
    (
      await facts(rotatedCookie, signedIn.csrfToken, {
        key: "!",
        value: 1,
        sourceKind: "BAD",
      })
    ).statusCode,
    422,
  );
  const fact = {
    key: "capacity.daily_units",
    value: 100,
    unitCode: "UNIT",
    sourceKind: "MANUAL",
    validUntil: "2030-01-01T00:00:00.000Z",
  };
  assert.equal(
    (await facts(rotatedCookie, signedIn.csrfToken, fact)).statusCode,
    201,
  );
  assert.equal(
    (await facts(rotatedCookie, signedIn.csrfToken, { ...fact, value: 120 }))
      .statusCode,
    201,
  );
  assert.equal((await facts(rotatedCookie)).json().data.length, 1);
  assert.equal((await facts(rotatedCookie)).json().data[0].value, 120);
  const factAudit = await admin.query(
    "SELECT action, count(*)::int AS count FROM audit_event WHERE tenant_id=$1 AND action LIKE 'business_fact.%' GROUP BY action",
    [workspaceId],
  );
  assert.deepEqual(
    factAudit.rows.sort((a, b) => a.action.localeCompare(b.action)),
    [
      { action: "business_fact.recorded", count: 2 },
      { action: "business_fact.superseded", count: 1 },
    ],
  );
  assert.equal(
    (await facts(secondCookie, secondSession.csrfToken)).statusCode,
    404,
  );
  assert.equal(
    (await facts(secondCookie, secondSession.csrfToken, fact)).statusCode,
    404,
  );
  await admin.query(
    "INSERT INTO tenant_member (tenant_id, user_id, role, status, joined_at) VALUES ($1, $2, 'OPERATOR', 'ACTIVE', now()) ON CONFLICT (tenant_id, user_id) DO UPDATE SET role = 'OPERATOR', status = 'ACTIVE'",
    [workspaceId, secondSession.userId],
  );
  assert.equal((await facts(secondCookie)).statusCode, 200);
  assert.equal(
    (await facts(secondCookie, secondSession.csrfToken, fact)).statusCode,
    403,
  );
  await admin.query(
    "UPDATE tenant_member SET role = 'ANALYST', status = 'REVOKED' WHERE tenant_id = $1 AND user_id = $2",
    [workspaceId, secondSession.userId],
  );

  const economics = (cookie, csrf, payload, suffix = "") =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/economics" + suffix,
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  const economicsBody = {
    currency: "INR",
    unitCostMicro: "1500000",
    fixedCostMicro: null,
    targetMarginBps: 2500,
    validFrom: "2031-01-01T00:00:00.000Z",
    validUntil: "2031-02-01T00:00:00.000Z",
  };
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/economics",
      })
    ).statusCode,
    401,
  );
  assert.deepEqual((await economics(rotatedCookie)).json(), { data: [] });
  assert.equal(
    (await economics(rotatedCookie, "wrong-csrf", economicsBody)).statusCode,
    403,
  );
  assert.equal(
    (
      await economics(rotatedCookie, signedIn.csrfToken, {
        ...economicsBody,
        unitCostMicro: "1.5",
      })
    ).statusCode,
    422,
  );
  const recorded = await economics(
    rotatedCookie,
    signedIn.csrfToken,
    economicsBody,
  );
  assert.equal(recorded.statusCode, 201);
  assert.match(recorded.json().data.snapshotHash, /^[0-9a-f]{64}$/);
  assert.equal(
    (
      await economics(rotatedCookie, signedIn.csrfToken, {
        ...economicsBody,
        validFrom: "2031-01-15T00:00:00.000Z",
      })
    ).json().code,
    "ECONOMICS_OVERLAP",
  );
  const listed = (await economics(rotatedCookie)).json().data;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].unitCostMicro, "1500000");
  const snapshots = (
    await economics(rotatedCookie, undefined, undefined, "/snapshots")
  ).json();
  assert.equal(snapshots.data.length, 1);
  assert.equal(snapshots.data[0].economicsId, listed[0].id);
  const economicsAudit = await admin.query(
    "SELECT action, count(*)::int AS count FROM audit_event WHERE tenant_id=$1 AND (action LIKE 'business_economics.%' OR action LIKE 'business_state_snapshot.%') GROUP BY action",
    [workspaceId],
  );
  assert.deepEqual(
    economicsAudit.rows.sort((a, b) => a.action.localeCompare(b.action)),
    [
      { action: "business_economics.recorded", count: 1 },
      { action: "business_state_snapshot.captured", count: 1 },
    ],
  );
  assert.equal(
    (await economics(secondCookie, secondSession.csrfToken, economicsBody))
      .statusCode,
    404,
  );

  const capacityOps = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/capacity/operations",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/capacity/operations",
      })
    ).statusCode,
    401,
  );
  assert.deepEqual((await capacityOps(rotatedCookie)).json(), { data: [] });
  assert.equal(
    (
      await capacityOps(rotatedCookie, signedIn.csrfToken, {
        operation: "release",
        groupId: "70000000-0000-4000-8000-000000000001",
      })
    ).json().code,
    "RESERVATION_NOT_FOUND",
  );
  assert.equal(
    (
      await capacityOps(rotatedCookie, signedIn.csrfToken, {
        operation: "bogus",
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (await capacityOps(secondCookie, secondSession.csrfToken)).statusCode,
    404,
  );

  // S2 multi-resource: one offering draws on two linked windows with factors.
  const bundleSkus = {
    request: `req-${runSuffix}`,
    first: `res-a-${runSuffix}`,
    second: `res-b-${runSuffix}`,
  };
  for (const [sku, name] of [
    [bundleSkus.request, "Requested bundle"],
    [bundleSkus.first, "Shared resource A"],
    [bundleSkus.second, "Shared resource B"],
  ]) {
    const response = await offering(rotatedCookie, {
      ...newOffering,
      sku,
      name,
      unitCode: "unit",
    });
    assert.equal(response.statusCode, 201, response.payload);
  }
  // The list response is looked up by the unique name each offering was given.
  const offeringIdFor = async (name) =>
    (await offering(rotatedCookie))
      .json()
      .data.find((item) => item.name === name).id;
  const requestId = await offeringIdFor("Requested bundle");
  const firstId = await offeringIdFor("Shared resource A");
  const secondId = await offeringIdFor("Shared resource B");
  const declareFor = (offeringId, available) =>
    app.inject({
      url: offeringsUrl + "/" + offeringId + "/capacity",
      method: "POST",
      headers: {
        cookie: rotatedCookie,
        origin,
        "x-csrf-token": signedIn.csrfToken,
      },
      payload: { from: "2027-04-01", until: "2027-05-01", available },
    });
  assert.equal((await declareFor(firstId, "100")).statusCode, 201);
  assert.equal((await declareFor(secondId, "5")).statusCode, 201);
  const windowFor = async (offeringId) =>
    (
      await app.inject({
        url: offeringsUrl + "/" + offeringId + "/capacity",
        method: "GET",
        headers: { cookie: rotatedCookie },
      })
    ).json().data[0].id;
  const firstWindow = await windowFor(firstId);
  const secondWindow = await windowFor(secondId);
  const linkOps = (payload) =>
    capacityOps(rotatedCookie, signedIn.csrfToken, payload);
  assert.equal(
    (await linkOps({ operation: "verify", capacityId: firstWindow }))
      .statusCode,
    200,
  );
  assert.equal(
    (await linkOps({ operation: "verify", capacityId: secondWindow }))
      .statusCode,
    200,
  );
  assert.equal(
    (
      await linkOps({
        operation: "link",
        offeringId: requestId,
        capacityId: firstWindow,
        factor: "2",
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await linkOps({
        operation: "link",
        offeringId: requestId,
        capacityId: secondWindow,
        factor: "1",
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await linkOps({
        operation: "link",
        offeringId: requestId,
        capacityId: firstWindow,
        factor: "3",
      })
    ).json().code,
    "CAPACITY_LINK_EXISTS",
  );
  assert.equal(
    (
      await linkOps({
        operation: "link",
        offeringId: requestId,
        capacityId: secondWindow,
        factor: "0",
      })
    ).statusCode,
    422,
  );
  const planFor = (query) =>
    app.inject({
      url:
        workspaces +
        "/" +
        workspaceId +
        "/capacity/plan?" +
        new URLSearchParams({ offeringId: requestId, ...query }).toString(),
      method: "GET",
      headers: { cookie: rotatedCookie },
    });
  const feasible = (
    await planFor({ units: "2", from: "2027-04-05", until: "2027-04-10" })
  ).json().data.quote;
  assert.equal(feasible.state, "FEASIBLE");
  assert.deepEqual(
    feasible.resources.map((item) => Number(item.need)).sort((a, b) => a - b),
    [2, 4],
  );
  const short = (
    await planFor({ units: "10", from: "2027-04-05", until: "2027-04-10" })
  ).json().data.quote;
  assert.equal(short.state, "INSUFFICIENT");
  const reservedQty = async (capacityId) =>
    Number(
      (
        await admin.query(
          "SELECT reserved_qty::text AS qty FROM operational_capacity WHERE id = $1",
          [capacityId],
        )
      ).rows[0].qty,
    );
  const reserved = await linkOps({
    operation: "reserve",
    offeringId: requestId,
    units: "2",
    from: "2027-04-05",
    until: "2027-04-10",
  });
  assert.equal(reserved.statusCode, 201, reserved.payload);
  assert.equal(reserved.json().data.reservations, 2);
  assert.equal(await reservedQty(firstWindow), 4);
  assert.equal(await reservedQty(secondWindow), 2);
  const overbooked = await linkOps({
    operation: "reserve",
    offeringId: requestId,
    units: "10",
    from: "2027-04-05",
    until: "2027-04-10",
  });
  assert.equal(overbooked.statusCode, 409);
  assert.equal(overbooked.json().code, "CAPACITY_INSUFFICIENT");
  // The first resource alone could cover the overbooked request; the failed
  // reservation must not leave any of its quantity behind.
  assert.equal(await reservedQty(firstWindow), 4);
  assert.equal(await reservedQty(secondWindow), 2);

  const twinRecords = (cookie, csrf, entity, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/twin/records/" + entity,
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (await twinRecords(rotatedCookie, undefined, "unknown")).statusCode,
    422,
  );
  assert.deepEqual(
    (await twinRecords(rotatedCookie, undefined, "capability")).json(),
    { data: [] },
  );
  assert.equal(
    (
      await twinRecords(rotatedCookie, signedIn.csrfToken, "capability", {
        operation: "create",
        name: "Route check",
      })
    ).statusCode,
    201,
  );
  assert.equal(
    (
      await twinRecords(secondCookie, secondSession.csrfToken, "capability", {
        operation: "create",
        name: "Revoked member",
      })
    ).statusCode,
    404,
  );

  const onboarding = (cookie, csrf, advance) =>
    app.inject({
      method: advance ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/onboarding",
      headers: advance ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload: advance ? { operation: "advance" } : undefined,
    });
  const initialOnboarding = await onboarding(rotatedCookie);
  assert.equal(initialOnboarding.statusCode, 200);
  // Settings can no longer set the stored step, so progress starts at 0 and
  // moves only through the wizard, which checks the workspace data.
  assert.equal(initialOnboarding.json().data.step, 0);
  assert.equal(initialOnboarding.json().data.steps.length, 5);
  assert.ok(initialOnboarding.json().data.steps.every((x) => x.satisfied));
  assert.equal(
    (await onboarding(rotatedCookie, "forged-token", true)).statusCode,
    403,
  );
  const advanced = await onboarding(rotatedCookie, signedIn.csrfToken, true);
  assert.equal(advanced.statusCode, 200);
  assert.equal(advanced.json().data.step, 1);
  assert.equal((await onboarding(secondCookie)).statusCode, 404);
  const onboardingAudit = await admin.query(
    "SELECT count(*)::int AS n FROM audit_event WHERE tenant_id = $1 AND action = 'onboarding.advanced'",
    [workspaceId],
  );
  assert.equal(onboardingAudit.rows[0].n, 1);

  const knowledge = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/knowledge",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/knowledge",
      })
    ).statusCode,
    401,
  );
  assert.deepEqual((await knowledge(rotatedCookie)).json(), { data: [] });
  assert.equal(
    (
      await knowledge(rotatedCookie, "forged-token", {
        operation: "create_base",
        name: "Route manuals",
      })
    ).statusCode,
    403,
  );
  const baseCreate = await knowledge(rotatedCookie, signedIn.csrfToken, {
    operation: "create_base",
    name: "Route manuals",
  });
  assert.equal(baseCreate.statusCode, 201);
  const knowledgeBaseId = baseCreate.json().data.id;
  assert.equal(
    (
      await knowledge(rotatedCookie, signedIn.csrfToken, {
        operation: "create_base",
        name: "Route manuals",
      })
    ).statusCode,
    409,
  );
  assert.equal(
    (
      await knowledge(rotatedCookie, signedIn.csrfToken, {
        operation: "add_document",
        knowledgeBaseId: "90000000-0000-4000-8000-000000000009",
        title: "Orphan",
        bodyText: "Orphan body text",
      })
    ).statusCode,
    404,
  );
  const bodyText = "Cold storage holds 500 pallets per week. ".repeat(60);
  const documentAdd = await knowledge(rotatedCookie, signedIn.csrfToken, {
    operation: "add_document",
    knowledgeBaseId,
    title: "Warehouse handbook",
    bodyText,
  });
  assert.equal(documentAdd.statusCode, 201);
  assert.ok(documentAdd.json().data.chunkCount >= 3);
  assert.equal(
    (
      await knowledge(rotatedCookie, signedIn.csrfToken, {
        operation: "add_document",
        knowledgeBaseId,
        title: "Warehouse handbook copy",
        bodyText,
      })
    ).statusCode,
    409,
  );
  const search = await knowledge(rotatedCookie, signedIn.csrfToken, {
    operation: "search",
    query: "pallets",
  });
  assert.equal(search.statusCode, 200);
  assert.ok(search.json().data.length >= 1);
  assert.equal(typeof search.json().data[0].rank, "number");
  const embeddedChunks = await admin.query(
    "SELECT count(*)::int AS n FROM knowledge_chunk WHERE tenant_id = $1 AND document_id = $2 AND embedding IS NOT NULL",
    [workspaceId, documentAdd.json().data.id],
  );
  assert.equal(embeddedChunks.rows[0].n, documentAdd.json().data.chunkCount);
  assert.equal(
    (
      await knowledge(rotatedCookie, signedIn.csrfToken, {
        operation: "search",
        query: "x",
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await knowledge(rotatedCookie, signedIn.csrfToken, {
        operation: "rename",
      })
    ).statusCode,
    422,
  );
  assert.equal(
    (
      await knowledge(secondCookie, secondSession.csrfToken, {
        operation: "search",
        query: "pallets",
      })
    ).statusCode,
    404,
  );
  const knowledgeAudit = await admin.query(
    "SELECT action, count(*)::int AS n FROM audit_event WHERE tenant_id = $1 AND action LIKE 'knowledge.%' GROUP BY action ORDER BY action",
    [workspaceId],
  );
  assert.deepEqual(knowledgeAudit.rows, [
    { action: "knowledge.base_created", n: 1 },
    { action: "knowledge.document_added", n: 1 },
  ]);

  const discover = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/discover",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/discover",
      })
    ).statusCode,
    401,
  );
  assert.deepEqual((await discover(rotatedCookie)).json().data.signals, []);
  const signalInput = {
    operation: "create_signal",
    sourceKind: "RFQ",
    title: "Hotel lobby planter tender",
    summary: "Hotels need ceramic planters for lobby refresh",
    observedAt: new Date().toISOString(),
  };
  assert.equal(
    (await discover(rotatedCookie, "forged-token", signalInput)).statusCode,
    403,
  );
  const signalCreate = await discover(
    rotatedCookie,
    signedIn.csrfToken,
    signalInput,
  );
  assert.equal(signalCreate.statusCode, 201, signalCreate.payload);
  const demandSignalId = signalCreate.json().data.id;
  const lobbyOffering = await offering(rotatedCookie, {
    ...newOffering,
    sku: `lobby-${runSuffix}`,
    name: "Ceramic lobby planter",
    description: "Ceramic planters for hotel lobbies",
    priceMin: "249",
    priceMax: "250",
  });
  assert.equal(lobbyOffering.statusCode, 201, lobbyOffering.payload);
  const scoreInput = {
    operation: "create_match",
    demandSignalId,
    targetKind: "OFFERING",
    targetId: lobbyOffering.json().data.id,
  };
  assert.equal(
    (await discover(rotatedCookie, "forged-token", scoreInput)).statusCode,
    403,
  );
  const scored = await discover(rotatedCookie, signedIn.csrfToken, scoreInput);
  assert.equal(scored.statusCode, 201, scored.payload);
  const match = scored.json().data;
  assert.equal(match.feasibilityStatus, "FEASIBLE");
  assert.ok(
    Number.isInteger(match.fitScore) &&
      match.fitScore >= 0 &&
      match.fitScore <= 100,
  );
  assert.equal(
    (await discover(rotatedCookie, signedIn.csrfToken, scoreInput)).statusCode,
    409,
  );
  const discoverState = (await discover(rotatedCookie)).json().data;
  assert.equal(discoverState.signals.length, 1);
  assert.equal(discoverState.signals[0].matches[0].fitScore, match.fitScore);
  assert.equal(
    discoverState.signals[0].matches[0].feasibility.status,
    "FEASIBLE",
  );
  assert.equal(
    discoverState.signals[0].matches[0].target.name,
    "Ceramic lobby planter",
  );
  const timedSignal = await discover(rotatedCookie, signedIn.csrfToken, {
    ...signalInput,
    title: "Timed tender without verified capacity",
  });
  assert.equal(timedSignal.statusCode, 201);
  const capacityMatch = await discover(rotatedCookie, signedIn.csrfToken, {
    operation: "create_match",
    demandSignalId: timedSignal.json().data.id,
    targetKind: "OFFERING",
    targetId: lobbyOffering.json().data.id,
    requestedUnits: "12.5",
    windowStart: "2030-01-01T00:00:00.000Z",
    windowEnd: "2030-01-02T00:00:00.000Z",
  });
  assert.equal(capacityMatch.statusCode, 201, capacityMatch.payload);
  assert.equal(capacityMatch.json().data.capacityState, "NO_CAPACITY");
  assert.equal(capacityMatch.json().data.feasibilityStatus, "UNKNOWN");
  assert.equal(capacityMatch.json().data.fitScore, null);
  const capacitySignalState = (await discover(rotatedCookie))
    .json()
    .data.signals.find((signal) => signal.id === timedSignal.json().data.id);
  assert.equal(capacitySignalState.matches[0].capacityState, "NO_CAPACITY");
  assert.equal(
    (
      await discover(rotatedCookie, signedIn.csrfToken, {
        operation: "create_match",
        demandSignalId: timedSignal.json().data.id,
        targetKind: "OFFERING",
        targetId: lobbyOffering.json().data.id,
        requestedUnits: "12.5",
      })
    ).statusCode,
    422,
  );
  const decision = await discover(rotatedCookie, signedIn.csrfToken, {
    operation: "record_decision",
    matchId: match.id,
    action: "DEFER",
    reason: "Waiting for the tender date",
  });
  assert.equal(decision.statusCode, 201, decision.payload);
  // The second member was revoked above, so the workspace is invisible to it.
  assert.equal((await discover(secondCookie)).statusCode, 404);
  assert.equal(
    (await discover(secondCookie, secondSession.csrfToken, signalInput))
      .statusCode,
    404,
  );
  const discoverAudit = await admin.query(
    "SELECT action, count(*)::int AS n FROM audit_event WHERE tenant_id = $1 AND action LIKE 'discover.%' GROUP BY action ORDER BY action",
    [workspaceId],
  );
  assert.deepEqual(discoverAudit.rows, [
    { action: "discover.decision_recorded", n: 1 },
    { action: "discover.match_recorded", n: 2 },
    { action: "discover.signal_created", n: 2 },
  ]);

  // S3 capability capacity and re-scoring. A capability is verified only through
  // its linked offerings, and each re-score appends an immutable revision.
  const lobbyCapability = await twinRecords(
    rotatedCookie,
    signedIn.csrfToken,
    "capability",
    { operation: "create", name: "Lobby styling " + runSuffix },
  );
  assert.equal(lobbyCapability.statusCode, 201, lobbyCapability.payload);
  const capabilityId = lobbyCapability.json().data.id;
  const lobbyOfferingId = lobbyOffering.json().data.id;
  const linkInput = {
    operation: "link_capability",
    capabilityId,
    offeringId: lobbyOfferingId,
  };
  assert.equal(
    (await discover(rotatedCookie, "forged-token", linkInput)).statusCode,
    403,
  );
  assert.equal(
    (await discover(secondCookie, secondSession.csrfToken, linkInput))
      .statusCode,
    404,
  );
  const linked = await discover(rotatedCookie, signedIn.csrfToken, linkInput);
  assert.equal(linked.statusCode, 201, linked.payload);
  assert.equal(
    (await discover(rotatedCookie, signedIn.csrfToken, linkInput)).statusCode,
    409,
  );
  assert.deepEqual(
    (await discover(rotatedCookie))
      .json()
      .data.capabilityLinks.map((link) => [link.capabilityId, link.offeringId]),
    [[capabilityId, lobbyOfferingId]],
  );

  const capabilityMatch = await discover(rotatedCookie, signedIn.csrfToken, {
    operation: "create_match",
    demandSignalId: timedSignal.json().data.id,
    targetKind: "CAPABILITY",
    targetId: capabilityId,
    requestedUnits: "12.5",
    windowStart: "2030-01-01T00:00:00.000Z",
    windowEnd: "2030-01-02T00:00:00.000Z",
  });
  assert.equal(capabilityMatch.statusCode, 201, capabilityMatch.payload);
  assert.equal(capabilityMatch.json().data.capacityState, "NO_CAPACITY");

  const allMatches = async () =>
    (await discover(rotatedCookie))
      .json()
      .data.signals.flatMap((signal) => signal.matches);
  const storedCapability = (await allMatches()).find(
    (item) => item.id === capabilityMatch.json().data.id,
  );
  assert.equal(Number(storedCapability.demand.requestedUnits), 12.5);
  assert.deepEqual(storedCapability.stale, []);

  const rescoreInput = { operation: "rescore" };
  assert.equal(
    (await discover(rotatedCookie, "forged-token", rescoreInput)).statusCode,
    403,
  );
  const unchanged = await discover(
    rotatedCookie,
    signedIn.csrfToken,
    rescoreInput,
  );
  assert.equal(unchanged.statusCode, 200, unchanged.payload);
  assert.equal(unchanged.json().data.rescored, 0);

  const weights = await discover(rotatedCookie, signedIn.csrfToken, {
    operation: "set_scoring_config",
    evidenceBps: 5000,
    freshnessBps: 3000,
    commercialBps: 2000,
  });
  assert.equal(weights.statusCode, 201, weights.payload);
  const changed = (await allMatches()).filter((item) =>
    item.stale.includes("SCORING_CONFIG_CHANGED"),
  );
  assert.equal(changed.length, 3);
  const rescored = await discover(
    rotatedCookie,
    signedIn.csrfToken,
    rescoreInput,
  );
  assert.equal(rescored.statusCode, 200, rescored.payload);
  assert.equal(rescored.json().data.rescored, 3);
  for (const item of await allMatches()) {
    assert.deepEqual(item.stale, []);
    assert.equal(item.rescoreCount, 1);
  }
  assert.equal(
    (await discover(rotatedCookie, signedIn.csrfToken, rescoreInput)).json()
      .data.rescored,
    0,
  );

  const capabilityAudit = await admin.query(
    "SELECT action, count(*)::int AS n FROM audit_event WHERE tenant_id = $1 AND action IN ('capability.offering_linked', 'discover.match_rescored') GROUP BY action ORDER BY action",
    [workspaceId],
  );
  assert.deepEqual(capabilityAudit.rows, [
    { action: "capability.offering_linked", n: 1 },
    { action: "discover.match_rescored", n: 3 },
  ]);

  // A changed economics version makes every match stale; a re-score clears it.
  await admin.query(
    "INSERT INTO business_economics (tenant_id, currency, unit_cost_micro, valid_from) VALUES ($1, 'INR', 1000000, now())",
    [workspaceId],
  );
  const matchesAfterEconomics = (await discover(rotatedCookie))
    .json()
    .data.signals.flatMap((signal) => signal.matches);
  assert.ok(matchesAfterEconomics.length > 0);
  for (const item of matchesAfterEconomics)
    assert.ok(item.stale.includes("ECONOMICS_CHANGED"), JSON.stringify(item));
  const rescoredAfterEconomics = await discover(
    rotatedCookie,
    signedIn.csrfToken,
    rescoreInput,
  );
  assert.equal(
    rescoredAfterEconomics.statusCode,
    200,
    rescoredAfterEconomics.payload,
  );
  assert.equal(
    rescoredAfterEconomics.json().data.rescored,
    matchesAfterEconomics.length,
  );
  const matchesAfterRescore = (await discover(rotatedCookie))
    .json()
    .data.signals.flatMap((signal) => signal.matches);
  for (const item of matchesAfterRescore) assert.deepEqual(item.stale, []);

  // S5 engagement: auth, CSRF, validation, lead and draft creation, approval gate.
  const engagement = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/engagement",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/engagement",
      })
    ).statusCode,
    401,
  );
  const engEmpty = await engagement(rotatedCookie);
  assert.equal(engEmpty.statusCode, 200);
  assert.deepEqual(engEmpty.json().data.leads, []);
  assert.equal(engEmpty.json().data.killSwitch.engaged, false);
  assert.equal(
    (
      await engagement(rotatedCookie, "forged-token", {
        operation: "create_lead",
        displayName: "Forged lead",
        sourceKind: "REFERRAL",
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await engagement(rotatedCookie, signedIn.csrfToken, {
        operation: "drop_all",
      })
    ).statusCode,
    422,
  );
  const lead = await engagement(rotatedCookie, signedIn.csrfToken, {
    operation: "create_lead",
    displayName: "Riverbank Nursery",
    sourceKind: "REFERRAL",
  });
  assert.equal(lead.statusCode, 201);
  const engLeadId = lead.json().data.id;
  const draft = await engagement(rotatedCookie, signedIn.csrfToken, {
    operation: "create_draft",
    leadId: engLeadId,
    destination: "nritax.ai/outreach",
    payload: "Synthetic outreach from the integration fixture",
    costMicro: "1200",
    currency: "INR",
    policyVersion: "v1",
    expiresAt: new Date(Date.now() + 2 * 86400000).toISOString(),
  });
  assert.equal(draft.statusCode, 201);
  const engDraftId = draft.json().data.id;
  // Nothing dispatches without an approval, even for an owner.
  const early = await engagement(rotatedCookie, signedIn.csrfToken, {
    operation: "dispatch_draft",
    draftId: engDraftId,
  });
  assert.equal(early.statusCode, 409);
  assert.equal(early.json().code, "APPROVAL_REQUIRED");
  const engSnapshot = (await engagement(rotatedCookie)).json().data;
  assert.equal(engSnapshot.drafts.length, 1);
  assert.match(engSnapshot.drafts[0].envelopeSha256, /^[0-9a-f]{64}$/);

  // S6 data requests: auth, CSRF, validation, export, deletion scheduling and cancel.
  const privacy = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/privacy",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/privacy",
      })
    ).statusCode,
    401,
  );
  const privacyForged = await privacy(rotatedCookie, "forged-token", {
    operation: "request_export",
  });
  assert.equal(privacyForged.statusCode, 403);
  assert.equal(privacyForged.json().code, "CSRF_REJECTED");
  const privacyInvalid = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "execute_delete",
    requestId: "not-a-uuid",
  });
  assert.equal(privacyInvalid.statusCode, 422);
  const privacyExport = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "request_export",
  });
  assert.equal(privacyExport.statusCode, 200);
  assert.ok(Array.isArray(privacyExport.json().data.export.leads));
  const privacyDelete = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "request_delete",
  });
  assert.equal(privacyDelete.statusCode, 201);
  const deletionId = privacyDelete.json().data.requestId;
  assert.match(privacyDelete.json().data.scheduledFor, /^\d{4}-\d{2}-\d{2}/);
  const privacyRepeat = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "request_delete",
  });
  assert.equal(privacyRepeat.statusCode, 409);
  assert.equal(privacyRepeat.json().code, "DELETE_ALREADY_SCHEDULED");
  const privacyEarly = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "execute_delete",
    requestId: deletionId,
  });
  assert.equal(privacyEarly.statusCode, 409);
  assert.equal(privacyEarly.json().code, "DELETE_COOLING_OFF");
  const privacyCancel = await privacy(rotatedCookie, signedIn.csrfToken, {
    operation: "cancel_request",
    requestId: deletionId,
  });
  assert.equal(privacyCancel.statusCode, 200);
  const privacyList = (await privacy(rotatedCookie)).json().data.requests;
  assert.ok(
    privacyList.some((r) => r.kind === "EXPORT" && r.status === "COMPLETED"),
  );
  assert.ok(
    privacyList.some((r) => r.id === deletionId && r.status === "CANCELLED"),
  );

  // S6 commercial analytics: auth, validation, JSON summary and formula-safe CSV.
  const analyticsUrl = workspaces + "/" + workspaceId + "/analytics";
  assert.equal(
    (await app.inject({ method: "GET", url: analyticsUrl })).statusCode,
    401,
  );
  const analyticsBad = await app.inject({
    method: "GET",
    url: analyticsUrl + "?currency=usd1",
    headers: { cookie: rotatedCookie },
  });
  assert.equal(analyticsBad.statusCode, 422);
  const analytics = await app.inject({
    method: "GET",
    url: analyticsUrl,
    headers: { cookie: rotatedCookie },
  });
  assert.equal(analytics.statusCode, 200);
  assert.ok(Array.isArray(analytics.json().data.totals));
  assert.equal(analytics.json().data.reconciliation.state, "EMPTY");
  const analyticsCsv = await app.inject({
    method: "GET",
    url: analyticsUrl + "/export.csv",
    headers: { cookie: rotatedCookie },
  });
  assert.equal(analyticsCsv.statusCode, 200);
  assert.match(analyticsCsv.headers["content-type"], /^text\/csv/);
  assert.match(
    analyticsCsv.body,
    /^row_type,currency,source,amount_micro,entry_count\r\n/,
  );

  // Real workspaces are never flagged as demo workspaces.
  const demoCheck = await app.inject({
    method: "GET",
    url: workspaces + "/" + workspaceId,
    headers: { cookie: rotatedCookie },
  });
  assert.equal(demoCheck.statusCode, 200);
  assert.equal(demoCheck.json().data.demo_mode, false);

  const ai = (cookie, csrf, payload) =>
    app.inject({
      method: payload ? "POST" : "GET",
      url: workspaces + "/" + workspaceId + "/ai",
      headers: payload ? { cookie, origin, "x-csrf-token": csrf } : { cookie },
      payload,
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/ai",
      })
    ).statusCode,
    401,
  );
  const aiEmpty = await ai(rotatedCookie);
  assert.equal(aiEmpty.statusCode, 200);
  assert.deepEqual(aiEmpty.json().data.goals, []);
  assert.equal(aiEmpty.json().data.budget.limitMicro, null);
  assert.equal(
    (
      await ai(rotatedCookie, "forged-token", {
        operation: "create_goal",
        title: "Forged goal",
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (await ai(rotatedCookie, signedIn.csrfToken, { operation: "drop_all" }))
      .statusCode,
    422,
  );

  const goal = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "create_goal",
    title: "Nursery follow-up goal",
    objective: "Score inbound RFQs weekly",
  });
  assert.equal(goal.statusCode, 201);
  const goalId = goal.json().data.id;

  // Fail closed: no budget policy means no admission and no reservation.
  const unfunded = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "admit_run",
    goalId,
    requestedToolKeys: [],
    maxSteps: 3,
    maxCostMicro: "100",
  });
  assert.equal(unfunded.statusCode, 409);
  assert.equal(unfunded.json().code, "BUDGET_NOT_CONFIGURED");

  const policy = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "set_budget_policy",
    limitMicro: "1000000",
  });
  assert.equal(policy.statusCode, 201);
  const enableTool = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "set_tool_enabled",
    toolKey: "knowledge.search",
    enabled: true,
  });
  assert.equal(enableTool.statusCode, 200);

  // @demandda/domain refuses a disabled tool and an over-budget request.
  const disabledTool = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "admit_run",
    goalId,
    requestedToolKeys: ["drafts.create"],
    maxSteps: 3,
    maxCostMicro: "100",
  });
  assert.equal(disabledTool.statusCode, 403);
  assert.equal(disabledTool.json().code, "TOOL_NOT_AUTHORIZED");
  const overBudget = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "admit_run",
    goalId,
    requestedToolKeys: ["knowledge.search"],
    maxSteps: 5,
    maxCostMicro: "1000001",
  });
  assert.equal(overBudget.statusCode, 409);
  assert.equal(overBudget.json().code, "BUDGET_EXCEEDED");

  for (const bad of [
    { maxSteps: 0, maxCostMicro: "100" },
    { maxSteps: 3, maxCostMicro: "1.5" },
    { maxSteps: 3.5, maxCostMicro: "100" },
  ]) {
    assert.equal(
      (
        await ai(rotatedCookie, signedIn.csrfToken, {
          operation: "admit_run",
          goalId,
          requestedToolKeys: ["knowledge.search"],
          ...bad,
        })
      ).statusCode,
      422,
    );
  }

  const admitted = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "admit_run",
    goalId,
    requestedToolKeys: ["knowledge.search"],
    maxSteps: 5,
    maxCostMicro: "400000",
  });
  assert.equal(admitted.statusCode, 201);
  assert.equal(admitted.json().data.status, "QUEUED");
  assert.equal(admitted.json().data.reservedMicro, "400000");
  const runId = admitted.json().data.runId;

  const staleStart = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "start_run",
    runId,
    fenceToken: 1,
  });
  assert.equal(staleStart.statusCode, 409);
  assert.equal(staleStart.json().code, "FENCE_REJECTED");
  const started = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "start_run",
    runId,
    fenceToken: 0,
  });
  assert.equal(started.statusCode, 200);
  assert.equal(started.json().data.fenceToken, 1);

  const finished = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "finish_run",
    runId,
    fenceToken: 1,
    status: "SUCCEEDED",
    actualMicro: "250000",
  });
  assert.equal(finished.statusCode, 200);
  assert.equal(finished.json().data.releasedMicro, "150000");

  const settled = (await ai(rotatedCookie)).json().data;
  assert.equal(settled.budget.committedMicro, "250000");
  assert.equal(settled.budget.limitMicro, "1000000");
  assert.equal(settled.runs.length, 2);
  assert.ok(settled.runs.some((run) => run.status === "BUDGET_EXCEEDED"));
  assert.ok(settled.runs.some((run) => run.status === "SUCCEEDED"));

  const schedule = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "create_schedule",
    goalId,
    cadence: "WEEKLY",
    nextRunAt: "2030-01-01T00:00:00Z",
  });
  assert.equal(schedule.statusCode, 201);
  const pausedSchedule = await ai(rotatedCookie, signedIn.csrfToken, {
    operation: "set_schedule_enabled",
    scheduleId: schedule.json().data.id,
    enabled: false,
  });
  assert.equal(pausedSchedule.statusCode, 200);

  // A revoked member sees and changes nothing.
  assert.equal((await ai(secondCookie)).statusCode, 404);
  assert.equal(
    (
      await ai(secondCookie, secondSession.csrfToken, {
        operation: "create_goal",
        title: "Revoked goal",
      })
    ).statusCode,
    404,
  );

  const stream = (cookie, query = "", extraHeaders = {}) =>
    app.inject({
      method: "GET",
      url: workspaces + "/" + workspaceId + "/ai/stream" + query,
      headers: { cookie, ...extraHeaders },
    });
  assert.equal(
    (
      await app.inject({
        method: "GET",
        url: workspaces + "/" + workspaceId + "/ai/stream?events=1",
      })
    ).statusCode,
    401,
  );
  assert.equal(
    (
      await stream(rotatedCookie, "?events=1", {
        origin: "https://evil.example.invalid",
      })
    ).statusCode,
    403,
  );
  assert.equal((await stream(secondCookie, "?events=1")).statusCode, 404);
  assert.equal((await stream(rotatedCookie, "?events=0")).statusCode, 422);
  assert.equal((await stream(rotatedCookie, "?events=21")).statusCode, 422);
  const snapshot = await stream(rotatedCookie, "?events=1");
  assert.equal(snapshot.statusCode, 200);
  assert.match(snapshot.headers["content-type"], /^text\/event-stream/);
  assert.match(snapshot.body, /^event: snapshot\ndata: \{.*"budget":\{/);
  assert.match(snapshot.body, /event: end\ndata: \{"reason":"bounded"\}/);

  const aiAudit = await admin.query(
    "SELECT action, count(*)::int AS n FROM audit_event WHERE tenant_id = $1 AND action LIKE 'ai.%' GROUP BY action ORDER BY action",
    [workspaceId],
  );
  assert.deepEqual(aiAudit.rows, [
    { action: "ai.budget_policy_set", n: 1 },
    { action: "ai.goal_created", n: 1 },
    { action: "ai.run_admitted", n: 1 },
    { action: "ai.run_budget_exceeded", n: 1 },
    { action: "ai.run_finished", n: 1 },
    { action: "ai.run_started", n: 1 },
    { action: "ai.schedule_created", n: 1 },
    { action: "ai.schedule_updated", n: 1 },
    { action: "ai.tool_config_set", n: 1 },
  ]);

  // Chat: a member posts a message and proposes a typed goal. The proposer
  // cannot approve their own proposal, and the transcript streams over SSE.
  const chatUrl = workspaces + "/" + workspaceId + "/ai/chat";
  const chatCall = (cookie, csrf, path, payload) =>
    app.inject({
      method: payload === undefined ? "GET" : "POST",
      url: chatUrl + path,
      headers:
        payload === undefined
          ? { cookie }
          : { cookie, origin, "x-csrf-token": csrf },
      payload,
    });
  assert.equal(
    (await app.inject({ method: "GET", url: chatUrl })).statusCode,
    401,
  );
  const emptyChat = await chatCall(rotatedCookie, undefined, "");
  assert.equal(emptyChat.statusCode, 200);
  assert.deepEqual(emptyChat.json().data.messages, []);
  assert.equal(
    (
      await chatCall(rotatedCookie, "forged-token", "/messages", {
        body: "Forged message",
      })
    ).statusCode,
    403,
  );
  assert.equal(
    (
      await chatCall(rotatedCookie, signedIn.csrfToken, "/messages", {
        body: "",
      })
    ).statusCode,
    422,
  );
  const posted = await chatCall(
    rotatedCookie,
    signedIn.csrfToken,
    "/messages",
    {
      body: "Prioritise the EU pilot.",
    },
  );
  assert.equal(posted.statusCode, 201);
  const messageId = posted.json().data.id;
  assert.equal(typeof messageId, "string");
  const proposed = await chatCall(
    rotatedCookie,
    signedIn.csrfToken,
    "/proposals",
    {
      messageId,
      kind: "CREATE_GOAL",
      payload: { title: "EU pilot", objective: "Run the pilot" },
    },
  );
  assert.equal(proposed.statusCode, 201);
  assert.equal(proposed.json().data.status, "PENDING_APPROVAL");
  const proposalId = proposed.json().data.id;
  const selfDecision = await chatCall(
    rotatedCookie,
    signedIn.csrfToken,
    "/proposals/" + proposalId + "/decision",
    { decision: "APPROVE" },
  );
  assert.equal(selfDecision.statusCode, 403);
  assert.equal(selfDecision.json().code, "SELF_APPROVAL_FORBIDDEN");
  assert.equal((await chatCall(secondCookie, undefined, "")).statusCode, 404);

  const chatStream = await stream(rotatedCookie, "?events=2");
  assert.equal(chatStream.statusCode, 200);
  assert.match(chatStream.body, /event: snapshot\ndata: \{.*"budget":\{/);
  assert.match(
    chatStream.body,
    /event: chat\ndata: \{"messages":\[.*Prioritise the EU pilot\./,
  );
  assert.match(chatStream.body, /event: end\ndata: \{"reason":"bounded"\}/);

  // S4: a tool-bearing run the worker failed shows its task on the stream.
  const member = await admin.query(
    "SELECT user_id FROM tenant_member WHERE tenant_id = $1 AND status = 'ACTIVE' LIMIT 1",
    [workspaceId],
  );
  const agentGoal = await admin.query(
    "INSERT INTO goal (tenant_id, title, objective, created_by) VALUES ($1, 'Synthetic task goal', '', $2) RETURNING id",
    [workspaceId, member.rows[0].user_id],
  );
  const agentRun = await admin.query(
    `INSERT INTO agent_run (tenant_id, goal_id, status, requested_tool_keys, max_steps, reserved_micro, actual_micro, period_start, requested_by)
     VALUES ($1, $2, 'FAILED', '["knowledge.search"]', 1, 0, 0, date_trunc('month', now())::date, $3) RETURNING id`,
    [workspaceId, agentGoal.rows[0].id, member.rows[0].user_id],
  );
  await admin.query(
    `INSERT INTO agent_task (tenant_id, agent_run_id, ordinal, tool_key, status, output)
     VALUES ($1, $2, 1, 'knowledge.search', 'FAILED', '{"reason":"TOOL_EXECUTOR_NOT_IMPLEMENTED"}')`,
    [workspaceId, agentRun.rows[0].id],
  );
  const taskStream = await stream(rotatedCookie, "?events=3");
  assert.equal(taskStream.statusCode, 200);
  assert.match(taskStream.body, /event: snapshot\ndata: \{.*"budget":\{/);
  // jsonb orders keys by length, so the task fields are matched independently.
  assert.match(taskStream.body, /event: agent_task\ndata: \{"tasks":\[\{/);
  assert.match(taskStream.body, /"toolKey":"knowledge\.search"/);
  assert.match(taskStream.body, /"status":"FAILED"/);
  assert.match(taskStream.body, /"reason":"TOOL_EXECUTOR_NOT_IMPLEMENTED"/);
  assert.match(taskStream.body, /event: end\ndata: \{"reason":"bounded"\}/);
  assert.equal((await stream(secondCookie, "?events=3")).statusCode, 404);

  await admin.query("UPDATE tenant SET status = 'SUSPENDED' WHERE id = $1", [
    workspaceId,
  ]);
  assert.equal((await read(rotatedCookie, "/" + workspaceId)).statusCode, 409);
  assert.equal(
    (await facts(rotatedCookie, signedIn.csrfToken, fact)).statusCode,
    409,
  );

  // T-23 signed connector webhooks: account binding and event replay protection.
  const webhookSecret = "test-webhook-secret-never-for-production";
  const priorWebhookSecret = process.env.DEMANDDA_WEBHOOK_SECRET_NRITAX_AI;
  process.env.DEMANDDA_WEBHOOK_SECRET_NRITAX_AI = webhookSecret;
  t.after(() => {
    if (priorWebhookSecret === undefined)
      delete process.env.DEMANDDA_WEBHOOK_SECRET_NRITAX_AI;
    else process.env.DEMANDDA_WEBHOOK_SECRET_NRITAX_AI = priorWebhookSecret;
  });
  const webhookAccount = `account-${runSuffix}`;
  await admin.query(
    `INSERT INTO connector_config (tenant_id, provider, enabled, updated_by, account_ref)
     VALUES ($1, 'NRITAX_AI', true, $2, $3)`,
    [workspaceId, signedIn.userId, webhookAccount],
  );
  const webhookBody = JSON.stringify({ event: "lead.updated", id: runSuffix });
  const webhookTimestamp = String(Math.floor(Date.now() / 1000));
  const webhookSignature = createHmac("sha256", webhookSecret)
    .update(`${webhookTimestamp}.${webhookBody}`)
    .digest("hex");
  const sendWebhook = (account, event) =>
    app.inject({
      method: "POST",
      url: "/api/v1/connectors/nritax-ai/webhooks",
      headers: {
        "content-type": "application/json",
        "x-demandda-account": account,
        "x-demandda-event": event,
        "x-demandda-timestamp": webhookTimestamp,
        "x-demandda-signature": webhookSignature,
      },
      payload: webhookBody,
    });
  const mismatchedWebhook = await sendWebhook(
    `other-${runSuffix}`,
    `event-mismatch-${runSuffix}`,
  );
  assert.equal(mismatchedWebhook.statusCode, 403);
  assert.equal(mismatchedWebhook.json().code, "ACCOUNT_MISMATCH");
  const acceptedWebhook = await sendWebhook(
    webhookAccount,
    `event-${runSuffix}`,
  );
  assert.equal(acceptedWebhook.statusCode, 202, acceptedWebhook.payload);
  const replayedWebhook = await sendWebhook(
    webhookAccount,
    `event-${runSuffix}`,
  );
  assert.equal(replayedWebhook.statusCode, 409);
  assert.equal(replayedWebhook.json().code, "REPLAYED");

  // The same event id carrying a different payload is an alert, not a replay.
  const conflictBody = JSON.stringify({ event: "lead.updated", id: "changed" });
  const conflictSignature = createHmac("sha256", webhookSecret)
    .update(`${webhookTimestamp}.${conflictBody}`)
    .digest("hex");
  const conflictingWebhook = await app.inject({
    method: "POST",
    url: "/api/v1/connectors/nritax-ai/webhooks",
    headers: {
      "content-type": "application/json",
      "x-demandda-account": webhookAccount,
      "x-demandda-event": `event-${runSuffix}`,
      "x-demandda-timestamp": webhookTimestamp,
      "x-demandda-signature": conflictSignature,
    },
    payload: conflictBody,
  });
  assert.equal(conflictingWebhook.statusCode, 409);
  assert.equal(conflictingWebhook.json().code, "EVENT_HASH_CONFLICT");

  // Invalid signatures and stale timestamps are refused before any SQL runs.
  const forgedWebhook = await app.inject({
    method: "POST",
    url: "/api/v1/connectors/nritax-ai/webhooks",
    headers: {
      "content-type": "application/json",
      "x-demandda-account": webhookAccount,
      "x-demandda-event": `event-forged-${runSuffix}`,
      "x-demandda-timestamp": webhookTimestamp,
      "x-demandda-signature": "0".repeat(64),
    },
    payload: webhookBody,
  });
  assert.equal(forgedWebhook.statusCode, 401);
  assert.equal(forgedWebhook.json().code, "BAD_SIGNATURE");
  const staleTimestamp = String(Math.floor(Date.now() / 1000) - 3600);
  const staleWebhook = await app.inject({
    method: "POST",
    url: "/api/v1/connectors/nritax-ai/webhooks",
    headers: {
      "content-type": "application/json",
      "x-demandda-account": webhookAccount,
      "x-demandda-event": `event-stale-${runSuffix}`,
      "x-demandda-timestamp": staleTimestamp,
      "x-demandda-signature": createHmac("sha256", webhookSecret)
        .update(`${staleTimestamp}.${webhookBody}`)
        .digest("hex"),
    },
    payload: webhookBody,
  });
  assert.equal(staleWebhook.statusCode, 401);
  assert.equal(staleWebhook.json().code, "STALE_TIMESTAMP");

  // A disabled connector no longer binds its account.
  await admin.query(
    "UPDATE connector_config SET enabled = false WHERE account_ref = $1",
    [webhookAccount],
  );
  const disabledWebhook = await sendWebhook(
    webhookAccount,
    `event-disabled-${runSuffix}`,
  );
  assert.equal(disabledWebhook.statusCode, 403);
  assert.equal(disabledWebhook.json().code, "ACCOUNT_MISMATCH");
  await admin.query(
    "UPDATE connector_config SET enabled = true WHERE account_ref = $1",
    [webhookAccount],
  );

  const conflictAudit = await admin.query(
    "SELECT count(*)::int AS count FROM audit_event WHERE tenant_id = $1 AND action = 'connector.webhook_hash_conflict'",
    [workspaceId],
  );
  assert.equal(conflictAudit.rows[0].count, 1);

  const logout = (requestOrigin, csrf) =>
    app.inject({
      method: "POST",
      url: path + "/logout",
      headers: {
        origin: requestOrigin,
        cookie: rotatedCookie,
        "x-csrf-token": csrf,
      },
    });
  assert.equal(
    (await logout("https://other.example.invalid", signedIn.csrfToken))
      .statusCode,
    403,
  );
  assert.equal((await logout(origin, "a".repeat(64))).statusCode, 403);
  assert.equal((await logout(origin, signedIn.csrfToken)).statusCode, 204);
  assert.equal((await session(rotatedCookie)).statusCode, 401);

  const expired = await callback(await begin());
  const expiredCookie = expired.headers["set-cookie"]
    .find((value) => value.startsWith("__Host-growth_session="))
    .split(";")[0];
  await admin.query(
    "UPDATE identity_session SET expires_at = now() - interval '1 second' WHERE user_id = $1",
    [signedIn.userId],
  );
  assert.equal((await session(expiredCookie)).statusCode, 401);

  let limited;
  for (let i = 0; i < 45 && limited?.statusCode !== 429; i++)
    limited = await app.inject({ url: path + "/login" });
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers["retry-after"], "60");
  // Release only the integration test's loopback counters before the browser suite.
  const testKeys = ["login:127.0.0.1", "callback:127.0.0.1"].map((value) =>
    createHash("sha256").update(value).digest("hex"),
  );
  await admin.query(
    "DELETE FROM identity_rate_window WHERE key = ANY($1::text[])",
    [testKeys],
  );
});
