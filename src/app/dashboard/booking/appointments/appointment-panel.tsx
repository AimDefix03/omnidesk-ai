"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";

type Catalog = {
  services: { id: string; name: string; durationMinutes: number; active: boolean }[];
  staff: { id: string; displayName: string; active: boolean }[];
};
type Slot = { staffId: string; staffName: string; startsAt: string; endsAt: string };
type Appointment = { id: string; serviceId: string; staffId: string; startsAt: string; endsAt: string; customerName: string | null; customerContact: string | null; status: string; version: number };
type Closure = { id: string; staffId: string; startsAt: string; endsAt: string; reason: string };

export function AppointmentPanel({ organizationId, timeZone, catalog, appointments, closures }: {
  organizationId: string; timeZone: string; catalog: Catalog; appointments: Appointment[]; closures: Closure[];
}) {
  const router = useRouter();
  const [serviceId, setServiceId] = useState(catalog.services[0]?.id ?? "");
  const [day, setDay] = useState("");
  const [slots, setSlots] = useState<Slot[] | null>(null);
  const [selected, setSelected] = useState<Slot | null>(null);
  const [rescheduling, setRescheduling] = useState<Appointment | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const retry = useRef<{ fingerprint: string; key: string } | null>(null);
  const dateFormatter = new Intl.DateTimeFormat("it-IT", { timeZone, weekday: "short", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" });
  const format = (value: string) => dateFormatter.format(new Date(value));
  const localDay = (value: string) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending("search"); setError(""); setSuccess(""); setSelected(null); setSlots(null);
    try {
      const response = await fetch(`/api/v1/booking/availability?serviceId=${encodeURIComponent(serviceId)}&day=${encodeURIComponent(day)}`, { headers: { "x-organization-id": organizationId } });
      if (!response.ok) throw new Error("Impossibile calcolare gli slot. Controlla servizio e data.");
      const data = await response.json() as { slots: Slot[]; truncated: boolean };
      setSlots(data.slots); setTruncated(data.truncated);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(""); }
  }

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const data = new FormData(event.currentTarget);
    const body = { serviceId, staffId: selected.staffId, startsAt: selected.startsAt, customer: { name: data.get("customerName"), contact: data.get("customerContact") }, confirmed: data.get("confirmed") === "on" };
    const fingerprint = JSON.stringify(body);
    if (retry.current?.fingerprint !== fingerprint) retry.current = { fingerprint, key: crypto.randomUUID() };
    setPending("booking"); setError(""); setSuccess("");
    try {
      const response = await fetch("/api/v1/booking/appointments", {
        method: "POST", headers: { "content-type": "application/json", "x-organization-id": organizationId, "idempotency-key": retry.current.key }, body: fingerprint,
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409 && result?.code === "slot_unavailable") { setSelected(null); setSlots(null); retry.current = null; throw new Error("Questo orario non è più disponibile. Cerca di nuovo."); }
        throw new Error(result?.code === "idempotency_conflict" ? "La richiesta è cambiata: riprova con i dati aggiornati." : "Prenotazione non riuscita. Controlla i dati e riprova.");
      }
      if (result.appointment.status !== "confirmed") {
        retry.current = null; setSelected(null); setSlots(null);
        throw new Error("Questa richiesta corrisponde a un appuntamento già annullato. Cerca un nuovo orario.");
      }
      retry.current = null;
      setSelected(null); setSlots(null);
      setSuccess(`Appuntamento confermato nel database. Riferimento: ${result.appointment.id}. Notifiche e calendario non sono ancora attivi.`);
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile. Riprova con gli stessi dati."); }
    finally { setPending(""); }
  }

  async function addClosure(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setPending("closure"); setError(""); setSuccess("");
    try {
      const response = await fetch("/api/v1/booking/closures", { method: "POST", headers: { "content-type": "application/json", "x-organization-id": organizationId }, body: JSON.stringify({ staffId: data.get("staffId"), startsLocal: data.get("startsLocal"), endsLocal: data.get("endsLocal"), reason: data.get("reason") }) });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.code === "closure_conflict" ? "L’assenza si sovrappone a un appuntamento confermato." : result?.code === "ambiguous_local_time" || result?.code === "nonexistent_local_time" ? "L’ora scelta coincide con un cambio d’ora: seleziona un altro orario." : "Impossibile salvare l’assenza. Controlla i dati.");
      form.reset(); setSuccess("Assenza salvata. Gli slot interessati non saranno più proposti."); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(""); }
  }

  async function removeClosure(id: string) {
    setPending(`remove-${id}`); setError(""); setSuccess("");
    try {
      const response = await fetch(`/api/v1/booking/closures/${id}`, { method: "DELETE", headers: { "x-organization-id": organizationId } });
      if (!response.ok) throw new Error("Impossibile rimuovere l’assenza.");
      setSuccess("Assenza rimossa."); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(""); }
  }

  async function changeAppointment(appointment: Appointment, action: "cancel" | "reschedule", startsAt?: string) {
    if (action === "cancel" && !window.confirm("Annullare questo appuntamento? Lo slot tornerà disponibile.")) return;
    setPending(`change-${appointment.id}`); setError(""); setSuccess("");
    try {
      const response = await fetch(`/api/v1/booking/appointments/${appointment.id}`, { method: "PATCH",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ action, expectedVersion: appointment.version, ...(startsAt ? { startsAt } : {}) }) });
      const result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(result?.code === "appointment_version_conflict" ? "L’appuntamento è cambiato: aggiorna la pagina." :
        result?.code === "slot_unavailable" ? "Questo orario non è disponibile. Cerca di nuovo." : "Modifica non riuscita.");
      setRescheduling(null); setSelected(null); setSlots(null);
      setSuccess(action === "cancel" ? "Appuntamento annullato nel database." : "Appuntamento spostato nel database.");
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(""); }
  }

  return <div className="appointment-layout">
    {error && <p className="form-error appointment-message" role="alert">{error}</p>}
    {success && <p className="form-success appointment-message" role="status">{success}</p>}
    <section className="tool-panel" aria-labelledby="availability-title"><h2 id="availability-title">Cerca disponibilità</h2><p className="muted">Scegli un servizio e un giorno nei prossimi 90 giorni. Gli orari sono nel fuso {timeZone}.</p>
      {catalog.services.length === 0 ? <p className="muted">Configura prima un servizio e assegnalo allo staff.</p> : <form className="form-stack" onSubmit={search}>
        <label>Servizio <select value={serviceId} onChange={(event) => { setServiceId(event.target.value); setSlots(null); setSelected(null); }} required>{catalog.services.filter((service) => service.active).map((service) => <option key={service.id} value={service.id}>{service.name} · {service.durationMinutes} min</option>)}</select></label>
        <label>Giorno <input type="date" value={day} onChange={(event) => { setDay(event.target.value); setSlots(null); setSelected(null); }} required /></label>
        <button className="button button-primary" disabled={!!pending}>{pending === "search" ? "Ricerca…" : "Trova orari"}</button>
      </form>}
      {slots && <div className="slot-results"><h3>Orari disponibili</h3>{slots.length ? <ul>{slots.map((slot) => <li key={`${slot.staffId}-${slot.startsAt}`}><button type="button" className={`slot-button ${selected?.staffId === slot.staffId && selected.startsAt === slot.startsAt ? "slot-button-selected" : ""}`} aria-pressed={selected?.staffId === slot.staffId && selected.startsAt === slot.startsAt} onClick={() => setSelected(slot)}>{format(slot.startsAt)} · {slot.staffName}</button></li>)}</ul> : <p className="muted">Nessun orario disponibile per questo giorno.</p>}{truncated && <p className="muted">Sono mostrati i primi 300 orari: restringi la ricerca.</p>}</div>}
      {selected && (rescheduling ? <div className="form-stack booking-confirm"><h3>Sposta appuntamento</h3><p>{format(selected.startsAt)} · {selected.staffName}</p><button type="button" className="button button-primary" disabled={!!pending || selected.staffId !== rescheduling.staffId} onClick={() => changeAppointment(rescheduling, "reschedule", selected.startsAt)}>Conferma nuovo orario</button><button type="button" className="text-button" onClick={() => setRescheduling(null)}>Annulla spostamento</button></div> : <form className="form-stack booking-confirm" onSubmit={confirm}><h3>Conferma appuntamento</h3><p>{format(selected.startsAt)} · {selected.staffName}</p><label>Nome cliente <input name="customerName" maxLength={120} required /></label><label>Contatto cliente <input name="customerContact" maxLength={200} required placeholder="Email o telefono" /></label><label className="checkbox-label"><input name="confirmed" type="checkbox" required /> Confermo la prenotazione per questo cliente</label><button className="button button-primary" disabled={!!pending}>{pending === "booking" ? "Conferma in corso…" : "Conferma prenotazione"}</button></form>)}
    </section>
    <section className="tool-panel" aria-labelledby="closures-title"><h2 id="closures-title">Assenze dello staff</h2><p className="muted">Inserisci inizio e fine nel fuso {timeZone}. Le ore inesistenti o ambigue al cambio d’ora vengono rifiutate.</p>
      {catalog.staff.length > 0 && <form className="form-stack" onSubmit={addClosure}><label>Persona <select name="staffId" required>{catalog.staff.filter((person) => person.active).map((person) => <option key={person.id} value={person.id}>{person.displayName}</option>)}</select></label><label>Da <input name="startsLocal" type="datetime-local" step={900} required /></label><label>A <input name="endsLocal" type="datetime-local" step={900} required /></label><label>Motivo <input name="reason" maxLength={160} required placeholder="Ferie o chiusura" /></label><button className="button button-secondary" disabled={!!pending}>{pending === "closure" ? "Salvataggio…" : "Salva assenza"}</button></form>}
      {closures.length ? <ul className="operational-list">{closures.map((closure) => <li key={closure.id}><div><strong>{catalog.staff.find((person) => person.id === closure.staffId)?.displayName ?? "Staff"}</strong><span>{format(closure.startsAt)} → {format(closure.endsAt)}</span><span>{closure.reason}</span></div><button type="button" className="text-button" disabled={!!pending} onClick={() => removeClosure(closure.id)}>Rimuovi</button></li>)}</ul> : <p className="muted">Nessuna assenza futura.</p>}
    </section>
    <section className="tool-panel appointment-wide" aria-labelledby="appointments-title"><h2 id="appointments-title">Appuntamenti recenti e futuri</h2>
      {appointments.length ? <ul className="operational-list">{appointments.map((appointment) => <li key={appointment.id}><div><strong>{format(appointment.startsAt)} · {catalog.services.find((service) => service.id === appointment.serviceId)?.name ?? "Servizio"}</strong><span>{catalog.staff.find((person) => person.id === appointment.staffId)?.displayName ?? "Staff"} · {appointment.customerName && appointment.customerContact ? `${appointment.customerName} · ${appointment.customerContact}` : "Dati cliente rimossi"}</span><span>Stato: {appointment.status === "confirmed" ? "Confermato" : "Annullato"} · ID {appointment.id}</span></div>{appointment.status === "confirmed" && new Date(appointment.startsAt) > new Date() && <div className="appointment-list-actions"><button type="button" className="text-button" disabled={!!pending} onClick={() => { setRescheduling(appointment); setServiceId(appointment.serviceId); setDay(localDay(appointment.startsAt)); setSlots(null); setSelected(null); window.scrollTo({ top: 0, behavior: "smooth" }); }}>Sposta</button><button type="button" className="text-button" disabled={!!pending} onClick={() => changeAppointment(appointment, "cancel")}>Annulla</button></div>}</li>)}</ul> : <p className="muted">Nessun appuntamento ancora registrato.</p>}
    </section>
  </div>;
}
