import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi } from "../../account-api";
import { AnalyticsWorkspace, type AnalyticsData } from "./analytics-workspace";

export const metadata: Metadata = { title: "Commercial analytics | Demandda" };

export default async function Analytics({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const response = await accountApi(`/api/v1/workspaces/${id}/analytics`);
  if (response?.status === 404) notFound();
  const data = response?.ok
    ? ((await response.json()) as { data: AnalyticsData }).data
    : null;
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Commercial analytics</h1>
      <p>
        Outreach cost for dispatched drafts, by lead source. Unattributed
        amounts are reported separately and are never added to a source. Amounts
        are in micro-units of the draft currency.
      </p>
      {data ? (
        <AnalyticsWorkspace id={id} initial={data} />
      ) : (
        <p role="alert">The analytics could not be loaded.</p>
      )}
    </main>
  );
}
