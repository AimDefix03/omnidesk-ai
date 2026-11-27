import Link from "next/link";

import { listCatalog } from "@/modules/booking/catalog";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";
import { BookingCatalogActions } from "./booking-catalog-actions";

export const metadata = { title: "Servizi e orari · OmniDesk AI" };

export default async function BookingPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "booking");
  const catalog = await listCatalog(actor);
  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={`/dashboard?org=${actor.organizationId}`}>OmniDesk AI</Link><div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div></header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={`/dashboard?org=${actor.organizationId}`}>← Panoramica</Link>{actor.organization.enabledModules.includes("assistant") && <Link href={`/dashboard/ai?org=${actor.organizationId}`}>Assistente AI</Link>}{actor.role !== "member" && <Link href={`/dashboard/booking/appointments?org=${actor.organizationId}`}>Disponibilità e appuntamenti</Link>}</nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name} / Booking</p><h1>Servizi e orari</h1><p className="muted">Configura il catalogo nel fuso {actor.organization.timeZone}. Titolare e amministratori possono poi cercare slot e confermare appuntamenti dalla pagina dedicata.</p></div>
      <BookingCatalogActions organizationId={actor.organizationId} canEdit={actor.role === "owner" || actor.role === "admin"} catalog={catalog} />
    </main>
  </div>;
}
