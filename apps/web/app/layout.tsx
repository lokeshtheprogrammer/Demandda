import "@fontsource-variable/inter";
import type { Metadata } from "next";
import Link from "next/link";
import { Radar } from "lucide-react";
import type { ReactNode } from "react";
import { copy } from "./en";
import "./styles.css";

export const metadata: Metadata = {
  title: "Demandda",
  description: copy.description,
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <a href="#main" className="skip">
          {copy.skip}
        </a>
        <header>
          <div className="frame header-inner">
            <Link className="brand" href="/">
              <Radar aria-hidden="true" />
              {copy.brand}
            </Link>
            <nav aria-label="Main">
              <Link href="/login">{copy.login}</Link>
            </nav>
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
