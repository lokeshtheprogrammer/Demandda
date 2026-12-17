import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { AgentWorkspace, type AgentOverview } from "./agent-workspace";

export const metadata: Metadata = { title: "AI employee approvals | Demandda" };

export default async function Agent({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, a, s, e] = await Promise.all([
    accountApi(base),
    accountApi(base + "/agent"),
    accountApi("/api/v1/auth/session"),
    accountApi(base + "/engagement"),
  ]);
  if (w?.status === 404 || a?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const overview = a?.ok
    ? ((await a.json()) as { data: AgentOverview }).data
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  const leads = e?.ok
    ? (
        (await e.json()) as {
          data: { leads: { id: string; displayName: string }[] };
        }
      ).data.leads.map(({ id: leadId, displayName }) => ({
        id: leadId,
        displayName,
      }))
    : [];
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>AI employee: tools, drafts and approvals</h1>
      <p>
        Start runs from the{" "}
        <Link href={`/app/${id}/assistant`}>AI employee</Link> page. Tools that
        would affect anything outside this workspace never act on their own:
        they wait here for a decision.
      </p>
      {workspace && overview ? (
        <AgentWorkspace
          id={id}
          csrf={csrf}
          canConfigure={["OWNER", "ADMIN"].includes(workspace.role)}
          isOwner={workspace.role === "OWNER"}
          data={overview}
          leads={leads}
        />
      ) : (
        <p role="alert">The AI employee overview could not be loaded.</p>
      )}
    </main>
  );
}
