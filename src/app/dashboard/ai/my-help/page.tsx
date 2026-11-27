import Link from "next/link";
import { notFound } from "next/navigation";

import { listOwnHelpRequests } from "@/modules/ai/help";
import { ApiError } from "@/modules/identity/http";

import { SignOutButton } from "../../dashboard-actions";
import { loadWorkspace } from "../../workspace";
import { helpReasonLabels } from "../support-reasons";

export const metadata = { title: "Le mie richieste · OmniDesk AI" };

export default async function MyHelpPage({ searchParams }: { searchParams: Promise<{ org?: string | string[]; before?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "assistant");
  const { before } = await searchParams;
  if (before !== undefined && typeof before !== "string") notFound();
  let page;
  try {
    page = await listOwnHelpRequests(actor, before);
  } catch (error) {
    if (error instanceof ApiError && error.code === "invalid_help_cursor") notFound();
    throw error;
  }
  const timeZone = actor.organization.timeZone;
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard/ai?org=${actor.organizationId}`}>← Assistente AI</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Supporto</p><h1>Le mie richieste</h1><p className="muted">Qui vedi lo stato delle richieste che hai inviato al team. “Gestita” indica che il team ha chiuso la richiesta; non conferma che ti abbia contattato.</p></div>
      <section className="tool-panel" aria-label="Stato delle mie richieste">
        {page.requests.length ? <ul className="operational-list">{page.requests.map((item) => <li key={item.id}><div>
          <strong>{item.status === "open" ? "Aperta" : "Gestita"}</strong>
          <span>{item.reason ? helpReasonLabels[item.reason] : "Motivo non specificato"} · {new Date(item.createdAt).toLocaleString("it-IT", { timeZone })}</span>
          {item.resolvedAt && <span>Gestita il {new Date(item.resolvedAt).toLocaleString("it-IT", { timeZone })}</span>}
          <span>Riferimento: {item.id}</span>
        </div></li>)}</ul> : <p className="muted">Non hai ancora inviato richieste di supporto.</p>}
        {(page.nextCursor || before !== undefined) && <nav className="tool-nav" aria-label="Pagine delle mie richieste">
          {before !== undefined && <Link href={`/dashboard/ai/my-help?org=${actor.organizationId}`}>Torna alle più recenti</Link>}
          {page.nextCursor && <Link href={`/dashboard/ai/my-help?org=${actor.organizationId}&before=${page.nextCursor}`}>Richieste precedenti</Link>}
        </nav>}
      </section>
    </main>
  </div>;
}
