import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { EconomicsForm } from "./economics-form";

type Economics = {
  id: string;
  currency: string;
  unitCostMicro: string | null;
  fixedCostMicro: string | null;
  targetMarginBps: number | null;
  validFrom: string;
  validUntil: string | null;
};

type Snapshot = {
  id: string;
  economicsId: string;
  reason: string;
  snapshotHash: string;
  createdAt: string;
};

// Renders an exact micro-unit integer string (1 unit = 1,000,000 micro) without floats.
function formatMicro(value: string | null) {
  if (value === null) return "Unknown";
  const padded = value.padStart(7, "0");
  return `${padded.slice(0, -6)}.${padded.slice(-6)}`;
}

export default async function Economics({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [w, e, n, s] = await Promise.all([
    accountApi(base),
    accountApi(base + "/economics"),
    accountApi(base + "/economics/snapshots"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || e?.status === 404) notFound();
  const workspace = w?.ok
    ? ((await w.json()) as { data: Workspace }).data
    : null;
  const economics = e?.ok
    ? ((await e.json()) as { data: Economics[] }).data
    : [];
  const snapshots = n?.ok
    ? ((await n.json()) as { data: Snapshot[] }).data
    : [];
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Business economics</h1>
      {workspace ? (
        <>
          <section aria-labelledby="active-economics">
            <h2 id="active-economics">Active economics</h2>
            {economics.length === 0 ? (
              <p>No economics recorded yet.</p>
            ) : (
              <ul className="workspace-list">
                {economics.map((x) => (
                  <li key={x.id}>
                    <h3>{x.currency}</h3>
                    <p>Unit cost: {formatMicro(x.unitCostMicro)}</p>
                    <p>Fixed cost: {formatMicro(x.fixedCostMicro)}</p>
                    <p>
                      Target margin:{" "}
                      {x.targetMarginBps === null
                        ? "Unknown"
                        : `${(x.targetMarginBps / 100).toFixed(2)}%`}
                    </p>
                    <p>
                      Valid from {new Date(x.validFrom).toLocaleString()}
                      {x.validUntil
                        ? ` until ${new Date(x.validUntil).toLocaleString()}`
                        : " (open-ended)"}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-labelledby="snapshot-history">
            <h2 id="snapshot-history">Snapshot history</h2>
            {snapshots.length === 0 ? (
              <p>No snapshots captured yet.</p>
            ) : (
              <ul className="workspace-list">
                {snapshots.map((x) => (
                  <li key={x.id}>
                    <p>
                      {new Date(x.createdAt).toLocaleString()} · {x.reason}
                    </p>
                    <p>
                      Hash <code>{x.snapshotHash}</code>
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {["OWNER", "ADMIN"].includes(workspace.role) ? (
            <EconomicsForm
              id={id}
              csrf={csrf}
              active={economics.map((x) => ({
                id: x.id,
                label: `${x.currency} from ${new Date(x.validFrom).toLocaleDateString()}`,
              }))}
            />
          ) : (
            <p>Economics are read-only for your role.</p>
          )}
        </>
      ) : (
        <p role="alert">Economics could not be loaded.</p>
      )}
    </main>
  );
}
