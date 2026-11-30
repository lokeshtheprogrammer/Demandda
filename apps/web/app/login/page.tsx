import { SiteHeader } from "../site-header";
import { copy } from "../en";

async function getSignInStatus() {
  const apiBaseUrl = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  try {
    const response = await fetch(new URL("/api/v1/auth/status", apiBaseUrl), {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const status: unknown = await response.json();
    if (
      typeof status === "object" &&
      status !== null &&
      "signInAvailable" in status &&
      typeof status.signInAvailable === "boolean"
    ) {
      return status.signInAvailable;
    }
  } catch {
    return undefined;
  }
}

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const [enabled, query] = await Promise.all([getSignInStatus(), searchParams]);
  return (
    <>
      <SiteHeader />
      <main id="main" className="frame">
        <section className="login">
          <h1>{copy.login}</h1>
          {query.error === "sign-in" && (
            <p role="alert">Sign-in could not be completed. Try again.</p>
          )}
          {enabled ? (
            <form method="get" action="/api/v1/auth/login">
              <button className="button" type="submit">
                Continue with your identity provider
              </button>
            </form>
          ) : (
            <p>
              {enabled === false ? copy.unavailable : copy.statusUnavailable}
            </p>
          )}
        </section>
      </main>
    </>
  );
}
