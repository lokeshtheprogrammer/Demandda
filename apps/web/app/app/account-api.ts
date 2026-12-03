import { cookies } from "next/headers";
import { redirect } from "next/navigation";

export async function accountApi(path: string) {
  const name = "__Host-growth_session";
  const session = (await cookies()).get(name)?.value;
  if (!session) redirect("/login");
  const base = process.env.API_BASE_URL ?? "http://127.0.0.1:4000";
  const response = await fetch(new URL(path, base), {
    headers: { Cookie: `${name}=${session}` },
    cache: "no-store",
    signal: AbortSignal.timeout(3000),
  }).catch(() => null);
  if (response?.status === 401) redirect("/login");
  return response;
}

export type Workspace = {
  id: string;
  name: string;
  status: "ACTIVE" | "SUSPENDED";
  role: string;
  demo_mode: boolean;
};
