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
  try {
    return await response.json() as ProviderResponse;
  } catch {
    throw new ApiError(502, "ai_invalid_response", "AI provider returned an invalid response");
  }
}

export function oneLookupCall(response: ProviderResponse): { callId: string } {
  const calls = response.output?.filter((item) => item.type === "function_call") ?? [];
  if (calls.length !== 1 || calls[0].name !== "lookup_business_info" || !calls[0].call_id) {
    throw new ApiError(502, "ai_invalid_tool_call", "AI provider did not request the allowed lookup tool");
  }
  try {
    const args = JSON.parse(calls[0].arguments ?? "{}");
    if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) throw new Error("invalid arguments");
  } catch {
    throw new ApiError(502, "ai_invalid_tool_call", "AI provider requested invalid tool arguments");
  }
  return { callId: calls[0].call_id };
}

export function outputText(response: ProviderResponse): string {
  return (response.output ?? []).filter((item) => item.type === "message")
    .flatMap((item) => item.content ?? [])
    .filter((part) => part.type === "output_text")
    .map((part) => part.text ?? "")
    .join("").trim();
}
