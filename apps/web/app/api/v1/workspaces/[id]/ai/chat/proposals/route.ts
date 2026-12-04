import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../workspace-proxy";

export const dynamic = "force-dynamic";

// Same-origin POST of one typed proposal. It stays pending until a second member
// decides it; the API and the guarded function enforce that.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/ai/chat/proposals`,
  );
}
