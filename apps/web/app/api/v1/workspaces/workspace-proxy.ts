import type { NextRequest } from "next/server";

export async function forwardWorkspaceMutation(
  request: NextRequest,
  path: string,
) {
  const type = request.headers.get("content-type");
  if (type !== "application/json" || !request.body)
    return new Response(null, { status: 415 });
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const headers = new Headers({ "Content-Type": type });
  for (const name of ["cookie", "origin", "x-csrf-token"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  try {
    const upstream = await fetch(new URL(path, base), {
      method: request.method,
      headers,
      body: request.body,
      duplex: "half",
      signal: AbortSignal.timeout(8000),
    } as RequestInit & { duplex: "half" });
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
