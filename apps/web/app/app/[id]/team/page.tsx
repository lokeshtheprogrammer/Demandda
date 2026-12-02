import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { TeamPanel, type TeamMember } from "./team-panel";

export default async function TeamPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = "/api/v1/workspaces/" + encodeURIComponent(id);
  const [workspaceResponse, team, session, inviteResponse] = await Promise.all([
    accountApi(base),
    accountApi(base + "/members"),
    accountApi("/api/v1/auth/session"),
    accountApi(base + "/invitations"),
  ]);
  if (workspaceResponse?.status === 404 || team?.status === 404) notFound();
  const available = workspaceResponse?.ok && team?.ok && session?.ok;
  const workspace = available
    ? ((await workspaceResponse.json()) as { data: Workspace }).data
    : null;
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${encodeURIComponent(id)}`}>Workspace</Link>
      </nav>
      <h1>Team</h1>
      {available && workspace ? (
        <TeamPanel
          key={id}
          workspaceId={id}
          owner={workspace.role === "OWNER"}
          canManage={["OWNER", "ADMIN"].includes(workspace.role)}
          invitations={
            inviteResponse?.ok
              ? (
                  (await inviteResponse.json()) as {
                    data: {
                      id: string;
                      role: string;
                      status: string;
                      expiresAt: string;
                    }[];
                  }
                ).data
              : []
          }
          members={((await team.json()) as { data: TeamMember[] }).data}
          csrf={((await session.json()) as { csrfToken: string }).csrfToken}
        />
      ) : (
        <p role="alert">
          {team?.status === 403
            ? "Only workspace owners and administrators can manage membership."
            : workspaceResponse?.status === 409
              ? "This workspace is suspended."
              : "The team could not be loaded. Refresh to try again."}
        </p>
      )}
    </main>
  );
}
