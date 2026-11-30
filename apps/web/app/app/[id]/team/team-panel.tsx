"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export type TeamMember = {
  id: string;
  role: string;
  version: string;
  isYou: boolean;
  manageable: boolean;
};

export function TeamPanel({
  workspaceId,
  members,
  csrf,
  owner,
}: {
  workspaceId: string;
  members: TeamMember[];
  csrf: string;
  owner: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const roles = owner
    ? ["ADMIN", "REVIEWER", "OPERATOR", "ANALYST"]
    : ["REVIEWER", "OPERATOR", "ANALYST"];

  async function update(member: TeamMember, role?: string) {
    if (pending || !member.manageable) return;
    if (
      !role &&
      !window.confirm(
        `Remove member ${member.id.slice(0, 8)} from this workspace?`,
      )
    )
      return;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspaceId}/members/${member.id}`,
        {
          method: role ? "PATCH" : "DELETE",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
          body: JSON.stringify({
            version: member.version,
            ...(role ? { role } : {}),
          }),
        },
      );
      if (response.status === 401) return router.replace("/login");
      if (!response.ok) {
        setError(
          response.status === 409
            ? "Membership changed elsewhere. Refresh and try again."
            : "The membership could not be changed.",
        );
        return;
      }
      setNotice(role ? "Role saved." : "Workspace access removed.");
      router.refresh();
    } catch {
      setError("The membership could not be changed. Check your connection.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section aria-label="Active members">
      {members.length === 0 && <p>No active members to show.</p>}
      <ul className="workspace-list">
        {members.map((member) => {
          const label = member.isYou
            ? "You"
            : "Member " + member.id.slice(0, 8);
          return (
            <li key={member.id}>
              <h2>{label}</h2>
              <p>{member.role.toLocaleLowerCase("en")}</p>
              {member.manageable && (
                <form
                  className="team-member-form"
                  onSubmit={(event: FormEvent<HTMLFormElement>) => {
                    event.preventDefault();
                    const role = new FormData(event.currentTarget).get("role");
                    if (typeof role === "string") void update(member, role);
                  }}
                >
                  <label>
                    Role for {label}
                    <select
                      name="role"
                      key={member.version}
                      defaultValue={member.role}
                      disabled={pending}
                    >
                      {roles.map((role) => (
                        <option key={role} value={role}>
                          {role.toLocaleLowerCase("en")}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="button" type="submit" disabled={pending}>
                    Save role
                  </button>
                  <button
                    className="team-remove"
                    type="button"
                    disabled={pending}
                    onClick={() => void update(member)}
                  >
                    Remove access
                  </button>
                </form>
              )}
            </li>
          );
        })}
      </ul>
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
