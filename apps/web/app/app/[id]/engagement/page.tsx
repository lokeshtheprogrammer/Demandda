import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import {
  EngagementWorkspace,
  type EngagementData,
} from "./engagement-workspace";

export const metadata: Metadata = { title: "Engagement | Demandda" };

export default async function Engagement({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, e, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/engagement"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || e?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const data = e?.ok
    ? ((await e.json()) as { data: EngagementData }).data
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Engagement</h1>
      <p>
        Outreach is prepared as a draft, approved against its exact content, and
        dispatched only with consent, a verified connector and no active kill
        switch.
      </p>
      {workspace && data ? (
        <EngagementWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN", "REVIEWER", "OPERATOR"].includes(
            workspace.role,
          )}
          canReview={["OWNER", "ADMIN", "REVIEWER"].includes(workspace.role)}
          canGovern={["OWNER", "ADMIN"].includes(workspace.role)}
          data={data}
        />
      ) : (
        <p role="alert">The engagement workspace could not be loaded.</p>
      )}
    </main>
  );
}
