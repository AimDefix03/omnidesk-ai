import Link from "next/link";
import { notFound } from "next/navigation";

import { listHelpRequests } from "@/modules/ai/help";
import { ApiError } from "@/modules/identity/http";

import { SignOutButton } from "../../dashboard-actions";
import { loadWorkspace } from "../../workspace";
import { HelpActions } from "./help-actions";

export const metadata = { title: "Richieste di supporto · OmniDesk AI" };

export default async function HelpPage({ searchParams }: { searchParams: Promise<{ org?: string | string[]; before?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "assistant");
  if (actor.role === "member") notFound();
  const { before } = await searchParams;
  if (before !== undefined && typeof before !== "string") notFound();
  let page;
  try {
    page = await listHelpRequests(actor, before);
  } catch (error) {
    if (error instanceof ApiError && error.code === "invalid_help_cursor") notFound();
    throw error;
  }
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard/ai?org=${actor.organizationId}`}>← Assistente AI</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Supporto</p><h1>Richieste di supporto</h1><p className="muted">Le richieste mostrano chi ha bisogno di aiuto e il motivo generale. Il testo delle domande non viene salvato qui; contatta la persona per i dettagli.</p></div>
      <HelpActions key={before ?? "latest"} organizationId={actor.organizationId} initialRequests={page.requests} nextCursor={page.nextCursor}
        isOlderPage={before !== undefined} timeZone={actor.organization.timeZone} />
    </main>
  </div>;
}
