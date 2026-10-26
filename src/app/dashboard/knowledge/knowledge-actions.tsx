"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function CreateKnowledgeForm({ organizationId }: { organizationId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    const form = event.currentTarget;
    const data = new FormData(form);
    try {
      const response = await fetch("/api/v1/knowledge", {
        method: "POST",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ title: data.get("title"), body: data.get("body") }),
      });
      if (!response.ok) throw new Error("creation failed");
      form.reset();
      router.refresh();
    } catch {
      setError("Impossibile salvare la fonte. Controlla i campi e riprova.");
    } finally {
      setPending(false);
    }
  }
  return <form className="form-stack knowledge-form" onSubmit={submit}>
    <label>Titolo <input name="title" maxLength={120} required placeholder="Per esempio: Orari di apertura" /></label>
    <label>Informazioni verificate <textarea name="body" maxLength={5000} required rows={6} placeholder="Scrivi i fatti approvati dall’organizzazione." /></label>
    {error && <p className="form-error" role="alert">{error}</p>}
    <button className="button button-primary" type="submit" disabled={pending}>{pending ? "Salvataggio…" : "Salva bozza"}</button>
  </form>;
}

export function StatusButton({ organizationId, id, status }: { organizationId: string; id: string; status: "draft" | "published" }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const nextStatus = status === "draft" ? "published" : "draft";
  async function change() {
    setPending(true);
    setError("");
    try {
      const response = await fetch(`/api/v1/knowledge/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ status: nextStatus }),
      });
      if (!response.ok) throw new Error("status change failed");
      router.refresh();
    } catch {
      setError("Modifica non riuscita. Riprova.");
    } finally {
      setPending(false);
    }
  }
  return <div className="knowledge-action"><button type="button" className="button button-secondary" disabled={pending} onClick={change}>{pending ? "Attendi…" : status === "draft" ? "Pubblica" : "Ritira"}</button>{error && <span className="form-error" role="alert">{error}</span>}</div>;
}
