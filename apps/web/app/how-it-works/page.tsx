import type { Metadata } from "next";
import { MarketingPage } from "../marketing-page";

export const metadata: Metadata = { title: "How it works | Demandda" };

export default function HowItWorksPage() {
  return (
    <MarketingPage title="How Demandda works">
      <ol className="long-list">
        <li>
          <h2>Describe your business</h2>
          <p>
            Record offerings, restrictions, capacity and what is still unknown.
          </p>
        </li>
        <li>
          <h2>Bring permitted demand into one place</h2>
          <p>
            Use first-party enquiries and explicitly authorized sources.
            Evidence retains its source and review status.
          </p>
        </li>
        <li>
          <h2>Review a safe next move</h2>
          <p>
            Compare demand with verified capability, then decide whether to
            approve a proposed action.
          </p>
        </li>
      </ol>
    </MarketingPage>
  );
}
