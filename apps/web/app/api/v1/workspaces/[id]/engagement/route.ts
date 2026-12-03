import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../workspace-proxy";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const cookie = request.headers.get("cookie");
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  try {
    const upstream = await fetch(
      new URL(`/api/v1/workspaces/${id}/engagement`, base),
      {
        headers: cookie ? { cookie } : {},
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      },
    );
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

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/engagement`,
  );
}
