import { forwardWorkspaceMutation } from "../../../../workspace-proxy";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string; invitationId: string }> },
) {
  const p = await params;
  return forwardWorkspaceMutation(
    request as never,
    "/api/v1/workspaces/" + p.id + "/invitations/" + p.invitationId + "/revoke",
  );
}
