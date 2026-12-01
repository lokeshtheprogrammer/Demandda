import { WithdrawCapacity } from "./withdraw-capacity";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../../../account-api";
import { CapacityForm } from "./capacity-form";

type Window = {
  id: string;
  from: string;
  until: string;
  available: string | null;
  reserved: string;
  unitCode: string;
  verification: "DECLARED" | "VERIFIED";
};

function quantity(value: string) {
  return value.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

export default async function CapacityPage({
  params,
}: {
  params: Promise<{ id: string; offeringId: string }>;
}) {
  const { id, offeringId } = await params;
  const base = "/api/v1/workspaces/" + encodeURIComponent(id);
  const [workspace, capacity, session] = await Promise.all([
    accountApi(base),
    accountApi(
      base + "/twin/offerings/" + encodeURIComponent(offeringId) + "/capacity",
    ),
    accountApi("/api/v1/auth/session"),
  ]);
  if (workspace?.status === 404 || capacity?.status === 404) notFound();
  const ready = workspace?.ok && capacity?.ok && session?.ok;
  const selected = ready
    ? ((await capacity.json()) as {
        offering: { name: string; unitCode: string };
        data: Window[];
      })
    : null;
  const role = ready
    ? ((await workspace.json()) as { data: Workspace }).data.role
    : "";
  const csrf =
    ready && ["OWNER", "ADMIN"].includes(role)
      ? ((await session.json()) as { csrfToken: string }).csrfToken
      : undefined;
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}/offerings`}>Offerings</Link>
      </nav>
      <h1>
        {selected
          ? `Capacity for ${selected.offering.name}`
          : "Offering capacity"}
      </h1>
      {selected && session?.ok ? (
        <>
          <p>Windows begin at midnight UTC. The end date is excluded.</p>
          {selected.data.length === 0 && <p>No capacity windows declared.</p>}
          <ul className="workspace-list">
            {selected.data.map((item) => (
              <li key={item.id}>
                <h2>
                  {item.from.slice(0, 10)} to {item.until.slice(0, 10)}
                </h2>
                <p>
                  {item.available === null
                    ? "Available quantity unknown"
                    : `Available ${quantity(item.available)} ${item.unitCode}`}
                </p>
                <p>
                  Reserved {quantity(item.reserved)} {item.unitCode} ·{" "}
                  {item.verification === "VERIFIED" ? "Verified" : "Declared"}
                </p>
                {csrf &&
                  item.verification === "DECLARED" &&
                  /^0(?:\.0+)?$/.test(item.reserved) && (
                    <WithdrawCapacity
                      path={`/api/v1/workspaces/${id}/twin/offerings/${offeringId}/capacity/${item.id}`}
                      csrf={csrf}
                    />
                  )}
              </li>
            ))}
          </ul>
          {csrf && (
            <CapacityForm
              workspaceId={id}
              offeringId={offeringId}
              unit={selected.offering.unitCode}
              csrf={csrf}
            />
          )}
        </>
      ) : (
        <p role="alert">
          {workspace?.status === 409
            ? "This workspace is suspended."
            : "Capacity could not be loaded. Refresh to try again."}
        </p>
      )}
    </main>
  );
}
