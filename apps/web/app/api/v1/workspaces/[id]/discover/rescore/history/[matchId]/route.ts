import type { NextRequest } from "next/server";
import { forwardRescoreRead } from "../../upstream-get";

export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; matchId: string }> },
) {
  const { id, matchId } = await params;
  return forwardRescoreRead(
    request,
    `/api/v1/workspaces/${encodeURIComponent(id)}/discover/rescore/history/${encodeURIComponent(matchId)}`,
  );
}
