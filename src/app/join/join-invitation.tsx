"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";

export function JoinInvitation() {
  const router = useRouter();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function accept() {
    if (submitting.current) return;
    const token = window.location.hash.slice(1);
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      setError("Apri il link di invito completo ricevuto dal titolare.");
      return;
    }
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/v1/organizations/invitations/accept", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || typeof result?.organizationId !== "string") {
        setError(result?.code === "invitation_email_unverified" ? "Verifica la tua email, poi riprova con lo stesso link." :
          response.status === 404 ? "Invito non disponibile. Controlla l’account attivo e chiedi al titolare se l’invito è ancora valido." :
            response.status === 429 ? "Attendi qualche minuto e riprova." : "Impossibile confermare l’invito. Riprova con lo stesso link.");
        return;
      }
      router.replace(`/dashboard?org=${encodeURIComponent(result.organizationId)}`);
    } catch {
      setError("Connessione interrotta. Riprova con lo stesso link.");
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  return <div className="form-stack">
    <button type="button" className="button button-primary button-wide" disabled={pending} onClick={accept}>
      {pending ? "Conferma in corso…" : "Entra nell’organizzazione"}
    </button>
    {error && <p className="form-error" role="alert">{error}</p>}
  </div>;
}
