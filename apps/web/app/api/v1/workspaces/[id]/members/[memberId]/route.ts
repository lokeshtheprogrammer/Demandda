import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../workspace-proxy";

async function changeMember(
  request: NextRequest,
  context: { params: Promise<{ id: string; memberId: string }> },
) {
  const { id, memberId } = await context.params;
  if (![id, memberId].every((value) => /^[a-f0-9-]{36}$/i.test(value))) {
    return new Response(null, { status: 404 });
  }
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/members/${memberId}`,
  );
}

export const PATCH = changeMember;
export const DELETE = changeMember;
