import {
  BusinessProfileSection,
  type BusinessProfile,
} from "./business-profile";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../account-api";
import { WorkspaceSwitcher } from "../workspace-switcher";

export default async function WorkspaceHome({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const response = await accountApi(
    "/api/v1/workspaces/" + encodeURIComponent(id),
  );
  if (response?.status === 404) notFound();
  if (!response?.ok) {
    return (
      <main id="main" className="workspace-main">
        <h1>Workspace unavailable</h1>
        <p>
          {response?.status === 409
            ? "This workspace is suspended."
            : "Try refreshing this page."}
        </p>
        <Link href="/app">Back to workspaces</Link>
      </main>
    );
  }
  const { data: workspace } = (await response.json()) as { data: Workspace };
  const [profileResponse, sessionResponse, workspacesResponse] =
    await Promise.all([
      accountApi(
        "/api/v1/workspaces/" + encodeURIComponent(id) + "/twin/profile",
      ),
      accountApi("/api/v1/auth/session"),
      accountApi("/api/v1/workspaces"),
    ]);
  const profile = profileResponse?.ok
    ? ((await profileResponse.json()) as { data: BusinessProfile | null }).data
    : null;
  const csrf = sessionResponse?.ok
    ? ((await sessionResponse.json()) as { csrfToken: string }).csrfToken
    : "";
  const workspaces = workspacesResponse?.ok
    ? ((await workspacesResponse.json()) as { data: Workspace[] }).data
    : [];
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href="/app">Workspaces</Link>
      </nav>
      <h1>{workspace.name}</h1>
      <WorkspaceSwitcher current={id} workspaces={workspaces} />
      <p>Your role is {workspace.role.toLocaleLowerCase("en")}.</p>
      <p>
        <Link href={`/app/${id}/offerings`}>View offerings</Link>
      </p>
      <p>
        <Link href={`/app/${id}/facts`}>View business facts</Link>
      </p>
      <p>
        <Link href={`/app/${id}/economics`}>View business economics</Link>
      </p>
      <p>
        <Link href={`/app/${id}/twin`}>View business twin</Link>
      </p>
      <p>
        <Link href={`/app/${id}/knowledge`}>View knowledge base</Link>
      </p>
      <p>
        <Link href={`/app/${id}/discover`}>Discover demand</Link>
      </p>
      <p>
        <Link href={`/app/${id}/sources`}>
          Demand sources and discovered demand
        </Link>
      </p>
      <p>
        <Link href={`/app/${id}/assistant`}>AI employee</Link>
      </p>
      <p>
        <Link href={`/app/${id}/agent`}>
          AI employee tools, drafts and approvals
        </Link>
      </p>
      <p>
        <Link href={`/app/${id}/engagement`}>Engagement</Link>
      </p>
      <p>
        <Link href={`/app/${id}/outreach`}>
          Outreach channels and deliveries
        </Link>
      </p>
      <p>
        <Link href={`/app/${id}/privacy`}>Privacy</Link>
      </p>
      <p>
        <Link href={`/app/${id}/analytics`}>Commercial analytics</Link>
      </p>
      <p>
        <Link href={`/app/${id}/storage`}>View storage</Link>
      </p>
      <p>
        <Link href={`/app/${id}/onboarding`}>Continue setup</Link>
      </p>
      <p>
        <Link href={`/app/${id}/settings`}>Workspace settings</Link>
      </p>
      {["OWNER", "ADMIN"].includes(workspace.role) && (
        <Link href={`/app/${id}/team`}>Manage team</Link>
      )}
      {profileResponse?.ok && csrf ? (
        <BusinessProfileSection
          key={id}
          id={id}
          profile={profile}
          csrf={csrf}
          editable={["OWNER", "ADMIN"].includes(workspace.role)}
        />
      ) : (
        <p role="alert">Business profile unavailable. Refresh to try again.</p>
      )}
    </main>
  );
}
