import { copy } from "../en";

async function getSignInMessage() {
  const apiBaseUrl = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  try {
    const response = await fetch(new URL("/api/v1/auth/status", apiBaseUrl), {
      cache: "no-store",
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return copy.statusUnavailable;

    const status: unknown = await response.json();
    if (
      typeof status === "object" &&
      status !== null &&
      "signInAvailable" in status &&
      status.signInAvailable === false
    ) {
      return copy.unavailable;
    }
    return copy.statusUnavailable;
  } catch {
    return copy.statusUnavailable;
  }
}

export default async function Login() {
  const message = await getSignInMessage();
  return (
    <main id="main" className="frame">
      <section className="login">
        <h1>{copy.login}</h1>
        <p>{message}</p>
      </section>
    </main>
  );
}
