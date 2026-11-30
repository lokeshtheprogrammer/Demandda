import "@fontsource-variable/inter";
import type { Metadata } from "next";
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
        {children}
      </body>
    </html>
  );
}
