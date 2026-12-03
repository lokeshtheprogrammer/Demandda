import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

// Same-origin CSV export for commercial analytics. Linked from the analytics page
// as a plain download, so it is not called from client code. The attachment
// headers and the currency filter are passed through; the API produces
// formula-safe cells.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const cookie = request.headers.get("cookie");
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const target = new URL(`/api/v1/workspaces/${id}/analytics/export.csv`, base);
  const currency = request.nextUrl.searchParams.get("currency");
  if (currency) target.searchParams.set("currency", currency);
  try {
    const upstream = await fetch(target, {
      headers: cookie ? { cookie } : {},
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!upstream.ok) {
      return Response.json(await upstream.json().catch(() => ({})), {
        status: upstream.status,
        headers: { "Cache-Control": "no-store" },
      });
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition":
          'attachment; filename="commercial-analytics.csv"',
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
