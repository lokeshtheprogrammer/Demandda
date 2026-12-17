import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "../../../workspace-proxy";
import { forwardRescoreRead } from "./upstream-get";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  const { id } = await params;
  return forwardRescoreRead(
    request,
    `/api/v1/workspaces/${encodeURIComponent(id)}/discover/rescore`,
  );
}

export async function POST(request: NextRequest, { params }: Context) {
  const { id } = await params;
  return forwardWorkspaceMutation(
    request,
    `/api/v1/workspaces/${encodeURIComponent(id)}/discover/rescore`,
  );
}
