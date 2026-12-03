import type { ReactNode } from "react";
import { accountApi, type Workspace } from "../account-api";
import { DemoBanner } from "./demo-banner";

// Every workspace page passes through this layout (Next app router). It shows the
// synthetic-data banner when the workspace is a demo. A failed lookup renders the
// page without a banner; each page still handles its own not-found and error states.
export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const response = await accountApi(`/api/v1/workspaces/${id}`);
  const workspace = response?.ok
    ? ((await response.json()) as { data: Workspace }).data
    : null;
  return (
    <>
      {workspace?.demo_mode ? <DemoBanner /> : null}
      {children}
    </>
  );
}
