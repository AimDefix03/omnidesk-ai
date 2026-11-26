import { ApiError } from "@/modules/identity/http";

type ResponseItem = {
  type?: string;
  name?: string;
  call_id?: string;
  arguments?: string;
  content?: { type?: string; text?: string }[];
};

export type ProviderResponse = {
  output?: ResponseItem[];
  usage?: { input_tokens?: number; output_tokens?: number };
};

const maxResponseBytes = 256 * 1024;

async function readProviderResponse(response: Response): Promise<ProviderResponse> {
  if (!response.body) throw new ApiError(502, "ai_invalid_response", "AI provider returned an invalid response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ApiError(502, "ai_response_too_large", "AI provider response exceeded the size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(503, "ai_provider_unavailable", "AI provider is unavailable");
  } finally {
    reader.releaseLock();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(502, "ai_invalid_response", "AI provider returned an invalid response");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(502, "ai_invalid_response", "AI provider returned an invalid response");
  }
  const output = (parsed as Record<string, unknown>).output;
  if (!Array.isArray(output) || output.length > 32 || output.some((item) => !item || typeof item !== "object" || Array.isArray(item))) {
    throw new ApiError(502, "ai_invalid_response", "AI provider returned an invalid response");
  }
  return parsed as ProviderResponse;
}

export function configuredModel(): string {
  return process.env.OPENAI_MODEL || "gpt-6-luna";
}

export async function createResponse(input: Record<string, unknown>): Promise<ProviderResponse> {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new ApiError(503, "ai_not_configured", "AI provider is not configured");
  const baseUrl = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/$/, "");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new ApiError(503, "ai_provider_unavailable", "AI provider is unavailable");
  }
  if (!response.ok) {
    throw new ApiError(503, "ai_provider_unavailable", "AI provider rejected the request");
  }
  return readProviderResponse(response);
}

type ReadCall =
  | { callId: string; name: "lookup_business_info" | "list_services" | "clarify_booking_request"; args: Record<string, never> }
  | { callId: string; name: "find_available_slots"; args: { serviceName: string; day: string } }
  | { callId: string; name: "lookup_inventory_stock"; args: { sku: string } };

export function oneReadCall(response: ProviderResponse): ReadCall {
  const calls = response.output?.filter((item) => item.type === "function_call") ?? [];
  if (calls.length !== 1 || response.output?.some((item) => item.type === "message") ||
    !["lookup_business_info", "list_services", "find_available_slots", "clarify_booking_request", "lookup_inventory_stock"].includes(calls[0].name ?? "") ||
    typeof calls[0].call_id !== "string" || !calls[0].call_id || calls[0].call_id.length > 200 ||
    typeof calls[0].arguments !== "string" || calls[0].arguments.length > 2000) {
    throw new ApiError(502, "ai_invalid_tool_call", "AI provider did not request an allowed read tool");
  }
  try {
    const args = JSON.parse(calls[0].arguments ?? "{}");
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("invalid arguments");
    if (calls[0].name === "lookup_inventory_stock") {
      if (Object.keys(args).join(",") !== "sku" || typeof args.sku !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(args.sku)) throw new Error("invalid arguments");
      return { callId: calls[0].call_id, name: "lookup_inventory_stock", args: { sku: args.sku.toUpperCase() } };
    }
    if (calls[0].name === "find_available_slots") {
      if (Object.keys(args).sort().join(",") !== "day,serviceName" || typeof args.serviceName !== "string" ||
        !args.serviceName.trim() || args.serviceName.length > 120 || typeof args.day !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(args.day)) throw new Error("invalid arguments");
      return { callId: calls[0].call_id!, name: "find_available_slots", args: { serviceName: args.serviceName.trim(), day: args.day } };
    }
    if (Object.keys(args).length !== 0) throw new Error("invalid arguments");
  } catch {
    throw new ApiError(502, "ai_invalid_tool_call", "AI provider requested invalid tool arguments");
  }
  return { callId: calls[0].call_id, name: calls[0].name as "lookup_business_info" | "list_services" | "clarify_booking_request", args: {} };
}

export function outputText(response: ProviderResponse): string {
  return (response.output ?? []).filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("").trim();
}
