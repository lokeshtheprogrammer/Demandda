import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { AiWorkspace, type AiData } from "./assistant-workspace";

export const metadata: Metadata = { title: "AI employee | Demandda" };

export default async function Assistant({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, a, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/ai"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || a?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const data = a?.ok ? ((await a.json()) as { data: AiData }).data : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>AI employee</h1>
      <p>
        Goals run as bounded jobs. Each run reserves its maximum cost from the
        monthly budget before it starts, and refused requests are recorded.
      </p>
      {workspace && data ? (
        <AiWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN", "REVIEWER", "OPERATOR"].includes(
            workspace.role,
          )}
          canGovern={["OWNER", "ADMIN"].includes(workspace.role)}
          data={data}
        />
      ) : (
        <p role="alert">The AI employee workspace could not be loaded.</p>
      )}
    </main>
  );
}
