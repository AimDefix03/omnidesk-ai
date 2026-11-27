import Link from "next/link";

import { listDocuments } from "@/modules/knowledge/documents";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";
import { CreateKnowledgeForm, StatusButton } from "./knowledge-actions";

export const metadata = { title: "Informazioni · OmniDesk AI" };

export default async function KnowledgePage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "knowledge");
  const documents = await listDocuments(actor);
  const canEdit = actor.role === "owner" || actor.role === "admin";
  return (
    <div className="workspace-tool-page">
      <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
      <main className="dashboard-content">
        <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard?org=${actor.organizationId}`}>← Panoramica</Link>{actor.organization.enabledModules.includes("assistant") && <Link href={`/dashboard/ai?org=${actor.organizationId}`}>Assistente AI</Link>}</nav>
        <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Knowledge</p><h1>Informazioni aziendali</h1><p className="muted">Solo i contenuti pubblicati possono essere usati nelle risposte dell’assistente.</p></div>
        {canEdit && <section className="tool-panel" aria-labelledby="new-source-title"><h2 id="new-source-title">Nuova fonte</h2><p className="muted">Scrivi informazioni verificabili. La fonte resta bozza finché non la pubblichi.</p><CreateKnowledgeForm organizationId={actor.organizationId} /></section>}
        <section className="knowledge-list" aria-labelledby="sources-title"><h2 id="sources-title">Fonti {canEdit ? "dell’organizzazione" : "pubblicate"}</h2>
          {documents.length === 0 ? <p className="muted">Non ci sono ancora fonti {canEdit ? "create" : "pubblicate"} per questa organizzazione.</p> :
            <ul>{documents.map((document) => <li className="knowledge-card" key={document.id}>
              <div className="knowledge-card-heading"><div><span className={`knowledge-status ${document.status === "published" ? "knowledge-status-published" : ""}`}>{document.status === "published" ? "Pubblicata" : "Bozza"}</span><h3>{document.title}</h3></div>{canEdit && <StatusButton organizationId={actor.organizationId} id={document.id} status={document.status} />}</div>
              <p>{document.body}</p><small>Revisione {document.revision} · Aggiornata il {new Date(document.updatedAt).toLocaleDateString("it-IT", { timeZone: actor.organization.timeZone })}</small>
            </li>)}</ul>}
        </section>
      </main>
    </div>
  );
}
