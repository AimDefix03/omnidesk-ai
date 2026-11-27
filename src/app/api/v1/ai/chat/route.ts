import { resolveActor } from "@/modules/identity/actor";
import { limitAppWrite } from "@/modules/identity/app-user-limit";
import { assertSameOrigin, handleApi, readJsonObject } from "@/modules/identity/http";
import { answerQuestion, parseQuestion } from "@/modules/ai/chat";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleApi(async () => {
    assertSameOrigin(request);
    const actor = await resolveActor(request, "assistant");
    await limitAppWrite(actor.userId);
    const question = parseQuestion(await readJsonObject(request, ["question"]));
    return { body: await answerQuestion(actor, question) };
  });
}
