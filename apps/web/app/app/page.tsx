import Link from "next/link";
import { accountApi, type Workspace } from "./account-api";
import { WorkspaceForm } from "./workspace-form";

export default async function WorkspaceList() {
  const response = await accountApi("/api/v1/workspaces");
  const session = await accountApi("/api/v1/auth/session");
  if (!response?.ok || !session?.ok)
    return (
      <main id="main" className="workspace-main">
        <h1>Workspaces unavailable</h1>
        <p>Refresh to try again.</p>
      </main>
    );
  const { data: workspaces } = (await response.json()) as { data: Workspace[] };
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  return (
    <main id="main" className="workspace-main">
      <h1>Your workspaces</h1>
      {workspaces.length ? (
        <ul className="workspace-list">
          {workspaces.map((workspace) => (
            <li key={workspace.id}>
              {workspace.status === "ACTIVE" ? (
                <Link href={`/app/${workspace.id}`}>{workspace.name}</Link>
              ) : (
                <span>{workspace.name}</span>
              )}
              <p>
                {workspace.status === "SUSPENDED"
                  ? "Suspended"
                  : workspace.role.toLocaleLowerCase("en")}
              </p>
            </li>
          ))}
        </ul>
      ) : (
        <p>Create a workspace to get started.</p>
      )}
      <WorkspaceForm csrfToken={csrfToken} />
    </main>
  );
}
