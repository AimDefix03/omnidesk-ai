import Link from "next/link";
import { notFound } from "next/navigation";

import { getWorkspaceAnalytics } from "@/modules/analytics/workspace";
import { ApiError } from "@/modules/identity/http";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";

export const metadata = { title: "Statistiche · OmniDesk AI" };

const numberFormat = new Intl.NumberFormat("it-IT");
const monthFormat = new Intl.DateTimeFormat("it-IT", { month: "long", year: "numeric", timeZone: "UTC" });
const statusLabel = { confirmed: "Confermati", cancelled: "Annullati" } as const;

export default async function AnalyticsPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams);
  if (actor.role === "member") notFound();
  const { booking, inventory, knowledge } = await getWorkspaceAnalytics(actor).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "organization_not_found") notFound();
    throw error;
  });
  const home = `/dashboard?org=${actor.organizationId}`;
  return (
    <div className="workspace-tool-page">
      <header className="topbar">
        <Link className="topbar-brand" href={home}>OmniDesk AI</Link>
        <div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div>
      </header>
      <main className="dashboard-content">
        <nav className="tool-nav" aria-label="Workspace"><Link href={home}>← Panoramica</Link></nav>
        <div className="page-heading"><p className="eyebrow">{actor.organization.name}</p><h1>Statistiche</h1></div>
        <div className="analytics-layout">
          {inventory && <MetricsPanel id="inventory-metrics" title="Inventario" metrics={[
            ["Prodotti a catalogo", inventory.products],
            ["Varianti registrate", inventory.variants],
            ["Varianti esaurite", inventory.outOfStock],
          ]} />}
          {knowledge && <MetricsPanel id="knowledge-metrics" title="Informazioni aziendali" metrics={[
            ["Fonti pubblicate", knowledge.published],
            ["Bozze", knowledge.drafts],
          ]} />}
          {booking && <section className="tool-panel analytics-history" aria-labelledby="booking-metrics">
            <h2 id="booking-metrics">Storico mensile Booking</h2>
            <p className="muted">Compaiono i gruppi di almeno 5 appuntamenti per mese e stato. La visibilità inizia 90 giorni dopo la fine del mese e termina dopo 12 mesi.</p>
            {booking.length === 0 ? <p>Nessun dato mensile disponibile.</p> :
              <table className="analytics-table" aria-labelledby="booking-metrics">
                <thead><tr><th scope="col">Mese</th><th scope="col">Stato</th><th scope="col">Appuntamenti</th></tr></thead>
                <tbody>
                  {booking.map(({ month, status, count }) => <tr key={`${month}-${status}`}>
                    <td><time dateTime={month}>{monthFormat.format(new Date(`${month}-01T00:00:00Z`))}</time></td>
                    <td>{statusLabel[status]}</td>
                    <td>{numberFormat.format(count)}</td>
                  </tr>)}
                </tbody>
              </table>}
          </section>}
          {!inventory && !knowledge && !booking && <p className="tool-panel analytics-history">Le statistiche sono disponibili quando è attivo almeno uno tra Booking, Inventario e Informazioni aziendali.</p>}
        </div>
      </main>
    </div>
  );
}

function MetricsPanel({ id, title, metrics }: { id: string; title: string; metrics: [string, number][] }) {
  return (
    <section className="tool-panel" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <dl className="analytics-metrics">
        {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{numberFormat.format(value)}</dd></div>)}
      </dl>
    </section>
  );
}
