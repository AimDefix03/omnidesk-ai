"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";

type EditableMember = { id: string; name: string; role: "admin" | "member"; version: number };

export function MemberAccessActions({ organizationId, member }: { organizationId: string; member: EditableMember }) {
  const router = useRouter();
  const busy = useRef(false);
  const [role, setRole] = useState(member.role);
  const [version, setVersion] = useState(member.version);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  async function change(action: "change_role" | "revoke") {
    if (busy.current) return;
    if (action === "revoke" && !window.confirm(`Revocare l’accesso di ${member.name} a questa organizzazione?`)) return;
    busy.current = true;
    setPending(true);
    setSaved(false);
    setError("");
    try {
      const response = await fetch(`/api/v1/organizations/current/memberships/${member.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-organization-id": organizationId },
        body: JSON.stringify({ action, expectedVersion: version, ...(action === "change_role" && { role }) }),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.membership) {
        setError(response.status === 409 ? "L’accesso è cambiato. Ricarica la pagina prima di riprovare." :
          response.status === 429 ? "Limite temporaneo raggiunto. Riprova più tardi." : "Impossibile aggiornare l’accesso.");
        return;
      }
      setVersion(result.membership.version);
      setSaved(true);
      router.refresh();
    } catch {
      setError("Connessione interrotta. Verifica lo stato dell’accesso prima di riprovare.");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void change("change_role");
  }

  return <form onSubmit={save} className="form-stack catalog-form">
    <label>Ruolo
      <select value={role} disabled={pending} onChange={(event) => {
        setRole(event.target.value === "admin" ? "admin" : "member");
        setSaved(false);
      }}>
        <option value="member">Membro</option><option value="admin">Amministratore</option>
      </select>
    </label>
    <div className="select-row">
      <button className="button button-secondary" type="submit" disabled={pending || role === member.role}>Salva ruolo</button>
      <button className="button button-secondary" type="button" disabled={pending} onClick={() => change("revoke")}>Revoca accesso</button>
    </div>
    {pending && <p role="status">Aggiornamento in corso…</p>}
    {saved && <p className="form-note" role="status">Accesso aggiornato.</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </form>;
}
