import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../workspace-proxy";

export const dynamic = "force-dynamic";

// Same-origin POST of one chat message. The shared proxy enforces JSON content
// type and forwards the cookie, Origin and CSRF token to the API.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/ai/chat/messages`,
  );
}
