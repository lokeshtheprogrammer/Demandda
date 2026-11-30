"use client";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export type BusinessProfile = {
  industry: string;
  websiteUrl: string | null;
  description: string | null;
  regions: string[];
  restrictions: string[];
  version: string;
};

export function BusinessProfileSection({
  id,
  csrf,
  profile,
  editable,
}: {
  id: string;
  csrf: string;
  profile: BusinessProfile | null;
  editable: boolean;
}) {
  const router = useRouter();
  const [saved, setSaved] = useState(profile);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    const description = String(form.get("description") ?? "");
    const websiteUrl = String(form.get("websiteUrl") ?? "");
    const lines = (key: string) =>
      String(form.get(key) ?? "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    setError("");
    setNotice("");
    if (!websiteUrl.trim() && description.trim().length < 10) {
      setError(
        "Enter a website URL or at least 10 characters describing the business.",
      );
      return;
    }
    setPending(true);
    try {
      const response = await fetch(`/api/v1/workspaces/${id}/twin/profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({
          industry: form.get("industry"),
          description,
          websiteUrl,
          regions: lines("regions"),
          restrictions: lines("restrictions"),
          version: saved?.version ?? "0",
        }),
      });
      if (response.status === 401) return router.replace("/login");
      const result = await response.json();
      if (!response.ok) {
        setError(
          result.code === "PROFILE_VERSION_CONFLICT"
            ? "This profile changed elsewhere. Reload before saving again."
            : response.status === 422
              ? "Check the profile fields. Use up to 20 regions and 20 restrictions."
              : "Could not save the business profile.",
        );
        return;
      }
      setSaved(result.data);
      setNotice("Business profile saved.");
    } catch {
      setError(
        "Could not save the business profile. Check your connection and try again.",
      );
    } finally {
      setPending(false);
    }
  }

  if (!editable)
    return (
      <section className="workspace-form" aria-labelledby="profile-heading">
        <h2 id="profile-heading">Business profile</h2>
        {saved ? (
          <dl>
            <dt>Industry</dt>
            <dd>{saved.industry}</dd>
            {saved.description && (
              <>
                <dt>Business description</dt>
                <dd>{saved.description}</dd>
              </>
            )}
            {saved.websiteUrl && (
              <>
                <dt>Website</dt>
                <dd>{saved.websiteUrl}</dd>
              </>
            )}
            {saved.regions.length > 0 && (
              <>
                <dt>Markets</dt>
                <dd>{saved.regions.join(", ")}</dd>
              </>
            )}
            {saved.restrictions.length > 0 && (
              <>
                <dt>Restrictions</dt>
                <dd>{saved.restrictions.join(", ")}</dd>
              </>
            )}
          </dl>
        ) : (
          <p>The workspace owner or administrator can set up the profile.</p>
        )}
      </section>
    );

  return (
    <form className="workspace-form profile-form" onSubmit={save}>
      <h2>Business profile</h2>
      <p>Describe what your business does and where it can serve customers.</p>
      <fieldset disabled={pending}>
        <label>
          Industry
          <input
            name="industry"
            required
            minLength={2}
            maxLength={100}
            defaultValue={profile?.industry}
          />
        </label>
        <label>
          Website URL (optional)
          <input
            name="websiteUrl"
            type="url"
            maxLength={2048}
            defaultValue={profile?.websiteUrl ?? ""}
          />
        </label>
        <label>
          Business description
          <textarea
            name="description"
            rows={4}
            maxLength={2000}
            defaultValue={profile?.description ?? ""}
          />
        </label>
        <label>
          Markets, one per line
          <textarea
            name="regions"
            rows={3}
            maxLength={1620}
            defaultValue={profile?.regions.join("\n")}
          />
        </label>
        <label>
          Restrictions, one per line
          <textarea
            name="restrictions"
            rows={3}
            maxLength={4020}
            defaultValue={profile?.restrictions.join("\n")}
          />
        </label>
        <button className="button" type="submit">
          {pending ? "Saving…" : "Save business profile"}
        </button>
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </form>
  );
}
