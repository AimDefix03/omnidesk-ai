import { headers } from "next/headers";

import { getAuth, signUpEnabled } from "@/modules/identity/auth";

import { SignOutButton } from "../dashboard/dashboard-actions";
import { SignInForm } from "../sign-in/sign-in-form";
import { JoinInvitation } from "./join-invitation";

export const metadata = { title: "Invito al team · OmniDesk AI", robots: { index: false, follow: false } };

export default async function JoinPage() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  return <main className="auth-page">
    <div className="auth-intro">
      <span className="brand-mark" aria-hidden="true">O</span>
      <h1>Invito al team</h1>
      <p>Accedi con l’indirizzo email verificato a cui è destinato l’invito.</p>
    </div>
    {session?.user ? <section className="auth-card" aria-labelledby="join-title">
      <h2 id="join-title">Accetta l’invito</h2>
      <p className="muted">Account attivo · {session.user.email}</p>
      <JoinInvitation />
      <SignOutButton stayOnPage />
    </section> : <SignInForm allowSignUp={signUpEnabled()} forInvitation />}
  </main>;
}
