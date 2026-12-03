"use client";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export type Capability = {
  id: string;
  name: string;
  description: string | null;
  category: string | null;
  verification: string;
};
export type Persona = {
  id: string;
  name: string;
  segment: string | null;
  painPoints: string | null;
  buyingTriggers: string | null;
  channels: string[];
};
export type Evidence = {
  id: string;
  subjectKind: string;
  subjectId: string;
  claim: string;
  sourceKind: string;
  sourceReference: string | null;
  observedAt: string;
};

type Props = {
  id: string;
  csrf: string;
  canEdit: boolean;
  capabilities: Capability[];
  personas: Persona[];
  evidence: Evidence[];
  subjects: { id: string; label: string }[];
};

export function TwinWorkspace(props: Props) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function send(
    entity: string,
    body: Record<string, unknown>,
    form?: HTMLFormElement,
  ) {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${props.id}/twin/records/${entity}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": props.csrf,
          },
          body: JSON.stringify(body),
        },
      );
      if (!response.ok) {
        setError(
          response.status === 409
            ? "That record already exists."
            : response.status === 422
              ? "Check the entries and try again."
              : "The change could not be saved.",
        );
        return;
      }
      form?.reset();
      router.refresh();
    } catch {
      setError("The change could not be saved.");
    } finally {
      setPending(false);
    }
  }

  function onCapability(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    void send(
      "capability",
      {
        operation: "create",
        name: String(fields.name ?? ""),
        category: String(fields.category ?? ""),
        description: String(fields.description ?? ""),
      },
      form,
    );
  }

  function onPersona(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const channels = String(fields.channels ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    void send(
      "persona",
      {
        operation: "create",
        name: String(fields.name ?? ""),
        segment: String(fields.segment ?? ""),
        painPoints: String(fields.painPoints ?? ""),
        buyingTriggers: String(fields.buyingTriggers ?? ""),
        channels,
      },
      form,
    );
  }

  function onEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = Object.fromEntries(new FormData(form));
    const subjectId = String(fields.subjectId ?? "");
    const subject = props.subjects.find((x) => x.id === subjectId);
    void send(
      "evidence",
      {
        operation: "create",
        subjectKind: subject?.label.startsWith("Persona")
          ? "PERSONA"
          : "CAPABILITY",
        subjectId,
        claim: String(fields.claim ?? ""),
        sourceKind: String(fields.sourceKind ?? "MANUAL"),
        sourceReference: String(fields.sourceReference ?? ""),
      },
      form,
    );
  }

  return (
    <>
      {error && <p role="alert">{error}</p>}
      <section aria-labelledby="capabilities-heading">
        <h2 id="capabilities-heading">Capabilities</h2>
        {props.capabilities.length === 0 ? (
          <p>No capabilities declared yet.</p>
        ) : (
          <ul className="workspace-list">
            {props.capabilities.map((x) => (
              <li key={x.id}>
                <h3>{x.name}</h3>
                <p>
                  {x.category || "Uncategorised"} · {x.verification}
                </p>
                {x.description && <p>{x.description}</p>}
                {props.canEdit && (
                  <button
                    className="button"
                    type="button"
                    disabled={pending}
                    onClick={() =>
                      send("capability", { operation: "archive", id: x.id })
                    }
                  >
                    Archive {x.name}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {props.canEdit && (
          <form className="workspace-form profile-form" onSubmit={onCapability}>
            <h3>Declare a capability</h3>
            <fieldset disabled={pending}>
              <label>
                Capability name
                <input name="name" required minLength={2} maxLength={100} />
              </label>
              <label>
                Category
                <input name="category" maxLength={100} />
              </label>
              <label>
                Description
                <textarea name="description" maxLength={1000} />
              </label>
              <button className="button">Save capability</button>
            </fieldset>
          </form>
        )}
      </section>

      <section aria-labelledby="personas-heading">
        <h2 id="personas-heading">Customer personas</h2>
        {props.personas.length === 0 ? (
          <p>No personas declared yet.</p>
        ) : (
          <ul className="workspace-list">
            {props.personas.map((x) => (
              <li key={x.id}>
                <h3>{x.name}</h3>
                <p>{x.segment || "No segment"}</p>
                {x.painPoints && <p>Pain points: {x.painPoints}</p>}
                {x.buyingTriggers && <p>Buying triggers: {x.buyingTriggers}</p>}
                {x.channels.length > 0 && (
                  <p>Channels: {x.channels.join(", ")}</p>
                )}
                {props.canEdit && (
                  <button
                    className="button"
                    type="button"
                    disabled={pending}
                    onClick={() =>
                      send("persona", { operation: "archive", id: x.id })
                    }
                  >
                    Archive {x.name}
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
        {props.canEdit && (
          <form className="workspace-form profile-form" onSubmit={onPersona}>
            <h3>Declare a persona</h3>
            <fieldset disabled={pending}>
              <label>
                Persona name
                <input name="name" required minLength={2} maxLength={100} />
              </label>
              <label>
                Segment
                <input name="segment" maxLength={100} />
              </label>
              <label>
                Pain points
                <textarea name="painPoints" maxLength={2000} />
              </label>
              <label>
                Buying triggers
                <textarea name="buyingTriggers" maxLength={2000} />
              </label>
              <label>
                Channels (comma separated, up to 10)
                <input name="channels" />
              </label>
              <button className="button">Save persona</button>
            </fieldset>
          </form>
        )}
      </section>

      <section aria-labelledby="evidence-heading">
        <h2 id="evidence-heading">Evidence</h2>
        {props.evidence.length === 0 ? (
          <p>No evidence recorded yet.</p>
        ) : (
          <ul className="workspace-list">
            {props.evidence.map((x) => (
              <li key={x.id}>
                <p>{x.claim}</p>
                <p>
                  {x.sourceKind} · {x.sourceReference || "No reference"} ·
                  observed {new Date(x.observedAt).toLocaleDateString()}
                </p>
              </li>
            ))}
          </ul>
        )}
        {props.canEdit && props.subjects.length > 0 && (
          <form className="workspace-form profile-form" onSubmit={onEvidence}>
            <h3>Record evidence</h3>
            <fieldset disabled={pending}>
              <label>
                Subject
                <select name="subjectId" required defaultValue="">
                  <option value="" disabled>
                    Choose a capability or persona
                  </option>
                  {props.subjects.map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Claim
                <textarea name="claim" required minLength={3} maxLength={500} />
              </label>
              <label>
                Source kind
                <select name="sourceKind">
                  <option>MANUAL</option>
                  <option>DOCUMENT</option>
                  <option>WEBSITE</option>
                  <option>CONNECTOR</option>
                </select>
              </label>
              <label>
                Source reference
                <input name="sourceReference" maxLength={2048} />
              </label>
              <button className="button">Save evidence</button>
            </fieldset>
          </form>
        )}
      </section>
    </>
  );
}
