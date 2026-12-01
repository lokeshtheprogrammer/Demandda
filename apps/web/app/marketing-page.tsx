import type { ReactNode } from "react";
import { SiteHeader } from "./site-header";

export function MarketingPage({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <>
      <SiteHeader />
      <main id="main" className="frame marketing-page">
        <h1>{title}</h1>
        {children}
      </main>
    </>
  );
}
