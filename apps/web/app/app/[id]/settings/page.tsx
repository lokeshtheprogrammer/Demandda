import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../../account-api";
import { SettingsForm } from "./settings-form";
export default async function SettingsPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${encodeURIComponent(id)}`;
  const [w, s, session] = await Promise.all([
    accountApi(base),
    accountApi(base + "/settings"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (w?.status === 404 || s?.status === 404) notFound();
  if (!w?.ok || !s?.ok || !session?.ok)
    return (
      <main id="main" className="workspace-main">
        <h1>Settings unavailable</h1>
        <p role="alert">Refresh to try again.</p>
      </main>
    );
  const workspace = ((await w.json()) as { data: Workspace }).data;
  const settings = (
    (await s.json()) as {
      data: {
        onboardingStep: number;
        retentionDays: number | null;
        notifications: Record<string, boolean>;
        dispatchPaused: boolean;
      };
    }
  ).data;
  const csrf = ((await session.json()) as { csrfToken: string }).csrfToken;
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Workspace settings</h1>
      {["OWNER", "ADMIN"].includes(workspace.role) ? (
        <SettingsForm id={id} csrf={csrf} initial={settings} />
      ) : (
        <p>Settings are read-only for your role.</p>
      )}
    </main>
  );
}
