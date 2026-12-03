// Shown on every workspace page when the workspace is a synthetic demo. Imported
// only by the workspace layout. The text is fixed: demo data uses example.invalid
// identities and external sends are disabled by the engaged kill switch that the
// seed sets.
export function DemoBanner() {
  return (
    <div className="demo-banner" role="note" aria-label="Demo workspace">
      <strong>Demo workspace.</strong> All people, organizations and records
      here are synthetic (example.invalid). External sends are disabled.
    </div>
  );
}
