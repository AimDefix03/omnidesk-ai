"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Link = { id: string; createdAt: string; expiresAt: string; revokedAt: string | null };

export function PublicLinkActions({ organizationId, links, enabled, allowCreate = true }: {
  organizationId: string; links: Link[]; enabled: boolean; allowCreate?: boolean;
}) {
  const router = useRouter();
  const [freshUrl, setFreshUrl] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function create() {
    setPending(true); setError(""); setFreshUrl("");
    try {
      const response = await fetch("/api/v1/booking/public-links", { method: "POST", headers: { "x-organization-id": organizationId } });
      if (!response.ok) throw new Error("Impossibile creare il link.");
      const data = await response.json() as { link: { token: string } };
      setFreshUrl(`${window.location.origin}/book/${data.link.token}`);
      router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(false); }
  }
  async function revoke(id: string) {
    setPending(true); setError("");
    try {
      const response = await fetch(`/api/v1/booking/public-links/${id}`, { method: "DELETE", headers: { "x-organization-id": organizationId } });
      if (!response.ok) throw new Error("Impossibile revocare il link.");
      setFreshUrl(""); router.refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "Connessione non disponibile."); }
    finally { setPending(false); }
  }
  return <section className="tool-panel appointment-wide" aria-labelledby="public-links-title">
    <h2 id="public-links-title">Link per i clienti</h2>
    <p className="muted">{allowCreate
      ? "Ogni link scade dopo 30 giorni, può essere revocato e limita il numero di richieste. Il link completo viene mostrato una sola volta."
      : "Booking è sospeso. Puoi revocare i link esistenti prima di riattivarlo."}</p>
    {allowCreate && !enabled && <p className="muted">Canale pubblico disattivato. Per provarlo localmente imposta PUBLIC_BOOKING_ENABLED=true e riavvia l’app.</p>}
    {error && <p role="alert" className="form-error">{error}</p>}
    {allowCreate && <button type="button" className="button button-secondary" disabled={pending} onClick={create}>Crea link</button>}
    {allowCreate && freshUrl && <p className="public-link-result"><label>Conserva e condividi questo link <input readOnly value={freshUrl} onFocus={(event) => event.currentTarget.select()} /></label></p>}
    {!allowCreate && !links.length && <p className="muted">Nessun link da revocare.</p>}
    {links.length > 0 && <ul className="operational-list">{links.map((link) => <li key={link.id}><div><strong>{link.revokedAt ? "Revocato" : new Date(link.expiresAt) <= new Date() ? "Scaduto" : allowCreate ? "Attivo" : "Sospeso"}</strong><span>Scadenza: {new Date(link.expiresAt).toLocaleString("it-IT")}</span><span>ID {link.id}</span></div>{!link.revokedAt && <button type="button" className="text-button" disabled={pending} onClick={() => revoke(link.id)}>Revoca</button>}</li>)}</ul>}
  </section>;
}
