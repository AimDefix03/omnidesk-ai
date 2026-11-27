import { resolveActor } from "@/modules/identity/actor";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { addWeeklyHours, parseHour } from "@/modules/booking/catalog";
import { limitBookingMutation } from "@/modules/booking/user-limit";

export const runtime = "nodejs";

export function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "booking");
    await limitBookingMutation(actor);
    const input = parseHour(await readJsonObject(request, ["weekday", "startMinute", "endMinute"]));
    const { id } = await params;
    return { status: 201, body: { hours: await addWeeklyHours(actor, id, input) } };
  });
}
