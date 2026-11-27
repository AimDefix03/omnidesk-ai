import Link from "next/link";
import { notFound } from "next/navigation";

import { listInvitations, parseInvitationPage } from "@/modules/identity/invitations";
import { listTeam } from "@/modules/identity/organizations";

import { SignOutButton } from "../dashboard-actions";
import { loadWorkspace } from "../workspace";
import { TeamInvitations } from "./team-invitations";
import { MemberAccessActions } from "./member-access-actions";

export const metadata = { title: "Team · OmniDesk AI" };

const roleLabel = { owner: "Titolare", admin: "Amministratore", member: "Membro" } as const;

type TeamQuery = { org?: string | string[]; page?: string | string[] };

export default async function TeamPage({ searchParams }: { searchParams: Promise<TeamQuery> }) {
  const { actor, userName } = await loadWorkspace(searchParams);
  if (actor.role === "member") notFound();
  const query = await searchParams;
  const page = invitationPage(query.page);
  const [team, listing] = await Promise.all([
    listTeam(actor), actor.role === "owner" ? listInvitations(actor, page) : null,
  ]);
  const home = `/dashboard?org=${actor.organizationId}`;
  return <div className="workspace-tool-page">
    <header className="topbar">
      <Link className="topbar-brand" href={home}>OmniDesk AI</Link>
      <div className="topbar-user"><span className="user-name">{userName}</span><SignOutButton /></div>
    </header>
    <main className="dashboard-content">
      <nav className="tool-nav" aria-label="Workspace"><Link href={home}>← Panoramica</Link></nav>
      <div className="page-heading"><p className="eyebrow">{actor.organization.name}</p><h1>Team</h1></div>
      <div className="booking-catalog">
        <section className="tool-panel" aria-labelledby="team-roster">
          <h2 id="team-roster">Membri</h2>
          {team.length > 0 ? <ul className="inventory-variants">
            {team.map((member) => <li key={member.id} className="inventory-variant">
              <div className="section-heading inventory-heading">
                <strong>{member.name}</strong>
                <span>{member.active ? roleLabel[member.role] : "Accesso revocato"}</span>
              </div>
              {actor.role === "owner" && member.active && member.role !== "owner" &&
                <MemberAccessActions organizationId={actor.organizationId} member={{ ...member, role: member.role }} />}
            </li>)}
          </ul> : <p className="muted">Nessun membro da mostrare.</p>}
        </section>
        {listing && <TeamInvitations key={actor.organizationId} organizationId={actor.organizationId}
          timeZone={actor.organization.timeZone} page={page} {...listing} />}
      </div>
    </main>
  </div>;
}

function invitationPage(value: TeamQuery["page"]): number {
  if (Array.isArray(value)) notFound();
  try {
    return parseInvitationPage(value ?? null);
  } catch {
    notFound();
  }
}
