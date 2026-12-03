import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { DiscoverWorkspace, type DiscoverData } from "./discover-workspace";

export const metadata: Metadata = { title: "Demand discovery | Demandda" };

export default async function Discover({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, d, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/discover"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || d?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const data = d?.ok ? ((await d.json()) as { data: DiscoverData }).data : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Demand discovery</h1>
      {workspace && data ? (
        <DiscoverWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN", "REVIEWER", "OPERATOR"].includes(
            workspace.role,
          )}
          canDecide={["OWNER", "ADMIN", "REVIEWER"].includes(workspace.role)}
          canConfigure={["OWNER", "ADMIN"].includes(workspace.role)}
          data={data}
        />
      ) : (
        <p role="alert">Demand discovery could not be loaded.</p>
      )}
    </main>
  );
}
