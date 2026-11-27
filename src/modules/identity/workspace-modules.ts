export const workspaceModuleKeys = ["booking", "inventory", "knowledge", "assistant"] as const;
export type WorkspaceModule = (typeof workspaceModuleKeys)[number];

export const workspaceModuleLabel: Record<WorkspaceModule, string> = {
  booking: "Booking",
  inventory: "Inventario",
  knowledge: "Informazioni aziendali",
  assistant: "Assistente AI",
};
