import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../../../workspace-proxy";

export async function DELETE(
  request: NextRequest,
  {
    params,
  }: { params: Promise<{ id: string; offeringId: string; windowId: string }> },
) {
  const { id, offeringId, windowId } = await params;
  if (
    ![id, offeringId, windowId].every((value) => /^[a-f0-9-]{36}$/i.test(value))
  )
    return new Response(null, { status: 404 });
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/twin/offerings/${offeringId}/capacity/${windowId}`,
  );
}
