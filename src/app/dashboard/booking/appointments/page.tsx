import Link from "next/link";
import { notFound } from "next/navigation";

import { listUpcomingAppointments } from "@/modules/booking/appointments";
import { listCatalog } from "@/modules/booking/catalog";
import { listClosures } from "@/modules/booking/closures";
import { listPublicLinks } from "@/modules/booking/public-links";
import { listDeliveryStatus } from "@/modules/notifications/status";

import { SignOutButton } from "../../dashboard-actions";
import { loadWorkspace } from "../../workspace";
import { AppointmentPanel } from "./appointment-panel";
import { PublicLinkActions } from "./public-link-actions";

export const metadata = { title: "Disponibilità e appuntamenti · OmniDesk AI" };

export default async function AppointmentsPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "booking");
  if (actor.role === "member") notFound();
  const [catalog, appointments, closures, links, events] = await Promise.all([
    listCatalog(actor), listUpcomingAppointments(actor), listClosures(actor), listPublicLinks(actor), listDeliveryStatus(actor),
  ]);
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard?org=${actor.organizationId}`}>← Panoramica</Link><Link href={`/dashboard/booking?org=${actor.organizationId}`}>Servizi e orari</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Booking</p><h1>Disponibilità e appuntamenti</h1><p className="muted">Gli orari sono calcolati in {actor.organization.timeZone}. Una prenotazione viene confermata solo dopo il salvataggio nel database.</p></div>
      <AppointmentPanel organizationId={actor.organizationId} timeZone={actor.organization.timeZone} catalog={catalog} appointments={appointments} closures={closures} />
      <div className="appointment-layout management-extras"><PublicLinkActions organizationId={actor.organizationId} links={links} enabled={process.env.PUBLIC_BOOKING_ENABLED === "true"} />
        <section className="tool-panel appointment-wide"><h2>Notifiche</h2><p className="muted">La conferma nel database non dipende dall’email. Gli eventi in attesa verranno elaborati dal worker solo quando sarà configurato un mittente email.</p>
          {events.length ? <ul className="operational-list">{events.map((event) => <li key={event.id}><div><strong>{event.eventType} · {event.status}</strong><span>{new Date(event.createdAt).toLocaleString("it-IT")} · tentativi {event.attemptCount}</span>{event.lastErrorCode && <span>Esito: {event.lastErrorCode}</span>}</div></li>)}</ul> : <p className="muted">Nessun evento.</p>}
        </section></div>
    </main>
  </div>;
}
