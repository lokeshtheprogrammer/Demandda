import { SiteHeader } from "./site-header";
import { copy } from "./en";

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main id="main" className="frame">
        <section className="hero">
          <div className="tagline">{copy.tagline}</div>
          <h1>{copy.headline}</h1>
          <p>{copy.description}</p>
          <a className="button" href="/login">
            {copy.start}
          </a>
          <a className="button button-secondary" href="#how-it-works">
            {copy.how}
          </a>
        </section>
        <section id="how-it-works" aria-labelledby="how-heading">
          <h2 id="how-heading">{copy.howHeading}</h2>
          <ol className="steps" role="list">
            {copy.steps.map(([title, description]) => (
              <li key={title}>
                <h3>{title}</h3>
                <p>{description}</p>
              </li>
            ))}
          </ol>
        </section>
        <section
          className="marketing-section"
          aria-labelledby="example-heading"
        >
          <h2 id="example-heading">Make decisions with evidence</h2>
          <div className="example-card">
            <p className="eyebrow">Example opportunity</p>
            <h3>Qualified enquiry requiring a specialist service</h3>
            <p>
              Demandda records what supports the opportunity, what is still
              unknown, and the next action that needs your approval.
            </p>
            <dl>
              <div>
                <dt>Evidence</dt>
                <dd>Review required</dd>
              </div>
              <div>
                <dt>Feasibility</dt>
                <dd>Not yet verified</dd>
              </div>
              <div>
                <dt>Next action</dt>
                <dd>Confirm capacity</dd>
              </div>
            </dl>
          </div>
        </section>
        <section
          className="marketing-section"
          aria-labelledby="industries-heading"
        >
          <h2 id="industries-heading">
            Built for different kinds of businesses
          </h2>
          <p>
            Configure offerings, restrictions and evidence rules for
            professional services, nurseries, B2B software and real-estate
            teams.
          </p>
        </section>
        <section className="marketing-section" aria-labelledby="safety-heading">
          <h2 id="safety-heading">You stay in control</h2>
          <p>
            External actions require a clear approval path. Demandda
            distinguishes unknown information from verified evidence rather than
            inventing certainty.
          </p>
        </section>
      </main>
    </>
  );
}
