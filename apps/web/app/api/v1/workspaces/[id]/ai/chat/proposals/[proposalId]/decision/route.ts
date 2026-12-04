import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../../../../workspace-proxy";

export const dynamic = "force-dynamic";

// Same-origin POST of one approve or reject decision. The API refuses a decision
// by the proposer and any second decision on the same proposal.
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; proposalId: string }> },
) {
  const { id, proposalId } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${id}/ai/chat/proposals/${proposalId}/decision`,
  );
}
