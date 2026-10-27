import { getAuth } from "@/modules/identity/auth";
import { authLimitError, limitAuthAttempt } from "@/modules/identity/auth-ip-limit";

export const runtime = "nodejs";

export function GET(request: Request) {
  return getAuth().handler(request);
}

export async function POST(request: Request) {
  try {
    await limitAuthAttempt(request);
  } catch (error) {
    return authLimitError(error);
  }
  return getAuth().handler(request);
}
