import Link from "next/link";
import { notFound } from "next/navigation";

import { listUpcomingAppointments } from "@/modules/booking/appointments";
import { listCatalog } from "@/modules/booking/catalog";
import { listClosures } from "@/modules/booking/closures";

import { SignOutButton } from "../../dashboard-actions";
import { loadWorkspace } from "../../workspace";
import { AppointmentPanel } from "./appointment-panel";

export const metadata = { title: "Disponibilità e appuntamenti · OmniDesk AI" };

export default async function AppointmentsPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams);
  if (actor.role === "member") notFound();
  const [catalog, appointments, closures] = await Promise.all([listCatalog(actor), listUpcomingAppointments(actor), listClosures(actor)]);
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard?org=${actor.organizationId}`}>← Panoramica</Link><Link href={`/dashboard/booking?org=${actor.organizationId}`}>Servizi e orari</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Booking</p><h1>Disponibilità e appuntamenti</h1><p className="muted">Gli orari sono calcolati in {actor.organization.timeZone}. Una prenotazione viene confermata solo dopo il salvataggio nel database.</p></div>
      <AppointmentPanel organizationId={actor.organizationId} timeZone={actor.organization.timeZone} catalog={catalog} appointments={appointments} closures={closures} />
    </main>
  </div>;
}
