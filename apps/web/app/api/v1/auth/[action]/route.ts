import type { NextRequest } from "next/server";

async function forward(request: NextRequest, action: string) {
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const url = new URL("/api/v1/auth/" + action, base);
  if (action === "callback") url.search = request.nextUrl.search;
  const headers = new Headers();
  for (const name of ["cookie", "origin", "x-csrf-token"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    const response = await fetch(url, {
      method: request.method,
      headers,
      redirect: "manual",
      cache: "no-store",
      signal: AbortSignal.timeout(20_000),
    });
    const responseHeaders = new Headers({ "Cache-Control": "no-store" });
    for (const name of [
      "location",
      "content-type",
      "referrer-policy",
      "retry-after",
    ]) {
      const value = response.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    for (const value of response.headers.getSetCookie())
      responseHeaders.append("Set-Cookie", value);
    return new Response(response.body, {
      status: response.status,
      headers: responseHeaders,
    });
  } catch {
    return Response.json(
      { code: "AUTH_SERVICE_UNAVAILABLE" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

type Context = { params: Promise<{ action: string }> };

export async function GET(request: NextRequest, context: Context) {
  const { action } = await context.params;
  if (action !== "login" && action !== "callback")
    return new Response(null, { status: 404 });
  return forward(request, action);
}

export async function POST(request: NextRequest, context: Context) {
  const { action } = await context.params;
  if (action !== "logout") return new Response(null, { status: 404 });
  return forward(request, action);
}
