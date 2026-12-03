"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

export type OnboardingState = {
  step: number;
  completed: boolean;
  steps: { step: number; key: string; satisfied: boolean }[];
};

const labels: Record<string, { title: string; href: (id: string) => string }> =
  {
    profile: {
      title: "Describe your business",
      href: (id) => `/app/${id}`,
    },
    offering: {
      title: "Add an offering",
      href: (id) => `/app/${id}/offerings`,
    },
    capacity: {
      title: "Declare capacity for an offering",
      href: (id) => `/app/${id}/offerings`,
    },
    economics: {
      title: "Record unit economics",
      href: (id) => `/app/${id}/economics`,
    },
    twin: {
      title: "Declare a capability or persona",
      href: (id) => `/app/${id}/twin`,
    },
  };

export function OnboardingWizard(props: {
  id: string;
  csrf: string;
  state: OnboardingState;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const { state } = props;

  async function advance() {
    if (pending) return;
    setPending(true);
    setError("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${props.id}/onboarding`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": props.csrf,
          },
          body: JSON.stringify({ operation: "advance" }),
        },
      );
      if (!response.ok) {
        setError(
          response.status === 409
            ? "Finish this step's requirement first, then try again."
            : "The step could not be saved.",
        );
        return;
      }
      router.refresh();
    } catch {
      setError("The step could not be saved.");
    } finally {
      setPending(false);
    }
  }

  if (state.completed) {
    return <p role="status">Setup is complete.</p>;
  }

  const next = state.steps.find((x) => x.step === state.step + 1);

  return (
    <>
      <p>
        {state.step} of {state.steps.length} steps complete.
      </p>
      {error && <p role="alert">{error}</p>}
      <ol className="workspace-list">
        {state.steps.map((x) => {
          const label = labels[x.key];
          return (
            <li key={x.key}>
              <h2>
                {x.step}. {label.title}
              </h2>
              <p>
                {x.step <= state.step
                  ? "Done"
                  : x.satisfied
                    ? "Ready to confirm"
                    : "Not started"}
              </p>
              <Link href={label.href(props.id)}>Open this step</Link>
            </li>
          );
        })}
      </ol>
      {next && (
        <button
          className="button"
          type="button"
          disabled={pending || !next.satisfied}
          onClick={advance}
        >
          Confirm step {next.step}
        </button>
      )}
    </>
  );
}
