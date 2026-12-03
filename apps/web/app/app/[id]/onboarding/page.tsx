import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi } from "../../account-api";
import { OnboardingWizard, type OnboardingState } from "./onboarding-wizard";

export default async function Onboarding({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const base = `/api/v1/workspaces/${id}`;
  const [state, s] = await Promise.all([
    accountApi(base + "/onboarding"),
    accountApi("/api/v1/auth/session"),
  ]);
  if (state?.status === 404) notFound();
  const onboarding = state?.ok
    ? ((await state.json()) as { data: OnboardingState }).data
    : null;
  const csrf = s?.ok
    ? ((await s.json()) as { csrfToken: string }).csrfToken
    : "";
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href={`/app/${id}`}>Workspace</Link>
      </nav>
      <h1>Set up your workspace</h1>
      {onboarding ? (
        <OnboardingWizard id={id} csrf={csrf} state={onboarding} />
      ) : (
        <p role="alert">Onboarding could not be loaded.</p>
      )}
    </main>
  );
}
