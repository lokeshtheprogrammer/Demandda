import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { KnowledgeWorkspace, type KnowledgeBase } from "./knowledge-workspace";

export default async function Knowledge({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, k, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/knowledge"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || k?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const bases = k?.ok
    ? ((await k.json()) as { data: KnowledgeBase[] }).data
    : [];
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Knowledge base</h1>
      {workspace ? (
        <KnowledgeWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN"].includes(workspace.role)}
          bases={bases}
        />
      ) : (
        <p role="alert">The knowledge base could not be loaded.</p>
      )}
    </main>
  );
}
