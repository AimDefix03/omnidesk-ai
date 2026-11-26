"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useSyncExternalStore, type FormEvent } from "react";

const pendingMovementEvent = "omnidesk:inventory-movement";
const maxDelta = 1_000_000_000;
type Movement = { delta: number; operationId: string };

function subscribeToPendingMovements(onChange: () => void) {
  window.addEventListener(pendingMovementEvent, onChange);
  return () => window.removeEventListener(pendingMovementEvent, onChange);
}

function readPendingMovement(key: string | null): string | null {
  if (!key) return null;
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function parsePendingMovement(value: string | null): Movement | null {
  if (!value) return null;
  try {
    const movement = JSON.parse(value);
    if (Number.isInteger(movement?.delta) && movement.delta !== 0 && Math.abs(movement.delta) <= maxDelta
      && typeof movement.operationId === "string"
      && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(movement.operationId)) {
      return { delta: movement.delta, operationId: movement.operationId };
    }
  } catch {
    return null;
  }
  return null;
}

const errorMessages: Record<string, string> = {
  inventory_sku_conflict: "Questo SKU è già in uso.",
  inventory_quantity_out_of_range: "La variazione porterebbe la giacenza fuori dai limiti consentiti.",
  invalid_inventory_sku: "Usa lettere, numeri, punti, trattini o underscore. Il primo carattere deve essere una lettera o un numero.",
  invalid_inventory_name: "Inserisci un nome da 1 a 120 caratteri.",
  app_user_rate_limited: "Hai raggiunto il limite di modifiche. Riprova più tardi.",
};

type Props = { organizationId: string; endpoint: string } & (
  | { kind: "product"; name?: string }
  | { kind: "variant"; name?: string; sku?: string }
  | { kind: "movement"; variantName: string; actorId: string }
);

export function InventoryForm(props: Props) {
  const router = useRouter();
  const storageKey = props.kind === "movement"
    ? `omnidesk:inventory-movement:${props.actorId}:${props.organizationId}:${props.endpoint}`
    : null;
  const stored = useSyncExternalStore(subscribeToPendingMovements, () => readPendingMovement(storageKey), () => null);
  const [localOperation, setLocalOperation] = useState<Movement | null>(null);
  const operation = localOperation ?? parsePendingMovement(stored);
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [deltaDraft, setDeltaDraft] = useState("");
  const [status, setStatus] = useState<{ error: boolean; text: string }>();

  function rememberMovement(movement: Movement | null) {
    setLocalOperation(movement);
    if (!storageKey) return;
    try {
      if (movement) sessionStorage.setItem(storageKey, JSON.stringify(movement));
      else sessionStorage.removeItem(storageKey);
      window.dispatchEvent(new Event(pendingMovementEvent));
    } catch {
      // Keep the operation in memory when the browser blocks storage.
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const method = props.kind !== "movement" && props.name !== undefined ? "PATCH" : "POST";
    const retrying = props.kind === "movement" && operation !== null;
    let body: object;
    let submittedMovement: Movement | undefined;
    if (props.kind === "movement") {
      const delta = operation?.delta ?? Number(data.get("delta"));
      if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > maxDelta) {
        setStatus({ error: true, text: "Inserisci una variazione intera diversa da zero." });
        return;
      }
      submittedMovement = operation ?? { delta, operationId: crypto.randomUUID() };
      rememberMovement(submittedMovement);
      body = submittedMovement;
    } else {
      body = props.kind === "variant" ? { name: data.get("name"), sku: data.get("sku") } : { name: data.get("name") };
    }
    submitting.current = true;
    setPending(true);
    setStatus(undefined);
    try {
      const response = await fetch(props.endpoint, {
        method,
        headers: { "content-type": "application/json", "x-organization-id": props.organizationId },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const result = await response.json().catch(() => null);
      if (!response.ok) {
        const confirmed = result?.code === "inventory_quantity_out_of_range" || result?.code === "inventory_operation_conflict";
        if (props.kind === "movement" && (response.status >= 500 || response.status === 408 || retrying && !confirmed)) {
          setStatus({ error: true, text: "Conferma non ricevuta. Riprova la stessa variazione." });
          return;
        }
        if (props.kind === "movement") rememberMovement(null);
        setStatus({ error: true, text: errorMessages[result?.code] ?? "Modifica non riuscita. Controlla i dati e riprova." });
        return;
      }
      if (!result || submittedMovement && (result.movement?.operationId !== submittedMovement.operationId
        || result.movement?.delta !== submittedMovement.delta)) {
        throw new Error("Incomplete inventory response");
      }
      if (props.kind === "movement") {
        rememberMovement(null);
        setDeltaDraft("");
      }
      if (method === "POST") form.reset();
      setStatus({ error: false, text: props.kind === "movement" ? "Movimento registrato." : "Modifica salvata." });
      router.refresh();
    } catch {
      setStatus({ error: true, text: props.kind === "movement"
        ? "Connessione interrotta. Riprova la stessa variazione."
        : "Connessione interrotta. Verifica il catalogo prima di riprovare." });
    } finally {
      submitting.current = false;
      setPending(false);
    }
  }

  const button = props.kind === "movement" ? "Registra movimento" :
    props.name !== undefined ? "Salva modifiche" : props.kind === "variant" ? "Aggiungi variante" : "Aggiungi prodotto";

  return <form className="form-stack inventory-form" onSubmit={submit}>
    {props.kind === "movement" ? <label>Variazione per {props.variantName}
      <input type="number" name="delta" required min={-maxDelta} max={maxDelta} step={1}
        value={operation?.delta ?? deltaDraft} onChange={(event) => setDeltaDraft(event.target.value)} readOnly={operation !== null || pending} />
    </label> : <div className={props.kind === "variant" ? "catalog-fields" : undefined}>
      <label>{props.kind === "variant" ? "Nome variante" : "Nome prodotto"}
        <input name="name" defaultValue={props.name} required maxLength={120} />
      </label>
      {props.kind === "variant" && <label>SKU<input name="sku" defaultValue={props.sku} required maxLength={64}
        autoCapitalize="characters" spellCheck={false} /></label>}
    </div>}
    <button className="button button-secondary" disabled={pending}>
      {pending ? "Salvataggio…" : operation ? "Riprova la stessa variazione" : button}
    </button>
    {operation && !pending && !status && <p role="status">Variazione in attesa di conferma.</p>}
    {status && <p className={status.error ? "form-error" : undefined} role={status.error ? "alert" : "status"}>{status.text}</p>}
  </form>;
}
