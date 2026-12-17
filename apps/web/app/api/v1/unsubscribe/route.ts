import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

// Public unsubscribe proxy. GET checks a token; POST records the unsubscribe.
// RFC 8058 one-click clients POST to the link with the token in the query.
async function forward(request: NextRequest, method: "GET" | "POST") {
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const token = request.nextUrl.searchParams.get("t") ?? "";
  const target = new URL("/api/v1/unsubscribe", base);
  if (method === "GET") target.searchParams.set("t", token);
  try {
    const upstream = await fetch(target, {
      method,
      headers: method === "POST" ? { "content-type": "application/json" } : {},
      body: method === "POST" ? JSON.stringify({ t: token }) : undefined,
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
      { code: "UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function GET(request: NextRequest) {
  return forward(request, "GET");
}

export async function POST(request: NextRequest) {
  return forward(request, "POST");
}
