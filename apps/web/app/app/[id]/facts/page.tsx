import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { FactForm } from "./fact-form";
type Fact = {
  id: string;
  key: string;
  value: unknown;
  unitCode: string | null;
  sourceKind: string;
  sourceReference: string | null;
  verification: string;
  validFrom: string;
  validUntil: string | null;
};
export default async function Facts({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, f, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/twin/facts"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || f?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const facts = f?.ok ? ((await f.json()) as { data: Fact[] }).data : [];
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Business facts</h1>
      {workspace ? (
        <>
          <ul className="workspace-list">
            {facts.map((x) => (
              <li key={x.id}>
                <h2>{x.key}</h2>
                <p>
                  {JSON.stringify(x.value)} {x.unitCode}
                </p>
                <p>
                  {x.sourceKind} · {x.sourceReference || "No reference"}
                </p>
                <p>
                  {x.verification} · valid from{" "}
                  {new Date(x.validFrom).toLocaleString()}
                  {x.validUntil
                    ? ` until ${new Date(x.validUntil).toLocaleString()}`
                    : ""}
                </p>
              </li>
            ))}
          </ul>
          {["OWNER", "ADMIN"].includes(workspace.role) ? (
            <FactForm id={id} csrf={csrf} />
          ) : (
            <p>Facts are read-only for your role.</p>
          )}
        </>
      ) : (
        <p role="alert">Facts could not be loaded.</p>
      )}
    </main>
  );
}
