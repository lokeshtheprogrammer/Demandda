import type { NextRequest } from "next/server";

// Same-origin GET proxy for background re-scoring reads. Only the session
// cookie is forwarded; the API validates identifiers and membership.
export async function forwardRescoreRead(request: NextRequest, path: string) {
  const cookie = request.headers.get("cookie");
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  try {
    const upstream = await fetch(new URL(path, base), {
      headers: cookie ? { cookie } : {},
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      },
    });
  } catch {
    return Response.json(
      { code: "WORKSPACE_SERVICE_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
