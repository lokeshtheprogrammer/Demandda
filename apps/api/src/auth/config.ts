export type AuthConfig = {
  issuer: URL;
  appOrigin: string;
  clientId: string;
  clientSecret: string;
  emailLookupHmacSecret: string;
  databaseUrl: string;
  allowInsecureLocalIssuer: boolean;
};

export function readAuthConfig(env: NodeJS.ProcessEnv): AuthConfig | null {
  const {
    OIDC_ISSUER,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET,
    EMAIL_LOOKUP_HMAC_SECRET,
    AUTH_DATABASE_URL,
    APP_ORIGIN,
  } = env;
  if (
    ![
      OIDC_ISSUER,
      OIDC_CLIENT_ID,
      OIDC_CLIENT_SECRET,
      EMAIL_LOOKUP_HMAC_SECRET,
      AUTH_DATABASE_URL,
      APP_ORIGIN,
    ].some(Boolean)
  )
    return null;
  if (
    !OIDC_ISSUER ||
    !OIDC_CLIENT_ID ||
    !OIDC_CLIENT_SECRET ||
    !EMAIL_LOOKUP_HMAC_SECRET ||
    !AUTH_DATABASE_URL ||
    !APP_ORIGIN
  ) {
    throw new Error(
      "OIDC requires OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, EMAIL_LOOKUP_HMAC_SECRET, AUTH_DATABASE_URL and APP_ORIGIN",
    );
  }

  const issuer = URL.parse(OIDC_ISSUER);
  if (!issuer) throw new Error("Invalid OIDC issuer");
  const app = URL.parse(APP_ORIGIN);
  if (!app) throw new Error("Invalid application origin");
  const loopback = (url: URL) =>
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const allowInsecureLocalIssuer =
    env.NODE_ENV !== "production" &&
    env.OIDC_ALLOW_LOCAL_HTTP === "true" &&
    loopback(issuer);
  if (
    issuer.protocol !== "https:" &&
    !(allowInsecureLocalIssuer && issuer.protocol === "http:")
  ) {
    throw new Error("OIDC_ISSUER must use HTTPS");
  }
  if (issuer.username || issuer.password || issuer.search || issuer.hash)
    throw new Error("Invalid OIDC issuer");
  if (
    app.protocol !== "https:" &&
    !(
      env.NODE_ENV !== "production" &&
      app.protocol === "http:" &&
      loopback(app)
    )
  ) {
    throw new Error("APP_ORIGIN must use HTTPS");
  }
  if (app.href !== app.origin + "/")
    throw new Error("APP_ORIGIN must be an origin");
  if (
    !["postgres:", "postgresql:"].includes(
      URL.parse(AUTH_DATABASE_URL)?.protocol ?? "",
    )
  ) {
    throw new Error("AUTH_DATABASE_URL must be a PostgreSQL URL");
  }
  return {
    issuer,
    appOrigin: app.origin,
    clientId: OIDC_CLIENT_ID,
    clientSecret: OIDC_CLIENT_SECRET,
    emailLookupHmacSecret: EMAIL_LOOKUP_HMAC_SECRET,
    databaseUrl: AUTH_DATABASE_URL,
    allowInsecureLocalIssuer,
  };
}
