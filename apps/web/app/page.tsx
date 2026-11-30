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
          <a className="button" href="#how-it-works">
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
      </main>
    </>
  );
}
