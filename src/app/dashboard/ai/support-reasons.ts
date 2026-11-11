import type { HelpReason } from "@/modules/ai/audit";

export type DisplayHelpReason = HelpReason | "previous_request";

export const helpReasonLabels: Record<DisplayHelpReason, string> = {
  missing_information: "Informazioni mancanti",
  unknown_service: "Servizio non trovato",
  no_available_slots: "Nessuno slot disponibile",
  empty_catalog: "Catalogo vuoto",
  previous_request: "Richiesta precedente",
};
