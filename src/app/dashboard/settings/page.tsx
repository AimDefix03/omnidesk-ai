import Link from "next/link";
import { notFound } from "next/navigation";

import { readWorkspaceSettings } from "@/modules/identity/workspace-settings";
import { workspaceModuleKeys, workspaceModuleLabel } from "@/modules/identity/workspace-modules";
import { listPublicLinks } from "@/modules/booking/public-links";

import { SignOutButton } from "../dashboard-actions";
import { PublicLinkActions } from "../booking/appointments/public-link-actions";
import { loadWorkspace } from "../workspace";
import { WorkspaceSettingsForm } from "./workspace-settings-form";

export const metadata = { title: "Impostazioni workspace · OmniDesk AI" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ org?: string | string[] }> }) {
  const { actor, userName } = await loadWorkspace(searchParams);
  if (actor.role === "member") notFound();
  const settings = await readWorkspaceSettings(actor);
  const pausedLinks = settings.enabledModules.includes("booking") ? null : await listPublicLinks(actor);
  const home = `/dashboard?org=${actor.organizationId}`;
  return <div className="workspace-tool-page">
    <header className="topbar">
      <Link className="topbar-brand" href={home}>OmniDesk AI</Link>
      <div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div>
    </header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={home}>← Panoramica</Link></nav>
      <div className="page-heading"><p className="eyebrow">{settings.name}</p><h1>Impostazioni workspace</h1></div>
      <section className="tool-panel" aria-labelledby="organization-settings">
        <h2 id="organization-settings">Organizzazione</h2>
        {actor.role === "owner" ? <WorkspaceSettingsForm key={actor.organizationId}
          organizationId={actor.organizationId} initialSettings={settings} /> : <>
          <dl className="form-stack">
            <div><dt>Nome organizzazione</dt><dd>{settings.name}</dd></div>
            <div><dt>Fuso orario IANA</dt><dd>{settings.timeZone}</dd></div>
          </dl>
          <p className="muted">Il titolare gestisce queste impostazioni.</p>
          <h3>Moduli</h3>
          <ul className="catalog-list">
            {workspaceModuleKeys.map((module) => <li key={module}><strong>{workspaceModuleLabel[module]}</strong>
              <span>{settings.enabledModules.includes(module) ? "Attivo" : "Sospeso"}</span></li>)}
          </ul>
        </>}
      </section>
      {pausedLinks && <PublicLinkActions key={actor.organizationId} organizationId={actor.organizationId}
        links={pausedLinks} enabled={false} allowCreate={false} />}
    </main>
  </div>;
}
