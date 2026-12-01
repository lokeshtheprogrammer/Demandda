import type { Metadata } from "next";
import { MarketingPage } from "../marketing-page";

export const metadata: Metadata = { title: "Pricing | Demandda" };

export default function PricingPage() {
  return (
    <MarketingPage title="Pilot pricing">
      <p>
        Demandda is currently available through an approved pilot arrangement.
        Plans, usage limits and commercial terms are shared before activation.
      </p>
      <a className="button" href="/contact">
        Contact us about a pilot
      </a>
    </MarketingPage>
  );
}
