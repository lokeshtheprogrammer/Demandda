import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { OutreachWorkspace, type OutreachOverview } from "./outreach-workspace";

export const metadata: Metadata = { title: "Outreach | Demandda" };

export default async function Outreach({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, o, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/outreach"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || o?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const overview = o?.ok
    ? ((await o.json()) as { data: OutreachOverview }).data
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Outreach</h1>
      <p>
        Messages are written and reviewed in{" "}
        <Link href={`/app/${id}/engagement`}>Engagement</Link>. Every message
        needs a different member&apos;s approval and the lead&apos;s consent
        before it can be dispatched here.
      </p>
      {workspace && overview ? (
        <OutreachWorkspace
          id={id}
          csrf={csrf}
          isOwner={workspace.role === "OWNER"}
          canConfigure={["OWNER", "ADMIN"].includes(workspace.role)}
          canReview={["OWNER", "ADMIN", "REVIEWER"].includes(workspace.role)}
          data={overview}
        />
      ) : (
        <p role="alert">Outreach could not be loaded.</p>
      )}
    </main>
  );
}
