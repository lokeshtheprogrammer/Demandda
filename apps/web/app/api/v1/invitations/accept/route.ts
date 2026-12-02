import { forwardWorkspaceMutation } from "../../workspaces/workspace-proxy";
export async function POST(request: Request) {
  return forwardWorkspaceMutation(
    request as never,
    "/api/v1/invitations/accept",
  );
}
