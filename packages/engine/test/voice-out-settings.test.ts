import { afterEach, expect, test } from "bun:test";
import { type VoiceOut, VoiceOutError } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { createVoiceOutSettings, type VoiceOutChoice } from "../src";
import { type Fixture, setup } from "./fixtures";

let f: Fixture;
afterEach(async () => {
  const current = f;
  f = undefined as unknown as Fixture;
  await current?.close();
});

/** A voice that speaks only with the key `good-key-1234`, and says which voice it is in its first sample. */
function fakeVoices() {
  const spoken: VoiceOutChoice[] = [];
  const make = (c: VoiceOutChoice): VoiceOut | null => {
    if (c.provider !== "openai" && !c.apiKey) return null;
    if (c.provider === "openai" && !c.url) return null;
    const speak = async () => {
      spoken.push(c);
      if (c.apiKey && c.apiKey !== "good-key-1234") throw new Error("401 refused");
      return new Uint8Array([c.voice?.length ?? 0, 0]);
    };
    return {
      provider: c.provider,
      speak,
      async *stream() {
        yield await speak();
      },
    };
  };
  return { make, spoken };
}

test("the owner's voice is tried before it is kept, comes before the environment's, and its key is never shown", async () => {
  f = await setup();
  const voices = fakeVoices();
  const settings = () =>
    createVoiceOutSettings({
      db: f.db,
      keyWrapper: f.keyWrapper,
      keyWrappers: [f.keyWrapper],
      env: { provider: "openai", url: "http://tts.example/v1", voice: "Thalita" },
      make: voices.make,
    });
  const s = settings();
  expect(await s.view()).toMatchObject({ state: "off", env: { provider: "openai", voice: "Thalita" } });
  expect(s.current()?.provider).toBe("openai");

  // A key the provider refuses: nothing is kept.
  await expect(s.save({ provider: "gemini", apiKey: "bad-key-0000", voice: "Kore" }, f.owner.id)).rejects.toMatchObject(
    {
      code: "voice_out_invalid",
    },
  );
  expect((await s.view()).state).toBe("off");

  const view = await s.save({ provider: "gemini", apiKey: "good-key-1234", voice: "Kore" }, f.owner.id);
  expect(view).toMatchObject({ provider: "gemini", voice: "Kore", hint: "1234", state: "ok" });
  expect(JSON.stringify(view)).not.toContain("good-key");
  expect(s.current()?.provider).toBe("gemini");

  // Another voice of the same provider asks for no key again; a second process reads the choice.
  await s.save({ provider: "gemini", voice: "Puck" }, f.owner.id);
  const other = settings();
  expect(await other.view()).toMatchObject({ provider: "gemini", voice: "Puck", state: "ok" });
  expect(other.current()?.provider).toBe("gemini");
  expect((await other.sample({ provider: "gemini", voice: "Charon" }, "Oi")).byteLength).toBe(2);

  // Forgotten: the environment's voice is back.
  await s.remove();
  expect((await s.view()).state).toBe("off");
  expect(s.current()?.provider).toBe("openai");
});

test("a new provider takes back every agent's own voice, the same one only the voices it no longer lists", async () => {
  f = await setup();
  const voices = fakeVoices();
  const listed: Record<string, string[]> = { gemini: ["Kore", "Leda"], elevenlabs: ["v-keren", "v-adam"] };
  const s = createVoiceOutSettings({
    db: f.db,
    keyWrapper: f.keyWrapper,
    keyWrappers: [f.keyWrapper],
    env: null,
    make: voices.make,
    list: async (c) => ({
      models: [],
      voices: (listed[c.provider] ?? []).map((id) => ({ id, name: id })),
      listedModels: false,
      listedVoices: true,
    }),
  });
  const voiceOf = async () =>
    (await f.db.select({ voice: schema.agents.voice }).from(schema.agents).where(eq(schema.agents.id, f.agent.id)))[0]
      ?.voice;
  const setVoice = (voice: string | null) =>
    f.db.update(schema.agents).set({ voice }).where(eq(schema.agents.id, f.agent.id));

  await s.save({ provider: "gemini", apiKey: "good-key-1234", voice: "Kore" }, f.owner.id);
  await setVoice("Leda");
  // Another key on the same provider that still has Leda: the agent keeps it.
  await s.save({ provider: "gemini", apiKey: "good-key-1234", voice: "Kore" }, f.owner.id);
  expect(await voiceOf()).toBe("Leda");
  // Another provider: Leda doesn't exist there, so the agent speaks in the voice chosen now.
  await s.save({ provider: "elevenlabs", apiKey: "good-key-1234", voice: "v-adam" }, f.owner.id);
  expect(await voiceOf()).toBeNull();
  // The same provider, a voice it stopped listing: back to the chosen voice.
  await setVoice("v-gone");
  await s.save({ provider: "elevenlabs", apiKey: "good-key-1234", voice: "v-adam" }, f.owner.id);
  expect(await voiceOf()).toBeNull();
});

test("a provider's own reason reaches the app as its code, so the screen says the fix", async () => {
  f = await setup();
  const refusing =
    (failure?: "key_permissions" | "voice_paid") =>
    (c: VoiceOutChoice): VoiceOut => {
      const speak = async (): Promise<Uint8Array> => {
        throw new VoiceOutError("The voice service answered 403", 403, failure);
      };
      return {
        provider: c.provider,
        speak,
        stream: async function* () {
          yield await speak();
        },
      };
    };
  const settingsWith = (make: (c: VoiceOutChoice) => VoiceOut) =>
    createVoiceOutSettings({ db: f.db, keyWrapper: f.keyWrapper, keyWrappers: [f.keyWrapper], env: null, make });
  const choice = { provider: "elevenlabs" as const, apiKey: "k-1234", voice: "v" };
  await expect(settingsWith(refusing("key_permissions")).save(choice, f.owner.id)).rejects.toMatchObject({
    code: "voice_out.key_permissions",
  });
  await expect(settingsWith(refusing("voice_paid")).sample(choice, "Oi")).rejects.toMatchObject({
    code: "voice_out.voice_paid",
  });
  // No reason from the provider: the plain failure, as before.
  await expect(settingsWith(refusing()).save(choice, f.owner.id)).rejects.toMatchObject({ code: "voice_out_invalid" });
});
