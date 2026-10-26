import Link from "next/link";

export default function HomePage() {
  return (
    <main className="welcome-page">
      <div className="welcome-card">
        <span className="brand-mark" aria-hidden="true">O</span>
        <p className="eyebrow">OmniDesk AI</p>
        <h1>Uno spazio chiaro per il tuo lavoro.</h1>
        <p className="lead">La foundation della piattaforma è pronta. Accedi per vedere le tue organizzazioni e lo stato dei moduli.</p>
        <Link className="button button-primary" href="/dashboard">Vai alla dashboard</Link>
      </div>
    </main>
  );
}
