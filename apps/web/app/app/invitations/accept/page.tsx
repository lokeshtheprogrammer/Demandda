import { accountApi } from "../../account-api";
import { AcceptInvitationForm } from "./accept-form";
export default async function AcceptInvitationPage() {
  const response = await accountApi("/api/v1/auth/session");
  if (!response?.ok)
    return (
      <main id="main" className="workspace-main">
        <h1>Invitation</h1>
        <p role="alert">Sign-in is required to accept an invitation.</p>
      </main>
    );
  const { csrfToken } = (await response.json()) as { csrfToken: string };
  return (
    <main id="main" className="workspace-main">
      <h1>Accept invitation</h1>
      <p>Paste the invitation token you received.</p>
      <AcceptInvitationForm csrf={csrfToken} />
    </main>
  );
}
