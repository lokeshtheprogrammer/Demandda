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
type Invitation = {
  id: string;
  role: string;
  status: string;
  expiresAt: string;
};

export function TeamPanel({
  workspaceId,
  members,
  csrf,
  owner,
  canManage,
  invitations = [],
}: {
  workspaceId: string;
  members: TeamMember[];
  csrf: string;
  owner: boolean;
  canManage: boolean;
  invitations?: Invitation[];
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function mutate(path: string, body: unknown) {
    setPending(true);
    setError("");
    try {
      const r = await fetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        setError("Request failed. Check access and try again.");
        return;
      }
      setNotice("Saved.");
      router.refresh();
    } catch {
      setError("Request failed. Check your connection.");
    } finally {
      setPending(false);
    }
  }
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
      {canManage && (
        <>
          <h2>Invite a member</h2>
          <form
            className="profile-form"
            onSubmit={(e) => {
              e.preventDefault();
              const d = new FormData(e.currentTarget);
              void mutate(`/api/v1/workspaces/${workspaceId}/invitations`, {
                email: String(d.get("email")),
                role: String(d.get("role")),
              });
            }}
          >
            <label>
              Email
              <input name="email" type="email" required />
            </label>
            <label>
              Role
              <select name="role">
                <option>ADMIN</option>
                <option>REVIEWER</option>
                <option>OPERATOR</option>
                <option>ANALYST</option>
              </select>
            </label>
            <button className="button" disabled={pending}>
              Issue invitation
            </button>
          </form>
          <h2>Invitations</h2>
          <ul className="workspace-list">
            {invitations.map((i) => (
              <li key={i.id}>
                <p>
                  {i.role} · {i.status} · expires{" "}
                  {new Date(i.expiresAt).toLocaleDateString()}
                </p>
                {i.status === "PENDING" && (
                  <button
                    className="team-remove"
                    disabled={pending}
                    onClick={() =>
                      void mutate(
                        `/api/v1/workspaces/${workspaceId}/invitations/${i.id}/revoke`,
                        {},
                      )
                    }
                  >
                    Revoke
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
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
      {owner && (
        <>
          <h2>Transfer ownership</h2>
          <p>
            Recent sign-in is required. Your role will become administrator.
          </p>
          {members
            .filter((m) => !m.isYou && m.role !== "OWNER")
            .map((m) => (
              <button
                className="team-remove"
                key={m.id}
                disabled={pending}
                onClick={() =>
                  void mutate(
                    `/api/v1/workspaces/${workspaceId}/ownership-transfer`,
                    { memberId: m.id },
                  )
                }
              >
                Transfer to {m.id.slice(0, 8)}
              </button>
            ))}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
