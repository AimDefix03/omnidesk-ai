import Link from "next/link";
import { notFound } from "next/navigation";

import { ApiError } from "@/modules/identity/http";
import { inventoryPage, listInventoryProducts, listInventoryVariants } from "@/modules/inventory/catalog";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";
import { InventoryForm } from "./inventory-form";

export const metadata = { title: "Inventario · OmniDesk AI" };

type Query = { org?: string | string[]; product?: string | string[]; page?: string | string[] };

export default async function InventoryPage({ searchParams }: { searchParams: Promise<Query> }) {
  const { actor, userName } = await loadWorkspace(searchParams, "inventory");
  const query = await searchParams;
  if (Array.isArray(query.product) || Array.isArray(query.page)) notFound();

  const organizationId = actor.organizationId;
  const root = `/dashboard/inventory?org=${organizationId}`;
  const dashboard = `/dashboard?org=${organizationId}`;
  const api = "/api/v1/inventory";
  const productId = query.product;
  const canEdit = actor.role === "owner" || actor.role === "admin";
  const page = checkedPage(query.page);
  const detail = productId === undefined ? null : await listInventoryVariants(actor, productId, page).catch(mapNotFound);
  const listing = detail ? null : await listInventoryProducts(actor, page);
  const currentUrl = detail ? `${root}&product=${detail.product.id}` : root;
  const hasMore = detail?.hasMore ?? listing?.hasMore ?? false;

  return <div className="workspace-tool-page">
    <header className="topbar"><Link className="topbar-brand" href={dashboard}>OmniDesk AI</Link>
      <div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div>
    </header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace">
        <Link href={dashboard}>← Panoramica</Link>
        {detail && <Link href={root}>Tutti i prodotti</Link>}
        {actor.organization.enabledModules.includes("assistant") && <Link href={`/dashboard/ai?org=${organizationId}`}>Assistente</Link>}
      </nav>
      <div className="page-heading inventory-heading">
        <p className="eyebrow">{actor.organization.name}</p>
        <h1>{detail?.product.name ?? "Inventario"}</h1>
      </div>
      {listing && <section className="tool-panel" aria-labelledby="inventory-products">
        <div className="section-heading inventory-heading">
          <h2 id="inventory-products">Prodotti</h2>
          {canEdit && <a className="button button-secondary" href={`${api}/export?org=${organizationId}`}>Scarica CSV</a>}
        </div>
        {listing.products.length ? <ul className="catalog-list inventory-list">{listing.products.map((product) =>
          <li key={product.id}><Link href={`${root}&product=${product.id}`}>{product.name}</Link></li>,
        )}</ul> : <p className="muted">{page === 1 ? "Nessun prodotto nel catalogo." : "Nessun prodotto in questa pagina."}</p>}
        {canEdit && <InventoryForm kind="product" organizationId={organizationId} endpoint={`${api}/products`} />}
      </section>}
      {detail && <section className="tool-panel" aria-labelledby="inventory-variants">
        <h2 id="inventory-variants">Varianti e giacenze</h2>
        {canEdit && <details className="inventory-details"><summary>Rinomina prodotto</summary>
          <InventoryForm kind="product" organizationId={organizationId} endpoint={`${api}/products/${detail.product.id}`} name={detail.product.name} />
        </details>}
        {detail.variants.length ? <ul className="inventory-variants">{detail.variants.map((variant) =>
          <li key={variant.id} className="inventory-variant">
            <div className="section-heading inventory-heading">
              <h3>{variant.name}</h3><p>SKU {variant.sku} · <strong>{variant.quantity} in giacenza</strong></p>
            </div>
            {canEdit && <div className="catalog-fields">
              <details className="inventory-details"><summary>Registra carico o scarico</summary>
                <p className="muted">Usa un numero positivo per il carico o negativo per lo scarico.</p>
                <InventoryForm key={actor.userId} kind="movement" actorId={actor.userId} variantName={variant.name}
                  organizationId={organizationId} endpoint={`${api}/variants/${variant.id}/movements`} />
              </details>
              <details className="inventory-details"><summary>Modifica variante</summary>
                <InventoryForm kind="variant" organizationId={organizationId} endpoint={`${api}/variants/${variant.id}`} name={variant.name} sku={variant.sku} />
              </details>
            </div>}
          </li>,
        )}</ul> : <p className="muted">{page === 1 ? "Nessuna variante per questo prodotto." : "Nessuna variante in questa pagina."}</p>}
        {canEdit && <InventoryForm kind="variant" organizationId={organizationId} endpoint={`${api}/products/${detail.product.id}/variants`} />}
      </section>}
      {(page > 1 || hasMore) && <nav className="tool-nav inventory-pagination" aria-label="Paginazione inventario">
        {page > 1 && <Link href={`${currentUrl}&page=${page - 1}`}>Pagina precedente</Link>}
        <span>Pagina {page}</span>
        {hasMore && <Link href={`${currentUrl}&page=${page + 1}`}>Pagina successiva</Link>}
      </nav>}
    </main>
  </div>;
}

function checkedPage(page?: string) {
  try {
    return inventoryPage(page ?? null);
  } catch (error) {
    return mapNotFound(error);
  }
}

function mapNotFound(error: unknown): never {
  if (error instanceof ApiError && (error.status === 400 || error.status === 404)) notFound();
  throw error;
}
