import { headers } from "next/headers";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ApiError } from "@/modules/identity/http";
import { resolveActorForUser } from "@/modules/identity/actor";
import { getAuth } from "@/modules/identity/auth";
import { listMemberships, listOrganizations } from "@/modules/identity/organizations";
import { countOpenHelpRequests } from "@/modules/ai/help";

import { CreateOrganizationForm, SignOutButton } from "./dashboard-actions";

export const metadata = { title: "Dashboard · OmniDesk AI" };

const roleLabel = { owner: "Titolare", admin: "Amministratore", member: "Membro" } as const;

export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (!session?.user) redirect("/sign-in");

  const organizations = await listOrganizations(session.user.id);
  const query = await searchParams;
  if (query.org && typeof query.org !== "string") notFound();
  const selectedId = query.org ?? organizations[0]?.id;
  let actor = null;
  if (selectedId) {
    try {
      actor = await resolveActorForUser(session.user.id, selectedId);
    } catch (error) {
      if (error instanceof ApiError && (error.status === 400 || error.status === 404)) notFound();
      throw error;
    }
  }
  const [memberCount, openHelpCount] = actor && actor.role !== "member"
    ? await Promise.all([
      listMemberships(actor).then((members) => members.length),
      actor.organization.enabledModules.includes("assistant") ? countOpenHelpRequests(actor) : null,
    ])
    : [null, null];

  return (
    <div className="dashboard-frame">
      <aside className="sidebar" aria-label="Navigazione principale">
        <div className="sidebar-brand"><span className="brand-mark" aria-hidden="true">O</span><span>OmniDesk <strong>AI</strong></span></div>
        <p className="sidebar-caption">Workspace</p>
        <nav aria-label="Sezioni">
          <span className="sidebar-link sidebar-link-active" aria-current="page">Panoramica</span>
          {actor?.organization.enabledModules.includes("knowledge") && <Link className="sidebar-link" href={`/dashboard/knowledge?org=${actor.organizationId}`}>Informazioni</Link>}
          {actor?.organization.enabledModules.includes("assistant") && <Link className="sidebar-link" href={`/dashboard/ai?org=${actor.organizationId}`}>Assistente AI</Link>}
          {actor?.organization.enabledModules.includes("booking") && <Link className="sidebar-link" href={`/dashboard/booking?org=${actor.organizationId}`}>Servizi e orari</Link>}
          {actor?.organization.enabledModules.includes("inventory") && <Link className="sidebar-link" href={`/dashboard/inventory?org=${actor.organizationId}`}>Inventario</Link>}
          {actor && actor.role !== "member" && <Link className="sidebar-link" prefetch={false} href={`/dashboard/analytics?org=${actor.organizationId}`}>Statistiche</Link>}
          {actor && actor.role !== "member" && <Link className="sidebar-link" href={`/dashboard/team?org=${actor.organizationId}`}>Team</Link>}
          {actor && actor.role !== "member" && <Link className="sidebar-link" href={`/dashboard/settings?org=${actor.organizationId}`}>Impostazioni</Link>}
        </nav>
      </aside>

      <div className="dashboard-main">
        <header className="topbar">
          <div className="topbar-brand">OmniDesk AI</div>
          <div className="topbar-user"><span className="user-name">{session.user.name}</span><SignOutButton /></div>
        </header>
        <main id="main-content" className="dashboard-content">
          <div className="page-heading">
            <div><p className="eyebrow">Workspace / Panoramica</p><h1>La tua dashboard</h1><p className="muted">Stato reale delle organizzazioni a cui hai accesso.</p></div>
          </div>

          {!actor ? (
            <section className="empty-panel" aria-labelledby="empty-title">
              <span className="empty-glyph" aria-hidden="true">+</span>
              <h2 id="empty-title">Nessuna organizzazione ancora</h2>
              <p>Crea la tua prima organizzazione per iniziare. Come titolare potrai invitare i collaboratori dalla pagina Team.</p>
              <CreateOrganizationForm />
            </section>
          ) : (
            <>
              <section className="org-toolbar" aria-label="Organizzazione attiva">
                <div><p className="section-kicker">Organizzazione attiva</p><h2>{actor.organization.name}</h2><p>{roleLabel[actor.role]} · {actor.organization.timeZone}</p></div>
                <form action="/dashboard" method="get" className="tenant-switcher">
                  <label htmlFor="organization-select">Cambia organizzazione</label>
                  <div className="select-row">
                    <select id="organization-select" name="org" defaultValue={actor.organizationId}>
                      {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
                    </select>
                    <button type="submit" className="button button-secondary">Apri</button>
                  </div>
                </form>
              </section>

              <section className="overview-section" aria-labelledby="overview-title">
                <div className="section-heading"><h2 id="overview-title">Panoramica</h2><p>Dati correnti dell’organizzazione selezionata.</p></div>
                <div className="stat-grid">
                  <article className="stat-card"><p className="stat-label">Il tuo ruolo</p><strong>{roleLabel[actor.role]}</strong><span>Permessi derivati dalla membership</span></article>
                  <article className="stat-card"><p className="stat-label">Fuso orario</p><strong>{actor.organization.timeZone}</strong><span>Configurato per l’organizzazione</span></article>
                  <article className="stat-card"><p className="stat-label">Membri del team</p><strong>{memberCount ?? "—"}</strong><span>{memberCount === null ? "Visibile a titolare e amministratori" : "Membership attive nel database"}</span></article>
                </div>
                {actor.role !== "member" && <div className="select-row">
                  <Link className="button button-secondary module-action" prefetch={false} href={`/dashboard/analytics?org=${actor.organizationId}`}>Apri statistiche</Link>
                  <Link className="button button-secondary module-action" href={`/dashboard/team?org=${actor.organizationId}`}>Apri il team</Link>
                  <Link className="button button-secondary module-action" href={`/dashboard/settings?org=${actor.organizationId}`}>Apri impostazioni</Link>
                </div>}
              </section>

              <section className="module-section" aria-labelledby="modules-title">
                <div className="section-heading"><h2 id="modules-title">Moduli</h2></div>
                {actor.organization.enabledModules.length === 0 ? <p className="muted">Nessun modulo attivo.</p> : <div className="module-grid">
                  {actor.organization.enabledModules.includes("booking") && <article className="module-card"><h3>Booking</h3><p>Configura il catalogo, cerca slot e conferma appuntamenti dalla dashboard.</p><Link className="button button-secondary module-action" href={`/dashboard/booking?org=${actor.organizationId}`}>Apri il catalogo</Link></article>}
                  {actor.organization.enabledModules.includes("inventory") && <article className="module-card"><h3>Inventario</h3><p>Consulta prodotti, SKU e giacenze.</p><Link className="button button-secondary module-action" href={`/dashboard/inventory?org=${actor.organizationId}`}>Apri inventario</Link></article>}
                  {actor.organization.enabledModules.includes("knowledge") && <article className="module-card"><h3>Informazioni aziendali</h3><p>Crea bozze e pubblica contenuti verificati per questa organizzazione.</p><Link className="button button-secondary module-action" href={`/dashboard/knowledge?org=${actor.organizationId}`}>Apri le fonti</Link></article>}
                  {actor.organization.enabledModules.includes("assistant") && <article className="module-card"><h3>Assistente AI</h3><p>Consulta le informazioni dei moduli attivi.</p><Link className="button button-secondary module-action" href={`/dashboard/ai?org=${actor.organizationId}`}>Prova l’assistente</Link></article>}
                  {openHelpCount !== null && <article className="module-card"><span className="module-status">Supporto interno</span><h3>Richieste di supporto</h3><p>{openHelpCount === 0 ? "Nessuna richiesta aperta." : `${openHelpCount} ${openHelpCount === 1 ? "richiesta aperta" : "richieste aperte"}.`}</p><Link className="button button-secondary module-action" href={`/dashboard/ai/help?org=${actor.organizationId}`}>Apri le richieste</Link></article>}
                </div>}
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
