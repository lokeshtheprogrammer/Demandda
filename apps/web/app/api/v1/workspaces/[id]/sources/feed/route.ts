import type { NextRequest } from "next/server";
import { forwardRescoreRead } from "../../discover/rescore/upstream-get";

export const dynamic = "force-dynamic";

// Forwards only the two filters the API understands; the API validates them.
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const query = new URLSearchParams();
  for (const key of ["status", "minConfidenceBps"]) {
    const value = request.nextUrl.searchParams.get(key);
    if (value) query.set(key, value);
  }
  const suffix = query.size > 0 ? `?${query.toString()}` : "";
  return forwardRescoreRead(
    request,
    `/api/v1/workspaces/${encodeURIComponent(id)}/sources/feed${suffix}`,
  );
}
