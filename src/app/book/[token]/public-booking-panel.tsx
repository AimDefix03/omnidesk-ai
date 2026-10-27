"use client";

import { useRef, useState, type FormEvent } from "react";

type Service = { id: string; name: string; durationMinutes: number; priceCents: number };
type Slot = { staffId: string; staffName: string; startsAt: string; endsAt: string };

export function PublicBookingPanel({ token, timeZone, services }: { token: string; timeZone: string; services: Service[] }) {
  const [serviceId, setServiceId] = useState(services[0]?.id ?? "");
  const [day, setDay] = useState("");
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [selected, setSelected] = useState<Slot | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const retry = useRef<{ payload: string; key: string } | null>(null);
  const format = (value: string) => new Intl.DateTimeFormat("it-IT", { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(value));

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setPending(true); setError(""); setMessage(""); setSelected(null); setSlots(null);
    try {
      const response = await fetch(`/api/v1/public/booking/${token}/availability?serviceId=${encodeURIComponent(serviceId)}&day=${encodeURIComponent(day)}`, { cache: "no-store" });
      if (!response.ok) throw new Error(response.status === 429 ? "Troppe richieste. Riprova più tardi." : "Disponibilità non ottenibile. Riprova.");
      setSlots((await response.json() as { slots: Slot[] }).slots);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(false); }
  }

  async function book(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    const data = new FormData(event.currentTarget);
    const payload = JSON.stringify({ serviceId, staffId: selected.staffId, startsAt: selected.startsAt,
      customer: { name: data.get("name"), contact: data.get("contact") }, confirmed: data.get("confirmed") === "on" });
    if (retry.current?.payload !== payload) retry.current = { payload, key: crypto.randomUUID() };
    setPending(true); setError(""); setMessage("");
    try {
      const response = await fetch(`/api/v1/public/booking/${token}/appointments`, { method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": retry.current.key }, body: payload });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409 && result?.code === "slot_unavailable") { setSlots(null); setSelected(null); retry.current = null; }
        throw new Error(response.status === 429 ? "Troppe richieste. Riprova più tardi." :
          result?.code === "slot_unavailable" ? "Orario non più disponibile. Cerca di nuovo." : "Prenotazione non riuscita. Controlla i dati e riprova.");
      }
      if (result.appointment.status !== "confirmed") {
        retry.current = null; setSelected(null); setSlots(null);
        throw new Error("Questa richiesta corrisponde a un appuntamento annullato. Cerca un nuovo orario.");
      }
      retry.current = null; setSelected(null); setSlots(null);
      setMessage(`Prenotazione confermata. Codice: ${result.appointment.id}. Conserva questo riferimento.`);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile. Riprova con gli stessi dati."); }
    finally { setPending(false); }
  }

  return <div className="public-booking-content">
    {error && <p role="alert" className="form-error">{error}</p>}
    {message && <p role="status" className="form-success">{message}</p>}
    {services.length ? <form className="form-stack" onSubmit={search}>
      <label>Servizio <select required value={serviceId} onChange={(event) => { setServiceId(event.target.value); setSlots(null); setSelected(null); }}>{services.map((service) => <option key={service.id} value={service.id}>{service.name} · {service.durationMinutes} min · {(service.priceCents / 100).toFixed(2)} €</option>)}</select></label>
      <label>Giorno <input type="date" required value={day} onChange={(event) => { setDay(event.target.value); setSlots(null); setSelected(null); }} /></label>
      <button className="button button-primary" disabled={pending}>Cerca orari</button>
    </form> : <p>Nessun servizio disponibile.</p>}
    {slots && <section className="slot-results"><h2>Orari disponibili</h2>{slots.length ? <ul>{slots.map((slot) => <li key={`${slot.staffId}-${slot.startsAt}`}><button type="button" className={`slot-button ${selected === slot ? "slot-button-selected" : ""}`} onClick={() => setSelected(slot)} aria-pressed={selected === slot}>{format(slot.startsAt)} · {slot.staffName}</button></li>)}</ul> : <p>Nessun orario disponibile.</p>}</section>}
    {selected && <form className="form-stack booking-confirm" onSubmit={book}>
      <h2>Conferma prenotazione</h2><p>{format(selected.startsAt)} · {selected.staffName} · {timeZone}</p>
      <label>Nome <input name="name" required maxLength={120} /></label>
      <label>Email per la conferma <input name="contact" type="email" required maxLength={200} /></label>
      <label className="checkbox-label"><input name="confirmed" type="checkbox" required /> Confermo l’appuntamento e l’uso dei miei dati per gestire la prenotazione</label>
      <button className="button button-primary" disabled={pending}>Conferma prenotazione</button>
      <p className="muted">La conferma indica il salvataggio nel database. L’email viene inviata solo se il servizio notifiche è configurato.</p>
    </form>}
  </div>;
}
