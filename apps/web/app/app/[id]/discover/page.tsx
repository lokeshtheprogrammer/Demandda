import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { DiscoverWorkspace, type DiscoverData } from "./discover-workspace";
import { RescorePanel, type RescoreStatus } from "./rescore-panel";

export const metadata: Metadata = { title: "Demand discovery | Demandda" };

export default async function Discover({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, d, s, r] = await Promise.all([
    accountApi(base),
    accountApi(base + "/discover"),
    accountApi("/api/v1/auth/session"),
    accountApi(base + "/discover/rescore"),
  ]);
  if (w?.status === 404 || d?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const data = d?.ok ? ((await d.json()) as { data: DiscoverData }).data : null;
  const rescore = r?.ok
    ? ((await r.json()) as { data: RescoreStatus }).data
    : null;
  // Human labels for matches, so the re-scoring panel names what it checked.
  const matchLabels: Record<string, string> = {};
  for (const signal of data?.signals ?? []) {
    for (const match of signal.matches) {
      matchLabels[match.id] = `${signal.title} → ${match.target.name}`;
    }
  }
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
      {workspace && rescore && (
        <RescorePanel
          id={id}
          csrf={csrf}
          canRequest={["OWNER", "ADMIN", "REVIEWER", "OPERATOR"].includes(
            workspace.role,
          )}
          canConfigure={["OWNER", "ADMIN"].includes(workspace.role)}
          status={rescore}
          matchLabels={matchLabels}
        />
      )}
    </main>
  );
}
