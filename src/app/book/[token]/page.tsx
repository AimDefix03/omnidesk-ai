import { headers } from "next/headers";
import { notFound } from "next/navigation";

import { listCatalog } from "@/modules/booking/catalog";
import { limitPublicBookingIp } from "@/modules/booking/public-ip-limit";
import { resolvePublicLink } from "@/modules/booking/public-links";

import { PublicBookingPanel } from "./public-booking-panel";

export const dynamic = "force-dynamic";
export const metadata = { title: "Prenota un appuntamento · OmniDesk AI", robots: { index: false, follow: false } };

export default async function PublicBookingPage({ params }: { params: Promise<{ token: string }> }) {
  const token = (await params).token;
  let actor;
  try {
    await limitPublicBookingIp(await headers());
    ({ actor } = await resolvePublicLink(token));
  } catch { notFound(); }
  const catalog = await listCatalog(actor);
  return <main className="public-booking-page">
    <div className="public-booking-shell">
      <p className="eyebrow">Prenotazione online</p>
      <h1>{actor.organization.name}</h1>
      <p className="muted">Scegli un servizio e un orario. Riceverai la conferma quando la prenotazione sarà registrata.</p>
      <PublicBookingPanel token={token} timeZone={actor.organization.timeZone} services={catalog.services.filter((service) => service.active)} />
    </div>
  </main>;
}
