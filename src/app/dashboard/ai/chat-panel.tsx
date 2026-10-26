"use client";

import { useState, type FormEvent } from "react";

type ChatResult = { answer: string; sources: { id: string; title: string; revision: number }[]; requestId: string };

export function ChatPanel({ organizationId, publishedCount }: { organizationId: string; publishedCount: number }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ChatResult | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPending(true);
    setError("");
    setResult(null);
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
  return <div className="chat-layout">
    <section className="tool-panel" aria-labelledby="ask-title"><h2 id="ask-title">Fai una domanda</h2><p className="muted">{publishedCount} {publishedCount === 1 ? "fonte pubblicata" : "fonti pubblicate"} disponibili. Nessun dato viene inventato se manca una fonte pertinente.</p>
      <form className="form-stack knowledge-form" onSubmit={submit}><label>Domanda <textarea name="question" rows={4} maxLength={1000} required placeholder="Per esempio: Quali sono gli orari di apertura?" /></label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="button button-primary" type="submit" disabled={pending || publishedCount === 0}>{pending ? "Sto cercando nelle fonti…" : "Chiedi all’assistente"}</button>
      </form>
    </section>
    <section className="tool-panel chat-result" aria-label="Risposta" aria-live="polite">{result ? <><p className="section-kicker">Risposta</p><p className="answer-text">{result.answer}</p><h3>Fonti consultate</h3>{result.sources.length ? <ol>{result.sources.map((source) => <li key={source.id}>{source.title} · revisione {source.revision}</li>)}</ol> : <p className="muted">Nessuna fonte pertinente.</p>}<p className="request-reference">Riferimento richiesta: {result.requestId}</p></> : <div className="chat-placeholder"><span className="empty-glyph" aria-hidden="true">✦</span><p>La risposta e le fonti appariranno qui.</p></div>}</section>
  </div>;
}
