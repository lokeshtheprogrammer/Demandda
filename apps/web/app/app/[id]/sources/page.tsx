import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import {
  SourcesWorkspace,
  type DiscoveredSignal,
  type SourcesData,
} from "./sources-workspace";

export const metadata: Metadata = { title: "Demand sources | Demandda" };

export default async function Sources({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, l, f, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/sources"),
    accountApi(base + "/sources/feed"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || l?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const list = l?.ok ? ((await l.json()) as { data: SourcesData }).data : null;
  const feed = f?.ok
    ? ((await f.json()) as { data: { signals: DiscoveredSignal[] } }).data
        .signals
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Demand sources</h1>
      {workspace && list && feed ? (
        <SourcesWorkspace
          id={id}
          csrf={csrf}
          canConfigure={["OWNER", "ADMIN"].includes(workspace.role)}
          canDismiss={["OWNER", "ADMIN", "REVIEWER"].includes(workspace.role)}
          canPromote={["OWNER", "ADMIN", "REVIEWER", "OPERATOR"].includes(
            workspace.role,
          )}
          data={list}
          feed={feed}
        />
      ) : (
        <p role="alert">Demand sources could not be loaded.</p>
      )}
    </main>
  );
}
