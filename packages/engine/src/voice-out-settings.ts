import {
  createVoiceOut,
  type KeyWrapper,
  listVoiceOutOptions,
  VOICE_OUT_PROVIDERS,
  type VoiceOut,
  VoiceOutError,
  type VoiceOutFailure,
  type VoiceOutOptions,
  type VoiceOutProviderId,
} from "@agenteschat/adapters";
import { type Database, eq, isNotNull, notInArray, schema } from "@agenteschat/db";
import { openSecret, sealSecret } from "./crypto";
import { ValidationError } from "./errors";

const { agents, instanceSecrets } = schema;

/**
 * Who speaks an agent's reply on a voice gadget. The environment may set it (`TTS_*`); off agentes.chat, the
 * installation's owner can also pick a provider, its key and the voice in Settings, kept like the speech key (ADR
 * 0100, ADR 0073): sealed, tried with a short sentence before it is kept, never returned. The saved choice comes
 * before the environment's. Read again behind a call once a minute old, so a second replica sees a change.
 */
export interface VoiceOutChoice {
  provider: VoiceOutProviderId;
  /** `openai`: the server's address (OpenAI, Groq, an Edge voice service of your own). Others: another API address. */
  url?: string;
  apiKey?: string;
  model?: string;
  voice?: string;
}

export interface VoiceOutView {
  /** The saved choice: what it is, never its key. */
  provider: VoiceOutProviderId | null;
  url: string | null;
  model: string | null;
  voice: string | null;
  /** The key's last 4 characters. */
  hint: string | null;
  /** `invalid`: a saved choice that doesn't open on this server (another `AGENTES_SECRET`). */
  state: "off" | "ok" | "invalid";
  /** What the environment sets, used while nothing is saved. */
  env: { provider: VoiceOutProviderId; voice: string | null } | null;
}

export interface VoiceOutSettings {
  /** The voice to use now: the saved one, else the environment's, else none (gadgets show replies without speech). */
  current(): VoiceOut | null;
  view(): Promise<VoiceOutView>;
  save(input: VoiceOutChoice, userId: string): Promise<VoiceOutView>;
  remove(): Promise<VoiceOutView>;
  /** A sentence in the voice being chosen (or the current one), as 16 kHz PCM, to hear it before saving. */
  sample(input: VoiceOutChoice | null, text: string): Promise<Uint8Array>;
  /**
   * The models and voices a provider offers with this key (or the saved one, or the environment's for its provider),
   * so the person picks from a list. A refused key is `voice_out_invalid`.
   */
  options(input: Pick<VoiceOutChoice, "provider" | "url" | "apiKey">): Promise<VoiceOutOptions>;
  /**
   * The voices of the provider in use, for each agent's own voice: anyone who edits an agent picks from it, without
   * seeing the key. Null when no voice is set up. Kept for ten minutes.
   */
  agentVoices(): Promise<AgentVoices | null>;
  /** A sentence in one of the current provider's voices (an agent's), as 16 kHz PCM. */
  sampleVoice(voice: string, text: string): Promise<Uint8Array>;
}

export interface AgentVoices {
  provider: VoiceOutProviderId;
  /** The voice an agent without its own speaks in. */
  voice: string | null;
  voices: VoiceOutOptions["voices"];
}

const NAME = "voice_out";
const AAD = `instance-secret|${NAME}`;
const REREAD_MS = 60_000;
export const VOICE_SAMPLE_RATE = 16_000;
const TRY_TEXT = "Oi.";

const invalid = (message: string) => new ValidationError(message, "voice_out_invalid");

/**
 * A provider's refusal: its reason as its own code (`voice_out.key_permissions`, `voice_out.voice_paid`…) when the
 * provider says it, so the app names the fix; else `voice_out_invalid` with what it answered.
 */
