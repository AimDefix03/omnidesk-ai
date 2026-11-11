"use client";

import { useState } from "react";

type HelpRequest = { id: string; requesterUserId: string; requesterName?: string; requesterEmail?: string;
  requestId: string; status: "open" | "resolved"; createdAt: string;
  reason?: "missing_information" | "unknown_service" | "no_available_slots" | "empty_catalog" | "previous_request" };

const reasonLabels: Record<NonNullable<HelpRequest["reason"]>, string> = {
  missing_information: "Informazioni mancanti",
  unknown_service: "Servizio non trovato",
  no_available_slots: "Nessuno slot disponibile",
  empty_catalog: "Catalogo vuoto",
  previous_request: "Richiesta precedente",
};

export function HelpActions({ organizationId, initialRequests, timeZone }: {
  organizationId: string; initialRequests: HelpRequest[]; timeZone: string;
}) {
  const [requests, setRequests] = useState(initialRequests);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  async function resolve(id: string) {
    setPending(id);
    setError("");
    try {
      const response = await fetch(`/api/v1/ai/help/${id}`, { method: "PATCH",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ status: "resolved" }) });
      if (!response.ok) { setError("Non siamo riusciti a chiudere la richiesta. Riprova."); return; }
      setRequests((current) => current.filter((item) => item.id !== id));
    } catch {
      setError("Connessione non disponibile. Riprova.");
    } finally {
      setPending("");
    }
  }
  return <section className="tool-panel" aria-label="Richieste aperte">
    <h2>Richieste aperte</h2>
    {error && <p className="form-error" role="alert">{error}</p>}
    {requests.length ? <ul className="operational-list">{requests.map((item) => <li key={item.id}><div><strong>{item.requesterName ?? "Membro"}</strong><span>{item.requesterEmail ?? "Email non disponibile"} · {new Date(item.createdAt).toLocaleString("it-IT", { timeZone })}</span><span>Motivo: {item.reason ? reasonLabels[item.reason] : "Non specificato"}</span><span>Riferimento AI: {item.requestId}</span></div><button className="button button-secondary" type="button" disabled={!!pending} onClick={() => resolve(item.id)}>{pending === item.id ? "Chiusura…" : "Segna come gestita"}</button></li>)}</ul> :
      <p className="muted">Nessuna richiesta aperta.</p>}
  </section>;
}
