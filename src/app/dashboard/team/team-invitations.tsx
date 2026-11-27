"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";

type Invitation = {
  id: string; email: string; role: "admin" | "member"; expiresAt: string;
  status: "pending" | "accepted" | "expired" | "revoked";
};

const statusLabel = { pending: "In attesa", accepted: "Accettato", expired: "Scaduto", revoked: "Revocato" } as const;
const base = "/api/v1/organizations/current/invitations";

export function TeamInvitations({ organizationId, invitations, timeZone, page, hasMore }: {
  organizationId: string; invitations: Invitation[]; timeZone: string; page: number; hasMore: boolean;
}) {
  const router = useRouter();
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [link, setLink] = useState<{ id: string; url: string } | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const date = new Intl.DateTimeFormat("it-IT", { dateStyle: "short", timeStyle: "short", timeZone });

  async function change(path: string, payload?: object) {
    if (busy.current) return null;
    busy.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(path, {
        method: payload ? "POST" : "DELETE",
        headers: { "x-organization-id": organizationId, ...(payload && { "content-type": "application/json" }) },
        body: payload ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) {
        setError(data?.code === "invitation_pending" ? "Esiste già un invito in attesa per questa email. Puoi revocarlo e generarne uno nuovo." :
          data?.code === "invalid_invitation" ? "Controlla l’indirizzo email e il ruolo." :
            response.status === 429 ? "Limite temporaneo raggiunto. Riprova più tardi." : "Impossibile aggiornare gli inviti.");
        return null;
      }
      router.refresh();
      return data;
    } catch {
      setError("Connessione interrotta. Controlla lo stato degli inviti prima di riprovare.");
      router.refresh();
      return null;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const result = await change(base, { email: values.get("email"), role: values.get("role") });
    if (!result?.invitation) return;
    const { id, token } = result.invitation as { id: string; token: string };
    setLink({ id, url: `${window.location.origin}/join#${token}` });
    setNotice("Invito creato. Condividi il link con il destinatario.");
    form.reset();
  }

  async function revoke(id: string) {
    if (!await change(`${base}/${id}`)) return;
    if (link?.id === id) setLink(null);
    setNotice("Invito revocato.");
  }

  return <section className="tool-panel" aria-labelledby="team-invites">
    <h2 id="team-invites">Inviti</h2>
    <p className="muted">Il destinatario deve accedere con l’email verificata dell’invito. Il link scade dopo 7 giorni.</p>
    <form className="form-stack catalog-form" onSubmit={create}>
      <label>Email del destinatario<input name="email" type="email" required maxLength={254} /></label>
      <label>Ruolo<select name="role" defaultValue="member"><option value="member">Membro</option><option value="admin">Amministratore</option></select></label>
      <button type="submit" className="button button-primary" disabled={pending}>Crea invito</button>
    </form>
    {error && <p role="alert" className="form-error">{error}</p>}
    {notice && <p role="status" className="form-note">{notice}</p>}
    {link && <div className="form-stack">
      <label>Link di invito<input readOnly value={link.url} onFocus={(event) => event.currentTarget.select()} /></label>
      <button type="button" className="button button-secondary" onClick={async () => {
        try {
          await navigator.clipboard.writeText(link.url);
          setNotice("Link copiato.");
          setError("");
        } catch {
          setError("Seleziona il link e copialo dal campo.");
        }
      }}>Copia link</button>
    </div>}
    {invitations.length > 0 && <ul className="operational-list inventory-list">
      {invitations.map((invite) => <li key={invite.id}>
        <div>
          <strong>{invite.email}</strong>
          <span>{invite.role === "admin" ? "Amministratore" : "Membro"} · {statusLabel[invite.status]}</span>
          {invite.status === "pending" && <span>Scadenza {date.format(new Date(invite.expiresAt))}</span>}
        </div>
        {invite.status === "pending" && <button type="button" className="text-button" disabled={pending}
          aria-label={`Revoca invito per ${invite.email}`} onClick={() => revoke(invite.id)}>Revoca</button>}
      </li>)}
    </ul>}
    {(page > 1 || hasMore) && <nav className="tool-nav inventory-pagination" aria-label="Paginazione inviti">
      {page > 1 && <Link href={`/dashboard/team?org=${organizationId}&page=${page - 1}`}>Pagina precedente</Link>}
      <span>Pagina {page}</span>
      {hasMore && <Link href={`/dashboard/team?org=${organizationId}&page=${page + 1}`}>Pagina successiva</Link>}
    </nav>}
  </section>;
}
