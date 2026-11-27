"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";

import type { WorkspaceSettings } from "@/modules/identity/workspace-settings";
import { workspaceModuleKeys, workspaceModuleLabel, type WorkspaceModule } from "@/modules/identity/workspace-modules";

const conflicts = new Set(["workspace_settings_conflict", "workspace_time_zone_locked"]);
const errors: Record<string, string> = {
  workspace_settings_conflict: "Le impostazioni sono cambiate. Ricaricale prima di salvare.",
  workspace_time_zone_locked: "Booking è stato configurato durante la modifica. Ricarica per aggiornare il modulo.",
  invalid_workspace_time_zone: "Inserisci un fuso orario IANA valido, per esempio Europe/Rome.",
  invalid_workspace_settings: "Controlla il nome e il fuso orario.",
  invalid_workspace_modules: "Controlla i moduli selezionati.",
  app_user_rate_limited: "Hai raggiunto il limite temporaneo di modifiche. Riprova più tardi.",
};

export function WorkspaceSettingsForm({ organizationId, initialSettings }: { organizationId: string; initialSettings: WorkspaceSettings }) {
  const router = useRouter();
  const busy = useRef(false);
  const [settings, setSettings] = useState(initialSettings);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setSaved(false);
    setError(undefined);
    try {
      const response = await fetch("/api/v1/organizations/current/settings", {
        method: "PATCH",
        headers: { "x-organization-id": organizationId, "content-type": "application/json" },
        body: JSON.stringify({
          name: settings.name, timeZone: settings.timeZone, expectedVersion: settings.version, enabledModules: settings.enabledModules,
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.settings) {
        setError(data?.code ?? "save_failed");
        return;
      }
      setSettings(data.settings);
      setSaved(true);
      router.refresh();
    } catch {
      setError("connection_failed");
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function changeModule(module: WorkspaceModule, enabled: boolean) {
    setSettings({ ...settings, enabledModules: enabled ? [...settings.enabledModules, module] : settings.enabledModules.filter((key) => key !== module) });
    setSaved(false);
  }

  return <form className="form-stack inventory-form" onSubmit={save}>
    <label>Nome organizzazione
      <input name="name" required maxLength={120} value={settings.name} readOnly={pending}
        onChange={(event) => { setSettings({ ...settings, name: event.target.value }); setSaved(false); }} />
    </label>
    <div>
      <label>Fuso orario IANA
        <input name="timeZone" required maxLength={100} value={settings.timeZone}
          readOnly={pending || settings.timeZoneLocked} aria-describedby="workspace-time-zone-hint"
          onChange={(event) => { setSettings({ ...settings, timeZone: event.target.value }); setSaved(false); }} />
      </label>
      <p className="field-hint" id="workspace-time-zone-hint">{settings.timeZoneLocked
        ? "Il fuso è bloccato per mantenere coerenti orari e storico delle prenotazioni."
        : "Per esempio Europe/Rome. Il fuso si blocca con il primo servizio o membro dello staff di Booking."}</p>
    </div>
    <fieldset className="workspace-module-settings" disabled={pending}>
      <legend>Moduli</legend>
      {workspaceModuleKeys.map((module) => <label className="checkbox-label" key={module}>
        <input type="checkbox" name="enabledModules" value={module} checked={settings.enabledModules.includes(module)}
          onChange={(event) => changeModule(module, event.target.checked)} />
        {workspaceModuleLabel[module]}
      </label>)}
      <p className="field-hint">I dati restano disponibili quando riattivi un modulo. Sospendere Booking sospende anche i link cliente validi.</p>
    </fieldset>
    <button type="submit" className="button button-primary" disabled={pending || Boolean(error && conflicts.has(error))}>
      {pending ? "Salvataggio…" : "Salva impostazioni"}
    </button>
    {error && <p role="alert" className="form-error">{errors[error] ?? "Impossibile confermare il salvataggio. Riprova."}</p>}
    {error && conflicts.has(error) && <button type="button" className="button button-secondary"
      onClick={() => window.location.reload()}>Ricarica impostazioni</button>}
    {saved && <p role="status" className="form-note">Impostazioni salvate.</p>}
  </form>;
}
