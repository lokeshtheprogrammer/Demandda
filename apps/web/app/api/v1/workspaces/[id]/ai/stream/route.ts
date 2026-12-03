import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

// Streams the API's server-sent events through the same origin. The proxy
// forwards the session cookie and presents the app's own origin, so the API's
// cross-site Origin check accepts it and no client-side CORS is needed.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const headers = new Headers({ origin: request.nextUrl.origin });
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  try {
    const upstream = await fetch(
      new URL(
        `/api/v1/workspaces/${id}/ai/stream${request.nextUrl.search}`,
        base,
      ),
      { headers, cache: "no-store", signal: request.signal },
    );
    if (!upstream.ok || !upstream.body) {
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      },
    });
  } catch {
    return Response.json(
      { code: "WORKSPACE_SERVICE_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}
