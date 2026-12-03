import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import {
  TwinWorkspace,
  type Capability,
  type Persona,
  type Evidence,
} from "./twin-workspace";

export default async function Twin({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, c, p, e, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/twin/records/capability"),
    accountApi(base + "/twin/records/persona"),
    accountApi(base + "/twin/records/evidence"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || c?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const capabilities = c?.ok
    ? ((await c.json()) as { data: Capability[] }).data
    : [];
  const personas = p?.ok ? ((await p.json()) as { data: Persona[] }).data : [];
  const evidence = e?.ok ? ((await e.json()) as { data: Evidence[] }).data : [];
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Business twin</h1>
      {workspace ? (
        <TwinWorkspace
          id={id}
          csrf={csrf}
          canEdit={["OWNER", "ADMIN"].includes(workspace.role)}
          capabilities={capabilities}
          personas={personas}
          evidence={evidence}
          subjects={[
            ...capabilities.map((x) => ({
              id: x.id,
              label: `Capability: ${x.name}`,
            })),
            ...personas.map((x) => ({ id: x.id, label: `Persona: ${x.name}` })),
          ]}
        />
      ) : (
        <p role="alert">The business twin could not be loaded.</p>
      )}
    </main>
  );
}
