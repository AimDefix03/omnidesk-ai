import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { getAuth, signUpEnabled } from "@/modules/identity/auth";

import { SignInForm } from "./sign-in-form";

export const metadata = { title: "Accedi · OmniDesk AI" };

export default async function SignInPage() {
  const requestHeaders = await headers();
  const session = await getAuth().api.getSession({ headers: requestHeaders });
  if (session?.user) redirect("/dashboard");

  return (
    <main className="auth-page">
      <div className="auth-intro">
        <span className="brand-mark" aria-hidden="true">O</span>
        <p className="eyebrow">OmniDesk AI</p>
        <h1>Il tuo spazio operativo, senza rumore.</h1>
        <p>Accedi per gestire le organizzazioni di cui fai parte. Vedrai soltanto dati verificati dal server.</p>
      </div>
      <SignInForm allowSignUp={signUpEnabled()} />
    </main>
  );
}
