import type { Metadata } from "next";
import { UnsubscribeForm } from "./unsubscribe-form";

export const metadata: Metadata = {
  title: "Unsubscribe | Demandda",
  robots: { index: false, follow: false },
};

export default async function Unsubscribe({
  searchParams,
}: {
  searchParams: Promise<{ t?: string }>;
}) {
  const { t } = await searchParams;
  return (
    <main id="main" className="workspace-main">
      <h1>Unsubscribe</h1>
      {t ? (
        <UnsubscribeForm token={t} />
      ) : (
        <p role="alert">This unsubscribe link is incomplete.</p>
      )}
    </main>
  );
}
