import { cookies } from "next/headers";
import { AccountTheme } from "./account-theme";
import Link from "next/link";
import { Building2 } from "lucide-react";
import type { ReactNode } from "react";
import { accountApi } from "./account-api";
import { LogoutButton } from "./logout-button";

export default async function WorkspaceLayout({
  children,
}: {
  children: ReactNode;
}) {
  const session = await accountApi("/api/v1/auth/session");
  if (!session?.ok)
    return (
      <main id="main" className="frame">
        <h1>Session service unavailable</h1>
        <p>Try refreshing this page.</p>
      </main>
    );
  const { csrfToken } = (await session.json()) as { csrfToken: string };
  const preference = (await cookies()).get("demandda_theme")?.value;
  const theme =
    preference === "dark" || preference === "system" ? preference : "light";
  return (
    <AccountTheme initial={theme}>
      <div className="workspace-shell">
        <aside className="workspace-nav" aria-label="Account">
          <nav aria-label="Workspace navigation">
            <Link href="/app">
              <Building2 aria-hidden="true" size={18} /> Workspaces
            </Link>
          </nav>
          <LogoutButton csrfToken={csrfToken} />
        </aside>
        {children}
      </div>
    </AccountTheme>
  );
}
