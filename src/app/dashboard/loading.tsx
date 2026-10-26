export default function DashboardLoading() {
  return (
    <main className="loading-page" role="status" aria-live="polite">
      <span className="brand-mark" aria-hidden="true">O</span>
      <p>Caricamento della dashboard…</p>
      <div className="loading-skeleton" aria-hidden="true" />
      <div className="loading-skeleton loading-skeleton-short" aria-hidden="true" />
    </main>
  );
}
