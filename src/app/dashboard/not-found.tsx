import Link from "next/link";

export default function DashboardNotFound() {
  return (
    <main className="state-page">
      <div className="state-card">
        <p className="eyebrow">Organizzazione non disponibile</p>
        <h1>Non troviamo questo workspace.</h1>
        <p>Potrebbe non esistere o il tuo account potrebbe non avere accesso.</p>
        <Link className="button button-primary" href="/dashboard">Torna alle tue organizzazioni</Link>
      </div>
    </main>
  );
}
