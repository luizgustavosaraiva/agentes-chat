import { expect, test } from "bun:test";
import { freshReactions, noAiWords } from "../src/realtime/gadgets";

test("an agent that can think says nothing under its face", () => {
  expect(noAiWords({ state: "ready" }, "claude-sonnet-5-5")).toBeNull();
});

test("with no AI, the gadget says why in the app's own words, and what to do in a line", () => {
  expect(noAiWords({ state: "no_ai", reason: "no_computer" }, "m")).toEqual({
    short: "Sem computador · conecte no app",
    full: "Ainda não consigo responder: minha IA precisa de um computador e não tenho nenhum.",
  });
  expect(noAiWords({ state: "no_ai", reason: "not_signed_in", own: "claude_code" }, "m")?.full).toBe(
    "Ainda não consigo responder: o Claude Code está sem login no meu computador.",
  );
  // A cause the apps word only for the right hand still says the agent has no AI.
  expect(noAiWords({ state: "no_ai" }, "m")).toEqual({
    short: "Sem IA · conecte uma no app",
    full: "Ainda não consigo responder: não tenho uma IA conectada.",
  });
});

test("the gadget shows the agent's own reactions once, never someone else's", () => {
  const reactions = [
    { reaction: "👍", count: 2, userIds: ["u1"], agentIds: ["a1"] },
    { reaction: "🎉", count: 1, userIds: ["u1"], agentIds: [] },
    { reaction: "✅", count: 1, userIds: [], agentIds: ["a2"] },
  ];
  const seen = new Set<string>();
  expect(freshReactions(reactions, "a1", "m1", seen)).toEqual(["👍"]);
  seen.add("m1:👍");
  // A person reacting too sends the list again: what was shown stays shown once.
  expect(freshReactions(reactions, "a1", "m1", seen)).toEqual([]);
  expect(freshReactions(reactions, "a1", "m2", seen)).toEqual(["👍"]);
});
