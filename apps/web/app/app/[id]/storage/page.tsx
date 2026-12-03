import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { StorageWorkspace, type StorageObject } from "./storage-workspace";

export default async function Storage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, o, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/storage"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || o?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const objects = o?.ok
    ? ((await o.json()) as { data: StorageObject[] }).data
    : [];
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Storage</h1>
      {workspace ? (
        <StorageWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN"].includes(workspace.role)}
          objects={objects}
        />
      ) : (
        <p role="alert">The storage list could not be loaded.</p>
      )}
    </main>
  );
}