const REFUSALS: Record<VoiceOutFailure, (message: string) => ValidationError> = {
  key_invalid: (m) => new ValidationError(m, "voice_out.key_invalid"),
  key_permissions: (m) => new ValidationError(m, "voice_out.key_permissions"),
  no_credit: (m) => new ValidationError(m, "voice_out.no_credit"),
  voice_paid: (m) => new ValidationError(m, "voice_out.voice_paid"),
  voice_missing: (m) => new ValidationError(m, "voice_out.voice_missing"),
  busy: (m) => new ValidationError(m, "voice_out.busy"),
  blocked: (m) => new ValidationError(m, "voice_out.blocked"),
};
const refused = (lead: string, error: unknown) => {
  const message = `${lead}: ${(error instanceof Error ? error.message : String(error)).slice(0, 160)}`;
  return error instanceof VoiceOutError && error.failure ? REFUSALS[error.failure](message) : invalid(message);
};

const clean = (input: VoiceOutChoice): VoiceOutChoice => ({
  provider: input.provider,
  url: input.url?.trim() || undefined,
  apiKey: input.apiKey?.trim() || undefined,
  model: input.model?.trim() || undefined,
  voice: input.voice?.trim() || undefined,
});

export function createVoiceOutSettings(deps: {
  db: Database;
  keyWrapper: KeyWrapper;
  keyWrappers: KeyWrapper[];
  /** What the environment sets (`TTS_*`), or null. */
  env: VoiceOutChoice | null;
  /** agentes.chat's own servers read only the environment. */
  envOnly?: boolean;
  /** Tests: a voice for a choice, instead of the provider's. */
  make?: (choice: VoiceOutChoice) => VoiceOut | null;
  /** Tests: a provider's voices, instead of asking it. */
  list?: (choice: VoiceOutChoice) => Promise<VoiceOutOptions>;
  now?: () => number;
}): VoiceOutSettings {
  const now = deps.now ?? Date.now;
  const make = deps.make ?? ((c: VoiceOutChoice) => createVoiceOut(c));
  const envVoice = deps.env ? make(deps.env) : null;
  type Saved = { choice: VoiceOutChoice | null; voice: VoiceOut | null; hint: string; at: number };
  let saved: Saved | null = null;
  let readAt = Number.NEGATIVE_INFINITY;
  let reading: Promise<void> | null = null;

  async function read() {
    const [row] = await deps.db.select().from(instanceSecrets).where(eq(instanceSecrets.name, NAME));
    readAt = now();
    if (!row) {
      saved = null;
      return;
    }
    const at = row.updatedAt.getTime();
    if (saved?.at === at) return;
    const choice = await openSecret(deps.keyWrappers, row, AAD)
      .then((text) => JSON.parse(text) as VoiceOutChoice)
      .catch(() => null);
    saved = { choice, voice: choice ? make(choice) : null, hint: row.keyHint, at };
  }
  const refresh = () => {
    if (deps.envOnly || now() - readAt < REREAD_MS) return Promise.resolve();
    reading ??= read().finally(() => {
      reading = null;
    });
    return reading;
  };
  refresh().catch(() => {});

  const snapshot = (): VoiceOutView => ({
    provider: saved?.choice?.provider ?? null,
    url: saved?.choice?.url ?? null,
    model: saved?.choice?.model ?? null,
    voice: saved?.choice?.voice ?? null,
    hint: saved ? saved.hint || null : null,
    state: !saved ? "off" : saved.voice ? "ok" : "invalid",
    env: deps.env && envVoice ? { provider: deps.env.provider, voice: deps.env.voice ?? null } : null,
  });

  // Without a new key, the saved one: changing only the voice asks for no key again.
  const withSavedKey = (input: VoiceOutChoice): VoiceOutChoice =>
    !input.apiKey && saved?.choice?.provider === input.provider && saved.choice.apiKey
      ? { ...input, apiKey: saved.choice.apiKey }
      : !input.apiKey && !saved?.choice && deps.env?.provider === input.provider && deps.env.apiKey
        ? { ...input, apiKey: deps.env.apiKey, url: input.url ?? deps.env.url }
        : input;
  const voiceFor = (input: VoiceOutChoice) => {
    if (!(VOICE_OUT_PROVIDERS as readonly string[]).includes(input.provider)) throw invalid("Unknown provider.");
    const voice = make(clean(input));
    if (!voice) throw invalid("This provider needs its key, its address or a voice.");
    return voice;
  };
  const tried = async (voice: VoiceOut, text: string) => {
    try {
      return await voice.speak(text, { sampleRate: VOICE_SAMPLE_RATE, signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      throw refused("The provider didn't speak", error);
    }
  };

  let listed: { at: number; value: AgentVoices | null } | null = null;
  /**
   * Each agent's own voice belongs to one provider: after a change, a voice the new provider doesn't have goes back to
   * the voice chosen here (`agents.voice` null), so no agent is left without a voice. Another provider clears them
   * all; the same one keeps those it still lists.
   */
  const keepAgentVoices = async (before: VoiceOutChoice | null, after: VoiceOutChoice | null) => {
    if (!before) return;
    if (!after || after.provider !== before.provider) {
      await deps.db.update(agents).set({ voice: null }).where(isNotNull(agents.voice));
      return;
    }
    const ids = await (deps.list ?? listVoiceOutOptions)(after)
      .then((o) => o.voices.map((v) => v.id))
      .catch(() => [] as string[]);
    if (ids.length) await deps.db.update(agents).set({ voice: null }).where(notInArray(agents.voice, ids));
  };
  const activeChoice = (): VoiceOutChoice | null => saved?.choice ?? (envVoice ? deps.env : null);

  return {
    current() {
      refresh().catch(() => {});
      return saved?.voice ?? envVoice;
    },
    async view() {
      await refresh();
      return snapshot();
    },
    async save(input, userId) {
      await refresh();
      const before = activeChoice();
      const choice = withSavedKey(clean(input));
      const voice = voiceFor(choice);
      // A short sentence: a provider that refuses the key or the voice says so here, and nothing is kept.
      await tried(voice, TRY_TEXT);
      const hint = (choice.apiKey ?? "").slice(-4);
      const values = {
        ...(await sealSecret(deps.keyWrapper, JSON.stringify(choice), AAD)),
        keyHint: hint,
        updatedBy: userId,
        updatedAt: new Date(),
      };
      await deps.db
        .insert(instanceSecrets)
        .values({ name: NAME, ...values })
        .onConflictDoUpdate({ target: instanceSecrets.name, set: values });
      saved = { choice, voice, hint, at: values.updatedAt.getTime() };
      listed = null;
      readAt = now();
      await keepAgentVoices(before, choice);
      return snapshot();
    },
    async remove() {
      const before = activeChoice();
      await deps.db.delete(instanceSecrets).where(eq(instanceSecrets.name, NAME));
      saved = null;
      await keepAgentVoices(before, deps.env ?? null);
      listed = null;
      readAt = now();
      return snapshot();
    },
    async options(input) {
      await refresh();
      if (!(VOICE_OUT_PROVIDERS as readonly string[]).includes(input.provider)) throw invalid("Unknown provider.");
      let choice = withSavedKey(clean({ ...input }));
      // The environment's key for its own provider, so its voices list before anything is saved.
      if (!choice.apiKey && deps.env?.provider === choice.provider && deps.env.apiKey)
        choice = { ...choice, apiKey: deps.env.apiKey, url: choice.url ?? deps.env.url };
      if (!choice.url && choice.provider === "openai" && deps.env?.provider === "openai") choice.url = deps.env.url;
      try {
        return await listVoiceOutOptions(choice);
      } catch (error) {
        throw refused("The provider didn't answer", error);
      }
    },
    async agentVoices() {
      await refresh();
      if (listed && now() - listed.at < 10 * 60_000) return listed.value;
      const choice = activeChoice();
      let value: AgentVoices | null = null;
      if (choice) {
        const voices = await (deps.list ?? listVoiceOutOptions)(choice)
          .then((o) => o.voices)
          .catch(() => []);
        value = { provider: choice.provider, voice: choice.voice ?? null, voices };
      }
      listed = { at: now(), value };
      return value;
    },
    async sampleVoice(voice, text) {
      await refresh();
      const current = saved?.voice ?? envVoice;
      if (!current) throw invalid("No voice is set up.");
      try {
        return await current.speak(text, { sampleRate: VOICE_SAMPLE_RATE, voice, signal: AbortSignal.timeout(20_000) });
      } catch (error) {
        throw refused("The provider didn't speak", error);
      }
    },
    async sample(input, text) {
      await refresh();
      const voice = input ? voiceFor(withSavedKey(clean(input))) : (saved?.voice ?? envVoice);
      if (!voice) throw invalid("No voice is set up.");
      return tried(voice, text);
    },
  };
}
