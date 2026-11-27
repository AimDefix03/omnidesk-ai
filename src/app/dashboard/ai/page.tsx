import Link from "next/link";

import { listDocuments } from "@/modules/knowledge/documents";
import { countOpenHelpRequests } from "@/modules/ai/help";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";
import { ChatPanel } from "./chat-panel";

export const metadata = { title: "Assistente AI · OmniDesk AI" };

export default async function AiPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "assistant");
  const publishedCount = (await listDocuments(actor)).filter((document) => document.status === "published").length;
  const openHelpCount = actor.role === "member" ? null : await countOpenHelpRequests(actor);
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard?org=${actor.organizationId}`}>← Panoramica</Link>{actor.organization.enabledModules.includes("knowledge") && <Link href={`/dashboard/knowledge?org=${actor.organizationId}`}>Informazioni aziendali</Link>}<Link href={`/dashboard/ai/my-help?org=${actor.organizationId}`}>Le mie richieste</Link>{openHelpCount !== null && <Link href={`/dashboard/ai/help?org=${actor.organizationId}`}>Richieste di supporto ({openHelpCount})</Link>}</nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / AI Core</p><h1>Assistente informativo</h1><p className="muted">Consulta fonti, servizi e disponibilità. Owner e admin possono confermare una prenotazione dopo aver scelto uno slot.</p></div>
      <ChatPanel organizationId={actor.organizationId} publishedCount={publishedCount} canBook={actor.role !== "member"} />
    </main>
  </div>;
}
