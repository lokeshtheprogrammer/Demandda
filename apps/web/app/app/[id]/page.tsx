import Link from "next/link";
import { notFound } from "next/navigation";
import { accountApi, type Workspace } from "../account-api";

export default async function WorkspaceHome({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const response = await accountApi(
    "/api/v1/workspaces/" + encodeURIComponent(id),
  );
  if (response?.status === 404) notFound();
  if (!response?.ok) {
    return (
      <main id="main" className="workspace-main">
        <h1>Workspace unavailable</h1>
        <p>
          {response?.status === 409
            ? "This workspace is suspended."
            : "Try refreshing this page."}
        </p>
        <Link href="/app">Back to workspaces</Link>
      </main>
    );
  }
  const { data: workspace } = (await response.json()) as { data: Workspace };
  return (
    <main id="main" className="workspace-main">
      <nav aria-label="Breadcrumb">
        <Link href="/app">Workspaces</Link>
      </nav>
      <h1>{workspace.name}</h1>
      <p>Your role is {workspace.role.toLocaleLowerCase("en")}.</p>
    </main>
  );
}
