"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

export function SignInForm() {
  const router = useRouter();
  const [mode, setMode] = useState<"sign-in" | "sign-up">("sign-in");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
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
        setError(mode === "sign-in" ? "Email o password non validi." : "Non è stato possibile creare l’account. Controlla i dati inseriti.");
        return;
      }
      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("Connessione non disponibile. Riprova tra poco.");
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="auth-card" aria-labelledby="auth-title">
      <div className="auth-mode" role="group" aria-label="Tipo di accesso">
        <button type="button" className={mode === "sign-in" ? "auth-mode-active" : ""} aria-pressed={mode === "sign-in"} onClick={() => { setMode("sign-in"); setError(""); }}>Accedi</button>
        <button type="button" className={mode === "sign-up" ? "auth-mode-active" : ""} aria-pressed={mode === "sign-up"} onClick={() => { setMode("sign-up"); setError(""); }}>Crea account</button>
      </div>
      <h2 id="auth-title">{mode === "sign-in" ? "Bentornato" : "Inizia da qui"}</h2>
      <p className="muted">{mode === "sign-in" ? "Usa le credenziali del tuo account." : "Crea un account per configurare la prima organizzazione."}</p>
      <form onSubmit={submit} className="form-stack">
        {mode === "sign-up" && <label>Nome <input name="name" type="text" autoComplete="name" required maxLength={120} /></label>}
        <label>Email <input name="email" type="email" autoComplete="email" required /></label>
        <label>Password <input name="password" type="password" autoComplete={mode === "sign-in" ? "current-password" : "new-password"} minLength={8} required /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button button-primary button-wide" type="submit" disabled={pending}>
          {pending ? "Attendi…" : mode === "sign-in" ? "Accedi alla dashboard" : "Crea account"}
        </button>
      </form>
      <p className="auth-note">Accesso in fase di sviluppo. La verifica email e gli inviti saranno aggiunti prima dell’uso pubblico.</p>
    </section>
  );
}
