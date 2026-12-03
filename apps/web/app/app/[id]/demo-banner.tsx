// Shown on every workspace page when the workspace is a synthetic demo. Imported
// only by the workspace layout. The text is fixed: demo data uses example.invalid
// identities and external sends are disabled by the engaged kill switch that the
// seed sets.
// The note sits inside a labelled region so that assistive technology and the
// axe "region" rule both see it as part of a landmark.
export function DemoBanner() {
  return (
    <section aria-label="Demo workspace status">
      <div className="demo-banner" role="note" aria-label="Demo workspace">
        <strong>Demo workspace.</strong> All people, organizations and records
        here are synthetic (example.invalid). External sends are disabled.
      </div>
    </section>
  );
}
