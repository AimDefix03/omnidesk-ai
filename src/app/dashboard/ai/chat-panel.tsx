"use client";

import Link from "next/link";
import { useRef, useState, type FormEvent } from "react";

type Slot = { staffId: string; staffName: string; startsAt: string; endsAt: string };
type ChatResult = { answer: string; sources: { id: string; title: string; revision: number }[];
  serviceId?: string; slots?: Slot[]; timeZone?: string; helpAvailable?: boolean; requestId: string };

export function ChatPanel({ organizationId, publishedCount, canBook }: { organizationId: string; publishedCount: number; canBook: boolean }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ChatResult | null>(null);
  const [bookingPending, setBookingPending] = useState(false);
  const [bookingError, setBookingError] = useState("");
  const [bookingId, setBookingId] = useState("");
  const [helpPending, setHelpPending] = useState(false);
  const [helpError, setHelpError] = useState("");
  const [helpId, setHelpId] = useState("");
  const bookingAttempt = useRef<{ fingerprint: string; key: string } | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    setResult(null);
    setBookingError("");
    setBookingId("");
    setHelpError("");
    setHelpId("");
    bookingAttempt.current = null;
    const data = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/v1/ai/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ question: data.get("question") }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        if (response.status === 429) setError("Limite giornaliero dell’organizzazione raggiunto. Riprova domani.");
        else if (response.status === 503) setError("L’assistente non è disponibile ora. Riprova più tardi.");
        else setError(failure?.message === "Question must be 1–1000 characters" ? "La domanda deve contenere da 1 a 1000 caratteri." : "Non siamo riusciti a ottenere una risposta. Riprova.");
        return;
      }
      setResult(await response.json() as ChatResult);
    } catch {
      setError("Connessione non disponibile. Riprova.");
    } finally {
      setPending(false);
    }
  }
  async function book(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canBook || !result?.serviceId || !result.slots?.length || bookingPending || bookingId) return;
    const data = new FormData(event.currentTarget);
    const slotIndex = Number(data.get("slotIndex"));
    const slot = Number.isInteger(slotIndex) ? result.slots[slotIndex] : undefined;
    if (!slot) { setBookingError("Seleziona uno slot valido."); return; }
    const payload = { serviceId: result.serviceId, staffId: slot.staffId, startsAt: slot.startsAt,
      customer: { name: String(data.get("customerName") ?? "").trim(), contact: String(data.get("customerContact") ?? "").trim() },
      confirmed: true };
    const fingerprint = JSON.stringify(payload);
    if (bookingAttempt.current?.fingerprint !== fingerprint) bookingAttempt.current = { fingerprint, key: crypto.randomUUID() };
    setBookingPending(true);
    setBookingError("");
    try {
      const response = await fetch("/api/v1/booking/appointments", { method: "POST",
        headers: { "content-type": "application/json", "x-organization-id": organizationId,
          "idempotency-key": bookingAttempt.current.key }, body: fingerprint });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (response.status === 409 && body?.code === "slot_unavailable") setBookingError("Questo slot non è più disponibile. Cerca di nuovo gli orari liberi.");
        else if (response.status === 429) setBookingError("Limite di prenotazioni raggiunto. Riprova più tardi.");
        else setBookingError("Prenotazione non riuscita. Verifica i dati e riprova.");
        return;
      }
      if (!body?.appointment?.id) { setBookingError("Risposta inattesa dal sistema prenotazioni. Riprova con la stessa richiesta."); return; }
      setBookingId(body.appointment.id);
    } catch {
      setBookingError("Connessione non disponibile. Riprova: la stessa richiesta verrà riconosciuta senza duplicare la prenotazione.");
    } finally {
      setBookingPending(false);
    }
  }
  async function requestHelp() {
    if (!result?.helpAvailable || helpPending || helpId) return;
    setHelpPending(true);
    setHelpError("");
    try {
      const response = await fetch("/api/v1/ai/help", { method: "POST",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ requestId: result.requestId }) });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        setHelpError(response.status === 429 ? "Limite richieste raggiunto. Riprova più tardi." :
          "Non siamo riusciti a registrare la richiesta. Riprova.");
        return;
      }
      if (!body?.request?.id) { setHelpError("Risposta inattesa. Riprova."); return; }
      setHelpId(body.request.id);
    } catch {
      setHelpError("Connessione non disponibile. Riprova: la richiesta non verrà duplicata.");
    } finally {
      setHelpPending(false);
    }
  }
  const slotLabel = (slot: Slot) => {
    const time = new Intl.DateTimeFormat("it-IT", { timeZone: result?.timeZone ?? "UTC", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset" });
    return `${time.format(new Date(slot.startsAt))} · ${slot.staffName}`;
  };
  return <div className="chat-layout">
    <section className="tool-panel" aria-labelledby="ask-title"><h2 id="ask-title">Fai una domanda</h2><p className="muted">Puoi chiedere informazioni sui servizi o sugli slot liberi indicando servizio e data. {publishedCount} {publishedCount === 1 ? "fonte pubblicata" : "fonti pubblicate"} disponibili per le altre domande.</p>
      <form className="form-stack knowledge-form" onSubmit={submit}><label>Domanda <textarea name="question" rows={4} maxLength={1000} required placeholder="Per esempio: disponibilità Taglio capelli il YYYY-MM-DD" /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit" disabled={pending || bookingPending || helpPending}>{pending ? "Sto cercando…" : "Chiedi all’assistente"}</button>
      </form>
    </section>
    <section className="tool-panel chat-result" aria-label="Risposta" aria-live="polite">{result ? <><p className="section-kicker">Risposta</p><p className="answer-text">{result.answer}</p>{result.sources.length > 0 && <><h3>Fonti consultate</h3><ol>{result.sources.map((source) => <li key={source.id}>{source.title} · revisione {source.revision}</li>)}</ol></>}
      {canBook && result.serviceId && result.slots?.length ? <section aria-labelledby="chat-booking-title"><h3 id="chat-booking-title">Prenota uno slot</h3><p className="muted">La disponibilità viene ricontrollata quando confermi. I dati cliente sono inviati solo al sistema prenotazioni.</p>
        {bookingId ? <p role="status">Prenotazione confermata. Riferimento: {bookingId}</p> :
          <form className="form-stack" onSubmit={book}><label>Slot <select name="slotIndex" required>{result.slots.map((slot, index) => <option key={`${slot.staffId}-${slot.startsAt}`} value={index}>{slotLabel(slot)}</option>)}</select></label>
            <label>Nome cliente <input name="customerName" maxLength={120} required /></label>
            <label>Contatto cliente <input name="customerContact" minLength={3} maxLength={200} required /></label>
            {bookingError && <p className="form-error" role="alert">{bookingError}</p>}
            <button className="button button-primary" type="submit" disabled={bookingPending}>{bookingPending ? "Conferma in corso…" : "Conferma prenotazione"}</button>
          </form>}
      </section> : null}
      {result.helpAvailable && <section aria-label="Supporto del team"><h3>Serve aiuto?</h3><p className="muted">Puoi registrare una richiesta interna. Owner e admin vedranno il tuo nome, l’email dell’account e il riferimento della richiesta; il testo della domanda non viene salvato nella richiesta.</p>
        {helpId ? <p role="status">Richiesta registrata. Riferimento: {helpId}. <Link href={`/dashboard/ai/my-help?org=${organizationId}`}>Segui lo stato</Link></p> : <>
          {helpError && <p className="form-error" role="alert">{helpError}</p>}
          <button className="button button-secondary" type="button" disabled={helpPending} onClick={requestHelp}>{helpPending ? "Registrazione…" : "Chiedi supporto al team"}</button>
        </>}
      </section>}
      <p className="request-reference">Riferimento richiesta: {result.requestId}</p></> : <div className="chat-placeholder"><span className="empty-glyph" aria-hidden="true">✦</span><p>La risposta apparirà qui.</p></div>}</section>
  </div>;
}
