import type { ReactNode } from "react";
import Link from "next/link";
import { Radar } from "lucide-react";
import { copy } from "./en";

export function SiteHeader({
  signIn = true,
  actions,
}: {
  signIn?: boolean;
  actions?: ReactNode;
}) {
  return (
    <header>
      <div className="frame header-inner">
        <Link className="brand" href="/">
          <Radar aria-hidden="true" />
          {copy.brand}
        </Link>
        <nav aria-label="Product">
          <Link href="/how-it-works">How it works</Link>
          <Link href="/pricing">Pricing</Link>
          <Link href="/security">Security</Link>
        </nav>
        {actions}
        {signIn && (
          <nav aria-label="Main">
            <Link href="/login">{copy.login}</Link>
          </nav>
        )}
      </div>
    </header>
  );
}
