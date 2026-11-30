import type { NextRequest } from "next/server";
import { forwardWorkspaceMutation } from "./workspace-proxy";

export function POST(request: NextRequest) {
  return forwardWorkspaceMutation(request, "/api/v1/workspaces");
}
