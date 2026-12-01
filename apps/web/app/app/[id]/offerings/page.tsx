import { majorUnits, type Offering } from "./catalog";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { OfferingForm } from "./offering-form";

function pricing(offering: Offering) {
  const {
    priceMinMicro: min,
    priceMaxMicro: max,
    currency,
    unitCode,
  } = offering;
  if (min === null || max === null) return "Price not yet recorded.";
  return (
    currency +
    " " +
    majorUnits(min) +
    (min === max ? "" : " to " + majorUnits(max)) +
    " per " +
    unitCode
  );
}

export default async function OfferingsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = "/api/v1/workspaces/" + encodeURIComponent(id);
  const [workspaceResponse, catalog, session] = await Promise.all([
    accountApi(base),
    accountApi(base + "/twin/offerings"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (workspaceResponse?.status === 404 || catalog?.status === 404) notFound();
  const ready = workspaceResponse?.ok && catalog?.ok && session?.ok;
  const workspace = ready
    ? ((await workspaceResponse.json()) as { data: Workspace }).data
    : null;
  const items = ready
    ? ((await catalog.json()) as { data: Offering[] }).data
    : [];
  const editable = workspace && ["OWNER", "ADMIN"].includes(workspace.role);
  const csrf =
    ready && editable
      ? ((await session.json()) as { csrfToken: string }).csrfToken
      : undefined;
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${encodeURIComponent(id)}`}>Workspace</Link>
      </nav>
      <h1>Offerings</h1>
      {ready && workspace ? (
        <>
          {items.length === 0 && <p>No offerings recorded.</p>}
          <ul className="workspace-list profile-form">
            {items.map((offering) => (
              <li key={offering.id}>
                <h2>{offering.name}</h2>
                <p>
                  {offering.sku} · {offering.category}
                </p>
                {offering.description && <p>{offering.description}</p>}
                <p>{pricing(offering)}</p>
                <Link href={`/app/${id}/offerings/${offering.id}/capacity`}>
                  Capacity for {offering.name}
                </Link>
                {offering.minOrder && (
                  <p>
                    Minimum order{" "}
                    {offering.minOrder
                      .replace(/(\.\d*?)0+$/, "$1")
                      .replace(/\.$/, "")}{" "}
                    {offering.unitCode}
                  </p>
                )}
                {csrf && (
                  <details>
                    <summary>Edit or archive {offering.name}</summary>
                    <OfferingForm
                      key={offering.version}
                      workspaceId={id}
                      csrf={csrf}
                      item={offering}
                    />
                  </details>
                )}
              </li>
            ))}
          </ul>
          {csrf && <OfferingForm workspaceId={id} csrf={csrf} />}
        </>
      ) : (
        <p role="alert">
          {workspaceResponse?.status === 409
            ? "This workspace is suspended."
            : "Offerings could not be loaded. Refresh to try again."}
        </p>
      )}
    </main>
  );
}
