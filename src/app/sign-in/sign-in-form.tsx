"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

type AuthFailure = { code?: string; message?: string } | null;

function failureMessage(mode: "sign-in" | "sign-up", status: number, failure: AuthFailure): string {
  if (status === 429) return "Troppi tentativi ravvicinati. Attendi qualche minuto e riprova.";
  if (mode === "sign-in" && failure?.code === "EMAIL_NOT_VERIFIED") {
    return "Verifica la tua email prima di accedere. Se il link non arriva, controlla lo spam e riprova più tardi.";
  }
  if (failure?.code === "VALIDATION_ERROR" && /email/i.test(failure.message ?? "")) {
    return "Inserisci un indirizzo email completo, per esempio nome@dominio.it.";
  }
  if (mode === "sign-in") return "Email o password non validi.";
  if (failure?.code === "PASSWORD_TOO_SHORT") return "La password deve contenere almeno 8 caratteri.";
  if (failure?.code === "PASSWORD_TOO_LONG") return "La password non può superare 128 caratteri.";
  if (status === 422) return "Impossibile creare l’account. Se hai già usato questa email, scegli Accedi.";
  return "Non è stato possibile creare l’account. Controlla i dati inseriti.";
}

export function SignInForm({ allowSignUp, forInvitation = false }: { allowSignUp: boolean; forInvitation?: boolean }) {
  const router = useRouter();
  const [selectedMode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const mode = allowSignUp ? selectedMode : "sign-in";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    setNotice("");
    const data = new FormData(event.currentTarget);
    const email = String(data.get("email") ?? "").trim();
    const password = String(data.get("password") ?? "");
    const name = String(data.get("name") ?? "").trim();
    try {
      const response = await fetch(`/api/auth/${mode === "sign-in" ? "sign-in" : "sign-up"}/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(mode === "sign-in" ? { email, password } : { email, password, name }),
      });
      if (!response.ok) {
        const failure = await response.json().catch(() => null) as AuthFailure;
        setError(failureMessage(mode, response.status, failure));
        return;
      }
      if (mode === "sign-up") {
        const result = await response.json() as { token?: string | null };
        if (result.token === null) {
          setNotice("Account creato. Controlla la tua email e apri il link di verifica; poi torna qui per accedere.");
          setMode("sign-in");
          return;
        }
      }
      if (!forInvitation) router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("Connessione non disponibile. Riprova tra poco.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="auth-card" aria-labelledby="auth-title">
      {allowSignUp && <div className="auth-mode" role="group" aria-label="Tipo di accesso">
        <button type="button" className={mode === "sign-in" ? "auth-mode-active" : ""} aria-pressed={mode === "sign-in"} onClick={() => { setMode("sign-in"); setError(""); setNotice(""); }}>Accedi</button>
        <button type="button" className={mode === "sign-up" ? "auth-mode-active" : ""} aria-pressed={mode === "sign-up"} onClick={() => { setMode("sign-up"); setError(""); setNotice(""); }}>Crea account</button>
      </div>}
      <h2 id="auth-title">{mode === "sign-in" ? "Bentornato" : "Inizia da qui"}</h2>
      <p className="muted">{mode === "sign-in" ? "Usa le credenziali del tuo account." :
        forInvitation ? "Registrati con l’indirizzo email a cui è destinato l’invito." : "Crea un account per configurare la prima organizzazione."}</p>
      <form onSubmit={submit} className="form-stack">
        {mode === "sign-up" && <label>Nome <input name="name" type="text" autoComplete="name" required maxLength={120} /></label>}
        <label>Email <input name="email" type="email" autoComplete="email" required />{mode === "sign-up" && <span className="field-hint">Usa un indirizzo completo, per esempio nome@dominio.it.</span>}</label>
        <label>Password <input name="password" type="password" autoComplete={mode === "sign-in" ? "current-password" : "new-password"} minLength={8} maxLength={128} required />{mode === "sign-up" && <span className="field-hint">Da 8 a 128 caratteri.</span>}</label>
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
        <button className="button button-primary button-wide" type="submit" disabled={pending}>
          {pending ? "Attendi…" : mode === "sign-in" ? forInvitation ? "Accedi per accettare" : "Accedi alla dashboard" : "Crea account"}
        </button>
      </form>
      <p className="auth-note">{allowSignUp
        ? "Accesso in fase di sviluppo. La consegna email reale e gli inviti saranno verificati prima dell’uso pubblico."
        : "Le registrazioni sono chiuse. Per richiedere l’accesso, contatta chi gestisce l’organizzazione."}</p>
    </section>
  );
}
