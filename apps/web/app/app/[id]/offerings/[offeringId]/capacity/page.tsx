import { WithdrawCapacity } from "./withdraw-capacity";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../../../account-api";
import { CapacityForm } from "./capacity-form";
import {
  LinkResourceForm,
  ReserveButton,
  type Candidate,
} from "./resource-links";

type Window = {
  id: string;
  from: string;
  until: string;
  available: string | null;
  reserved: string;
  unitCode: string;
  verification: "DECLARED" | "VERIFIED";
};

type LinkedResource = {
  linkId: string;
  capacityId: string;
  name: string;
  unitCode: string;
  factor: string;
  from: string;
  until: string;
  available: string | null;
  reserved: string;
  verification: "DECLARED" | "VERIFIED";
};

type QuoteResource = {
  capacityId: string;
  name: string;
  unitCode: string;
  factor: string;
  need: string;
  available: string | null;
  reserved: string;
  remaining: string | null;
  verification: string;
  state: string;
};

type Plan = {
  offering: { id: string; name: string; unitCode: string };
  links: LinkedResource[];
  candidates: Candidate[];
  quote: null | {
    state: string;
    units: string;
    from: string;
    until: string;
    resources: QuoteResource[];
  };
};

const stateText: Record<string, string> = {
  FEASIBLE: "Every linked resource can cover this request.",
  INSUFFICIENT: "At least one linked resource lacks enough capacity.",
  UNKNOWN_QUANTITY: "At least one linked resource has an unknown quantity.",
  UNVERIFIED: "At least one linked resource is not verified yet.",
  NO_CAPACITY: "No linked resource covers this window.",
};

function quantity(value: string) {
  return value.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
}

function one(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function CapacityPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; offeringId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id, offeringId } = await params;
  const query = await searchParams;
  const units = one(query.units)?.trim() ?? "";
  const from = one(query.from) ?? "";
  const until = one(query.until) ?? "";
  const planQuery = new URLSearchParams({ offeringId });
  if (units && from && until) {
    planQuery.set("units", units);
    planQuery.set("from", from);
    planQuery.set("until", until);
  }
  const base = "/api/v1/workspaces/" + encodeURIComponent(id);
  const [workspace, capacity, planWithQuote, session] = await Promise.all([
    accountApi(base),
    accountApi(
      base + "/twin/offerings/" + encodeURIComponent(offeringId) + "/capacity",
    ),
    accountApi(base + "/capacity/plan?" + planQuery.toString()),
    accountApi("/api/v1/auth/session"),
  ]);
  // A malformed quote is refused with 422. Keep the page usable by showing the
  // linked resources without a quote and explaining what to correct.
  const quoteRejected = planWithQuote?.status === 422;
  const plan = quoteRejected
    ? await accountApi(
        base + "/capacity/plan?offeringId=" + encodeURIComponent(offeringId),
      )
    : planWithQuote;
  if (
    workspace?.status === 404 ||
    capacity?.status === 404 ||
    plan?.status === 404
  )
    notFound();
  const ready = workspace?.ok && capacity?.ok && plan?.ok && session?.ok;
  const selected = ready
    ? ((await capacity.json()) as {
        offering: { name: string; unitCode: string };
        data: Window[];
      })
    : null;
  const planned = ready ? ((await plan.json()) as { data: Plan }).data : null;
  const role = ready
    ? ((await workspace.json()) as { data: Workspace }).data.role
    : "";
  const csrf =
    ready && ["OWNER", "ADMIN"].includes(role)
      ? ((await session.json()) as { csrfToken: string }).csrfToken
      : undefined;
  const quote = planned?.quote ?? null;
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

          <section aria-labelledby="linked-resources-heading">
            <h2 id="linked-resources-heading">Linked resources</h2>
            {planned && planned.links.length === 0 && (
              <p>No resources are linked to this offering.</p>
            )}
            <ul className="workspace-list">
              {planned?.links.map((link) => (
                <li key={link.linkId}>
                  <h3>{link.name}</h3>
                  <p>
                    Uses {quantity(link.factor)} {link.unitCode} for each{" "}
                    {selected.offering.unitCode}
                  </p>
                  <p>
                    {link.from.slice(0, 10)} to {link.until.slice(0, 10)} ·{" "}
                    {link.available === null
                      ? "Available quantity unknown"
                      : `Available ${quantity(link.available)} ${link.unitCode}`}{" "}
                    · Reserved {quantity(link.reserved)} ·{" "}
                    {link.verification === "VERIFIED" ? "Verified" : "Declared"}
                  </p>
                </li>
              ))}
            </ul>

            <form
              method="get"
              className="workspace-form profile-form"
              aria-label="Quote linked resources"
            >
              <h3>Quote a request</h3>
              <label>
                Units of {selected.offering.unitCode}
                <input
                  name="units"
                  inputMode="decimal"
                  required
                  defaultValue={units}
                  maxLength={21}
                />
              </label>
              <label>
                Quote from
                <input type="date" name="from" required defaultValue={from} />
              </label>
              <label>
                Quote until (excluded)
                <input type="date" name="until" required defaultValue={until} />
              </label>
              <input type="hidden" name="offeringId" value={offeringId} />
              <button className="button" type="submit">
                Quote
              </button>
            </form>

            {quoteRejected && (
              <p role="alert">
                Check the units and dates to get a quote. The end date must be
                after the start date.
              </p>
            )}
            {quote && (
              <section aria-live="polite" aria-labelledby="quote-heading">
                <h3 id="quote-heading">
                  Quote: {quote.state.replace(/_/g, " ").toLowerCase()}
                </h3>
                <p>
                  {stateText[quote.state] ?? "The quote could not be judged."}
                </p>
                <ul className="workspace-list">
                  {quote.resources.map((item) => (
                    <li key={item.capacityId}>
                      <p>
                        {item.name}: needs {quantity(item.need)} {item.unitCode}{" "}
                        of {quantity(item.available ?? "0")} available ·{" "}
                        {item.state === "FEASIBLE"
                          ? "Feasible"
                          : item.state.replace(/_/g, " ").toLowerCase()}
                      </p>
                    </li>
                  ))}
                </ul>
                {csrf && quote.state === "FEASIBLE" && (
                  <ReserveButton
                    workspaceId={id}
                    offeringId={offeringId}
                    units={quote.units}
                    from={quote.from.slice(0, 10)}
                    until={quote.until.slice(0, 10)}
                    csrf={csrf}
                  />
                )}
              </section>
            )}

            {csrf && planned && (
              <LinkResourceForm
                workspaceId={id}
                offeringId={offeringId}
                candidates={planned.candidates}
                csrf={csrf}
              />
            )}
          </section>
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
