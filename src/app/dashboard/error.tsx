"use client";

export default function DashboardError({ reset }: { reset: () => void }) {
  return (
    <main className="state-page">
      <div className="state-card" role="alert">
        <p className="eyebrow">Dashboard</p>
        <h1>Non riusciamo a caricare i dati.</h1>
        <p>Riprova tra poco. Se il problema continua, verifica la connessione al database locale.</p>
        <button className="button button-primary" type="button" onClick={reset}>Riprova</button>
      </div>
    </main>
  );
}
