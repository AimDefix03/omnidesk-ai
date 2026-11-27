"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function SignOutButton({ stayOnPage = false }: { stayOnPage?: boolean }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function signOut() {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      if (!response.ok) throw new Error("sign out failed");
      if (!stayOnPage) router.replace("/sign-in");
      router.refresh();
    } catch {
      setError("Uscita non riuscita. Riprova.");
    } finally {
      setPending(false);
    }
  }
  return <><button type="button" className="text-button" onClick={signOut} disabled={pending}>{pending ? "Uscita…" : "Esci"}</button>{error && <span className="topbar-error" role="alert">{error}</span>}</>;
}

export function CreateOrganizationForm() {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const data = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/v1/organizations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: String(data.get("name") ?? ""), timeZone: String(data.get("timeZone") ?? "") }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null);
        setError(failure?.code === "pilot_organization_limit"
          ? "L’organizzazione del pilota esiste già. Chiedi al titolare di aggiungerti."
          : "Non è stato possibile creare l’organizzazione. Controlla i dati e riprova.");
        return;
      }
      const result = await response.json();
      router.replace(`/dashboard?org=${encodeURIComponent(result.organization.id)}`);
      router.refresh();
    } catch {
      setError("Connessione non disponibile. Riprova tra poco.");
    } finally {
      setPending(false);
    }
  }
  return (
    <form onSubmit={submit} className="create-org-form">
      <label>Nome organizzazione <input name="name" type="text" required maxLength={120} placeholder="Es. Barberia Centro" /></label>
      <label>Fuso orario IANA <input name="timeZone" type="text" required defaultValue="Europe/Rome" aria-describedby="timezone-hint" /><span id="timezone-hint" className="field-hint">Per esempio Europe/Rome</span></label>
      {error && <p role="alert" className="form-error">{error}</p>}
      <button type="submit" className="button button-primary" disabled={pending}>{pending ? "Creazione…" : "Crea organizzazione"}</button>
    </form>
  );
}
