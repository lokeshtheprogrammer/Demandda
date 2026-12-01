import type { Metadata } from "next";
import { MarketingPage } from "../marketing-page";

export const metadata: Metadata = { title: "Security | Demandda" };

export default function SecurityPage() {
  return (
    <MarketingPage title="Security controls">
      <ul className="long-list">
        <li>
          Tenant-scoped database access and audit records protect workspace
          boundaries.
        </li>
        <li>
          Sessions are revocable and protected by OIDC validation, CSRF controls
          and origin checks.
        </li>
        <li>
          External actions are designed to require authorization and explicit
          approval.
        </li>
      </ul>
      <p>
        Demandda does not claim certification that has not been independently
        awarded. Contact the team for the current security review scope.
      </p>
    </MarketingPage>
  );
}
