import { randomUUID } from "node:crypto";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function handleApi(
  action: () => Promise<{ status?: number; body: unknown } | Response>,
): Promise<Response> {
  const requestId = randomUUID();
  try {
    const result = await action();
    if (result instanceof Response) {
      result.headers.set("cache-control", "no-store");
      result.headers.set("x-request-id", requestId);
      return result;
    }
    return Response.json(result.body, {
      status: result.status ?? 200,
      headers: { "cache-control": "no-store", "x-request-id": requestId },
    });
  } catch (error) {
    const known = error instanceof ApiError ? error : undefined;
    return Response.json(
      {
        code: known?.code ?? "internal_error",
        message: known?.message ?? "Unexpected server error",
        requestId,
      },
      {
        status: known?.status ?? 500,
        headers: { "cache-control": "no-store", "x-request-id": requestId },
      },
    );
  }
}

export function assertSameOrigin(request: Request): void {
  const expectedUrl = process.env.BETTER_AUTH_URL;
  const origin = request.headers.get("origin");
  if (!expectedUrl || !origin) {
    throw new ApiError(403, "origin_denied", "Origin is not allowed");
  }
  try {
    if (new URL(origin).origin !== new URL(expectedUrl).origin) {
      throw new ApiError(403, "origin_denied", "Origin is not allowed");
    }
  } catch {
    throw new ApiError(403, "origin_denied", "Origin is not allowed");
  }
}

export async function readJsonObject(request: Request, allowedKeys: string[]): Promise<Record<string, unknown>> {
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "unsupported_media_type", "Expected application/json");
  }
  const reader = request.body?.getReader();
  if (!reader) {
    throw new ApiError(400, "invalid_input", "Expected a JSON object");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8192) {
      await reader.cancel();
      throw new ApiError(413, "payload_too_large", "Request body is too large");
    }
    chunks.push(value);
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ApiError(400, "invalid_input", "Invalid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "invalid_input", "Expected a JSON object");
  }
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((key) => !allowedKeys.includes(key))) {
    throw new ApiError(422, "invalid_input", "Unexpected field");
  }
  return record;
}
