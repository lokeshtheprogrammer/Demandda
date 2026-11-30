"use client";

import { useState, useSyncExternalStore, type ReactNode } from "react";
import { SiteHeader } from "../site-header";

type Theme = "light" | "dark" | "system";
const query = "(prefers-color-scheme: dark)";

function subscribe(listener: () => void) {
  const preference = window.matchMedia(query);
  preference.addEventListener("change", listener);
  return () => preference.removeEventListener("change", listener);
}

export function AccountTheme({
  children,
  initial,
}: {
  children: ReactNode;
  initial: Theme;
}) {
  const [theme, setTheme] = useState(initial);
  const prefersDark = useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
  const dark = theme === "dark" || (theme === "system" && prefersDark);

  function change(next: string) {
    if (next !== "light" && next !== "dark" && next !== "system") return;
    document.cookie = `demandda_theme=${next}; Path=/app; Max-Age=31536000; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
    setTheme(next);
  }

  return (
    <div className={dark ? "account-surface dark" : "account-surface"}>
      <SiteHeader
        signIn={false}
        actions={
          <div className="appearance">
            <label>
              Theme{" "}
              <select
                value={theme}
                onChange={(event) => change(event.currentTarget.value)}
              >
                <option value="light">Light</option>
                <option value="dark">Dark</option>
                <option value="system">System</option>
              </select>
            </label>
          </div>
        }
      />
      {children}
    </div>
  );
}
