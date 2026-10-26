"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

type Catalog = {
  services: { id: string; name: string; durationMinutes: number; priceCents: number; active: boolean }[];
  staff: { id: string; displayName: string; active: boolean }[];
  assignments: { staffId: string; serviceId: string }[];
  hours: { id: string; staffId: string; weekday: number; startMinute: number; endMinute: number }[];
};

const weekdays = ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"];
const money = new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" });

function time(minute: number) {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

function minute(value: string) {
  const [hour, minutes] = value.split(":").map(Number);
  return hour * 60 + minutes;
}

export function BookingCatalogActions({ organizationId, canEdit, catalog }: { organizationId: string; canEdit: boolean; catalog: Catalog }) {
  const router = useRouter();
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");

  async function mutate(key: string, path: string, body?: object, method = "POST") {
    setPending(key);
    setError("");
    try {
      const response = await fetch(path, {
        method,
        headers: { "x-organization-id": organizationId, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.code === "hours_overlap" ? "L’orario si sovrappone a un intervallo già salvato." : result?.code === "hours_in_use" ? "Ci sono appuntamenti confermati in questo orario: non può essere rimosso." : result?.code === "assignment_unavailable" ? "Questo servizio è già assegnato o non è disponibile." : "Operazione non riuscita. Controlla i dati e riprova.");
      }
      router.refresh();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Connessione non disponibile. Riprova.");
      return false;
    } finally {
      setPending("");
    }
  }

  async function createService(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const price = String(data.get("price") ?? "");
    if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(price)) { setError("Inserisci un prezzo valido con massimo due decimali."); return; }
    const [euros, cents = ""] = price.split(".");
    const priceCents = Number(euros) * 100 + Number(cents.padEnd(2, "0"));
    if (await mutate("service", "/api/v1/booking/services", { name: data.get("name"), durationMinutes: Number(data.get("duration")), priceCents })) form.reset();
  }

  async function createStaff(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (await mutate("staff", "/api/v1/booking/staff", { displayName: data.get("displayName") })) form.reset();
  }

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (await mutate("assignment", `/api/v1/booking/staff/${data.get("staffId")}/services`, { serviceId: data.get("serviceId") })) form.reset();
  }

  async function addHours(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const startMinute = minute(String(data.get("start")));
    const endMinute = minute(String(data.get("end")));
    if (endMinute <= startMinute) { setError("L’ora finale deve essere successiva a quella iniziale."); return; }
    if (await mutate("hours", `/api/v1/booking/staff/${data.get("staffId")}/hours`, { weekday: Number(data.get("weekday")), startMinute, endMinute })) form.reset();
  }

  return <div className="booking-catalog">
    {error && <p className="form-error booking-error" role="alert">{error}</p>}
    <section className="tool-panel" aria-labelledby="services-title"><div className="section-heading"><h2 id="services-title">Servizi</h2><p>{catalog.services.length} nel catalogo</p></div>
      {catalog.services.length ? <ul className="catalog-list">{catalog.services.map((service) => <li key={service.id}><strong>{service.name}</strong><span>{service.durationMinutes} min · {money.format(service.priceCents / 100)}</span></li>)}</ul> : <p className="muted">Nessun servizio configurato.</p>}
      {canEdit && <form className="form-stack catalog-form" onSubmit={createService}><h3>Nuovo servizio</h3><label>Nome <input name="name" maxLength={120} required placeholder="Taglio capelli" /></label><div className="catalog-fields"><label>Durata (minuti) <input name="duration" type="number" min={5} max={480} step={5} required defaultValue={30} /></label><label>Prezzo (€) <input name="price" type="number" min={0} max={1000000} step="0.01" required defaultValue="0.00" /></label></div><button className="button button-primary" disabled={!!pending}> {pending === "service" ? "Salvataggio…" : "Aggiungi servizio"}</button></form>}
    </section>
    <section className="tool-panel" aria-labelledby="staff-title"><div className="section-heading"><h2 id="staff-title">Staff</h2><p>{catalog.staff.length} persone</p></div>
      {catalog.staff.length ? <ul className="catalog-list">{catalog.staff.map((person) => <li key={person.id}><strong>{person.displayName}</strong><span>{catalog.assignments.filter((item) => item.staffId === person.id).length} servizi · {catalog.hours.filter((item) => item.staffId === person.id).length} intervalli</span></li>)}</ul> : <p className="muted">Nessuna persona configurata.</p>}
      {canEdit && <form className="form-stack catalog-form" onSubmit={createStaff}><h3>Nuova persona</h3><label>Nome visualizzato <input name="displayName" maxLength={120} required placeholder="Giulia" /></label><button className="button button-primary" disabled={!!pending}>{pending === "staff" ? "Salvataggio…" : "Aggiungi persona"}</button></form>}
    </section>
    <section className="tool-panel booking-wide" aria-labelledby="schedule-title"><h2 id="schedule-title">Abilitazioni e orari settimanali</h2><p className="muted">Gli orari sono ricorrenti nel fuso dell’organizzazione. Giorni e orari eccezionali saranno gestiti con le assenze nella prossima parte del booking.</p>
      {canEdit && catalog.staff.length > 0 && catalog.services.length > 0 && <form className="form-stack catalog-form" onSubmit={assign}><h3>Assegna un servizio</h3><div className="catalog-fields"><label>Persona <select name="staffId" required>{catalog.staff.map((person) => <option key={person.id} value={person.id}>{person.displayName}</option>)}</select></label><label>Servizio <select name="serviceId" required>{catalog.services.map((service) => <option key={service.id} value={service.id}>{service.name}</option>)}</select></label></div><button className="button button-secondary" disabled={!!pending}>{pending === "assignment" ? "Salvataggio…" : "Assegna servizio"}</button></form>}
      {canEdit && catalog.staff.length > 0 && <form className="form-stack catalog-form" onSubmit={addHours}><h3>Aggiungi orario</h3><div className="catalog-fields catalog-fields-four"><label>Persona <select name="staffId" required>{catalog.staff.map((person) => <option key={person.id} value={person.id}>{person.displayName}</option>)}</select></label><label>Giorno <select name="weekday" required>{weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}</select></label><label>Da <input name="start" type="time" required defaultValue="09:00" /></label><label>A <input name="end" type="time" required defaultValue="17:00" /></label></div><button className="button button-secondary" disabled={!!pending}>{pending === "hours" ? "Salvataggio…" : "Aggiungi orario"}</button></form>}
      {catalog.staff.map((person) => { const assigned = catalog.assignments.filter((item) => item.staffId === person.id); const hours = catalog.hours.filter((item) => item.staffId === person.id); return <div className="staff-schedule" key={person.id}><h3>{person.displayName}</h3><p><strong>Servizi:</strong> {assigned.length ? assigned.map((item) => catalog.services.find((service) => service.id === item.serviceId)?.name).join(", ") : "Nessuno"}</p><ul>{hours.map((item) => <li key={item.id}><span>{weekdays[item.weekday]} · {time(item.startMinute)}–{time(item.endMinute)}</span>{canEdit && <button type="button" className="text-button" disabled={!!pending} onClick={() => mutate(`remove-${item.id}`, `/api/v1/booking/staff/${person.id}/hours/${item.id}`, undefined, "DELETE")}>Rimuovi</button>}</li>)}</ul>{!hours.length && <p className="muted">Nessun orario configurato.</p>}</div>; })}
    </section>
  </div>;
}
