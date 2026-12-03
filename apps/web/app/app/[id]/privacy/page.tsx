import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { PrivacyWorkspace, type PrivacyRequest } from "./privacy-workspace";

export const metadata: Metadata = { title: "Privacy | Demandda" };

export default async function Privacy({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, p, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/privacy"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || p?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const requests = p?.ok
    ? ((await p.json()) as { data: { requests: PrivacyRequest[] } }).data
        .requests
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Privacy</h1>
      <p>
        Export this workspace&apos;s lead and consent records, or delete them. A
        deletion waits seven days, stops automation and disables the connector
        immediately, and can be cancelled until it runs.
      </p>
      {workspace && requests ? (
        <PrivacyWorkspace
          id={id}
          csrf={csrf}
          canManage={["OWNER", "ADMIN"].includes(workspace.role)}
          initial={requests}
        />
      ) : (
        <p role="alert">The privacy workspace could not be loaded.</p>
      )}
    </main>
  );
}
