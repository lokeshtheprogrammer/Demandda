import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../workspace-proxy";

async function change(
  request: NextRequest,
  context: { params: Promise<{ id: string; offeringId: string }> },
) {
  const { id, offeringId } = await context.params;
  if (![id, offeringId].every((value) => /^[a-f0-9-]{36}$/i.test(value))) {
    return new Response(null, { status: 404 });
  }
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/twin/offerings/${offeringId}`,
  );
}
export const PATCH = change;
export const DELETE = change;
