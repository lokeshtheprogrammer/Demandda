import { forwardWorkspaceMutation } from "../../workspace-proxy";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  return forwardWorkspaceMutation(
    request as never,
    "/api/v1/workspaces/" + (await params).id + "/ownership-transfer",
  );
}
