import { assertEquals } from "std/assert/mod.ts";
import { reply, speaker } from "../src/bot/replies.ts";
import type { BotAdapter, MessageRef } from "../src/bot/types.ts";

/**
 * The bot only buzzes when a message needs you. Everything else (acks,
 * progress, command answers) goes out silently, and results are edits, which
 * Telegram never notifies for.
 */

const REF: MessageRef = { platform: "telegram", chatId: "1", messageId: "1" };
const TARGET = { platform: "telegram" as const, chatId: "1" };

function adapter(failEdits = false) {
  const sent: Array<{ text: string; silent: boolean }> = [];
  const a: BotAdapter = {
    platform: "telegram",
    maxUploadBytes: 1,
    start: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    sendText: (_to, text, options) => {
      sent.push({ text, silent: options?.silent ?? false });
      return Promise.resolve(REF);
    },
    editText: () =>
      failEdits ? Promise.reject(new Error("gone")) : Promise.resolve(),
    sendFile: () => Promise.resolve(REF),
  };
  return { a, sent };
}

Deno.test("bot quiet - a reply is silent unless it asks to notify", async () => {
  const { a, sent } = adapter();
  await reply(a, TARGET, "Indexing…");
  await reply(a, TARGET, "Messages were lost; please resend.", {
    notify: true,
  });
  assertEquals(sent, [
    { text: "Indexing…", silent: true },
    { text: "Messages were lost; please resend.", silent: false },
  ]);
});

Deno.test("bot quiet - a progress update edits in place, and its fallback is silent too", async () => {
  const edits = adapter();
  await speaker(edits.a, TARGET, REF)("Indexed 200 so far…");
  assertEquals(edits.sent, [], "an edit sends nothing new");

  const fallback = adapter(true);
  await speaker(fallback.a, TARGET, REF)("Indexed 400 so far…");
  assertEquals(fallback.sent, [{ text: "Indexed 400 so far…", silent: true }]);
});
