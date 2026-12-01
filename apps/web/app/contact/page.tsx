import type { Metadata } from "next";
import { MarketingPage } from "../marketing-page";

export const metadata: Metadata = { title: "Contact | Demandda" };

export default function ContactPage() {
  return (
    <MarketingPage title="Contact">
      <p>
        Contact details will be supplied through an approved support channel
        before a public launch. Existing users can use their workspace support
        route.
      </p>
    </MarketingPage>
  );
}
