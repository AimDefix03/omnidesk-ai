import Link from "next/link";

import { listOwnHelpRequests } from "@/modules/ai/help";

import { SignOutButton } from "../../dashboard-actions";
import { loadWorkspace } from "../../workspace";
import { helpReasonLabels } from "../support-reasons";

export const metadata = { title: "Le mie richieste · OmniDesk AI" };

export default async function MyHelpPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams);
  const requests = await listOwnHelpRequests(actor);
  const timeZone = actor.organization.timeZone;
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard/ai?org=${actor.organizationId}`}>← Assistente AI</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Supporto</p><h1>Le mie richieste</h1><p className="muted">Qui vedi lo stato delle richieste che hai inviato al team. “Gestita” indica che il team ha chiuso la richiesta; non conferma che ti abbia contattato.</p></div>
      <section className="tool-panel" aria-label="Stato delle mie richieste">
        {requests.length ? <ul className="operational-list">{requests.map((item) => <li key={item.id}><div>
          <strong>{item.status === "open" ? "Aperta" : "Gestita"}</strong>
          <span>{item.reason ? helpReasonLabels[item.reason] : "Motivo non specificato"} · {new Date(item.createdAt).toLocaleString("it-IT", { timeZone })}</span>
          {item.resolvedAt && <span>Gestita il {new Date(item.resolvedAt).toLocaleString("it-IT", { timeZone })}</span>}
          <span>Riferimento: {item.id}</span>
        </div></li>)}</ul> : <p className="muted">Non hai ancora inviato richieste di supporto.</p>}
      </section>
    </main>
  </div>;
}
