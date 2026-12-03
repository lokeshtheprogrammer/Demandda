import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../workspace-proxy";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; entity: string }> },
) {
  const { id, entity } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/twin/records/${entity}`,
  );
}
