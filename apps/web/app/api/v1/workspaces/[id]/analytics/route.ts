import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

// Same-origin proxy for commercial analytics. Called by the analytics page for the
// currency filter. Imported only by that page's client component. The currency
// query is forwarded to the API, which validates it.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const cookie = request.headers.get("cookie");
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const target = new URL(`/api/v1/workspaces/${id}/analytics`, base);
  const currency = request.nextUrl.searchParams.get("currency");
  if (currency) target.searchParams.set("currency", currency);
  try {
    const upstream = await fetch(target, {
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
