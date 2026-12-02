"use client";
import { useRouter } from "next/navigation";
export function WorkspaceSwitcher({
  current,
  workspaces,
}: {
  current: string;
  workspaces: { id: string; name: string; status: string }[];
}) {
  const router = useRouter();
  return (
    <label>
      Switch workspace
      <select
        aria-label="Switch workspace"
        value={current}
        onChange={(e) => {
          const id = e.target.value;
          if (!id) return;
          router.replace(`/app/${encodeURIComponent(id)}`);
          router.refresh();
        }}
      >
        <option value="">Choose workspace</option>
        {workspaces
          .filter((x) => x.status === "ACTIVE")
          .map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
      </select>
    </label>
  );
}
