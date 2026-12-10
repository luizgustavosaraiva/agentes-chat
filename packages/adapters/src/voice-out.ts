/**
 * Text to speech: turning an agent's reply into audio for a voice gadget. Swappable like the speech engines that
 * turn voice into text (`speech.ts`), one adapter per format:
 * - `openai`: the OpenAI format (`POST <baseUrl>/audio/speech`): OpenAI itself, Groq's OpenAI-compatible endpoint and
 *   servers of one's own that follow it (a free Edge voice service, Kokoro, Speaches);
 * - `gemini`: the Gemini API's speech models (`generateContent` with an audio answer);
 * - `elevenlabs`: ElevenLabs' text to speech, raw PCM at the rate asked.
 */

export const VOICE_OUT_PROVIDERS = ["openai", "gemini", "elevenlabs"] as const;
export type VoiceOutProviderId = (typeof VOICE_OUT_PROVIDERS)[number];

export interface VoiceOut {
  provider: VoiceOutProviderId;
  /** 16-bit mono PCM at `sampleRate`, little-endian. */
  speak(text: string, options: SpeakOptions): Promise<Uint8Array>;
  /**
   * The same speech in pieces as the service makes it, so a speaker can start on the first one: a voice gadget hears
   * a reply about a second after it is written instead of after the whole of it is made.
   */
  stream(text: string, options: SpeakOptions): AsyncIterable<Uint8Array>;
}

export interface SpeakOptions {
  sampleRate: number;
  signal?: AbortSignal;
  /** The speaking agent's own voice, in this provider's names; without it, the voice the server chose. */
  voice?: string;
}

export interface OpenAiVoiceOutConfig {
  baseUrl: string;
  apiKey?: string;
  model?: string;
  voice: string;
  fetch?: typeof fetch;
}

/** OpenAI's `pcm` is 24 kHz unless the server says otherwise (`X-Sample-Rate`, which servers of one's own may send). */
const OPENAI_PCM_RATE = 24_000;

/**
 * Why a provider refused, when it says so in words the app can turn into a fix: the key is wrong, the key lacks a
 * permission, the account has no credit left, the voice needs a paid plan, the voice doesn't exist, the provider is
 * busy, or it blocked the account (ElevenLabs does that to free accounts it finds calling from servers).
 */
export type VoiceOutFailure =
  | "key_invalid"
  | "key_permissions"
  | "no_credit"
  | "voice_paid"
  | "voice_missing"
  | "busy"
  | "blocked";

export class VoiceOutError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly failure?: VoiceOutFailure,
  ) {
    super(message);
    this.name = "VoiceOutError";
  }
}

/**
 * ElevenLabs' error codes (`detail.code`, or the older `detail.status`, in the body of a refusal), from its error
 * reference (elevenlabs.io/docs/eleven-api/resources/errors); `detected_unusual_activity` is the older body's word for
 * a free account it blocked.
 */
const ELEVENLABS_FAILURES: Record<string, VoiceOutFailure> = {
  invalid_api_key: "key_invalid",
  missing_api_key: "key_invalid",
  invalid_authorization_header: "key_invalid",
  insufficient_permissions: "key_permissions",
  missing_permissions: "key_permissions",
  insufficient_credits: "no_credit",
  quota_exceeded: "no_credit",
  voice_access_denied: "voice_paid",
  subscription_required: "voice_paid",
  feature_not_available: "voice_paid",
  paid_plan_required: "voice_paid",
  voice_not_found: "voice_missing",
  invalid_voice_id: "voice_missing",
  rate_limit_exceeded: "busy",
  concurrent_limit_exceeded: "busy",
  system_busy: "busy",
  detected_unusual_activity: "blocked",
};

/** A refusal from ElevenLabs as a `VoiceOutError` that says why, read from its body. */
async function elevenLabsError(res: Response): Promise<VoiceOutError> {
  const body = (await res.json().catch(() => null)) as { detail?: { code?: unknown; status?: unknown } } | null;
  const words = [body?.detail?.code, body?.detail?.status].filter((w): w is string => typeof w === "string");
  const failure = words.map((w) => ELEVENLABS_FAILURES[w]).find(Boolean);
  return new VoiceOutError(
    `The voice service answered ${res.status}${words[0] ? ` (${words[0]})` : ""}`,
    res.status,
    failure,
  );
}

export function createOpenAiVoiceOut(config: OpenAiVoiceOutConfig): VoiceOut {
  const doFetch = config.fetch ?? fetch;
  const url = `${config.baseUrl.replace(/\/+$/, "")}/audio/speech`;
  const request = (text: string, sampleRate: number, signal?: AbortSignal, voice?: string) =>
    doFetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: config.model ?? "tts-1",
        voice: voice || config.voice,
        input: text,
        response_format: "pcm",
        sample_rate: sampleRate,
      }),
      signal,
    });
  return {
    provider: "openai",
    async speak(text, { sampleRate, signal, voice }) {
      const res = await request(text, sampleRate, signal, voice);
      if (!res.ok) throw new VoiceOutError(`The voice service answered ${res.status}`, res.status);
      const pcm = new Uint8Array(await res.arrayBuffer());
      const from = Number(res.headers.get("x-sample-rate")) || OPENAI_PCM_RATE;
      return from === sampleRate ? pcm : resamplePcm16(pcm, from, sampleRate);
    },
    async *stream(text, { sampleRate, signal, voice }) {
      const res = await request(text, sampleRate, signal, voice);
      if (!res.ok) throw new VoiceOutError(`The voice service answered ${res.status}`, res.status);
      const from = Number(res.headers.get("x-sample-rate")) || OPENAI_PCM_RATE;
      yield* resampledStream(bodyChunks(res), from, sampleRate);
    },
  };
}

export interface GeminiVoiceOutConfig {
  apiKey: string;
  /** A Gemini speech model, as the API names it. */
  model?: string;
  /** One of Gemini's prebuilt voices ("Kore", "Puck", "Charon"…). */
  voice?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta";
/** The speech model made for voice agents: fast and cheap (Gemini API docs, "speech generation"). */
export const GEMINI_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const GEMINI_TTS_VOICE = "Kore";

/**
 * Gemini answers with base64 audio: a WAV file (24 kHz mono 16-bit) from its 3.x speech models, raw PCM
 * (`audio/L16;codec=pcm;rate=24000`) from the older ones. The voice goes as `voiceConfig.voice` on 3.x and as
 * `voiceConfig.prebuiltVoiceConfig.voiceName` on 2.x.
 */
export function createGeminiVoiceOut(config: GeminiVoiceOutConfig): VoiceOut {
  const doFetch = config.fetch ?? fetch;
  const model = config.model ?? GEMINI_TTS_MODEL;
  const url = `${(config.baseUrl ?? GEMINI_URL).replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:generateContent`;
  const voiceConfig = (chosen?: string) => {
    const voice = chosen || config.voice || GEMINI_TTS_VOICE;
    return /^gemini-2\./.test(model) ? { prebuiltVoiceConfig: { voiceName: voice } } : { voice };
  };
  return {
    provider: "gemini",
    async speak(text, { sampleRate, signal, voice }) {
      const res = await doFetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: voiceConfig(voice) } },
        }),
        signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 300);
        throw new VoiceOutError(`The voice service answered ${res.status}: ${detail}`, res.status);
      }
      const body = (await res.json()) as {
        candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] } }[];
      };
      const part = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
      if (!part?.data) throw new VoiceOutError("The voice service sent no audio");
      const bytes = new Uint8Array(Buffer.from(part.data, "base64"));
      const wav = pcmOfWav(bytes);
      const pcm = wav?.pcm ?? bytes;
      const from = wav?.rate ?? (Number(/rate=(\d+)/.exec(part.mimeType ?? "")?.[1]) || 24_000);
      return from === sampleRate ? pcm : resamplePcm16(pcm, from, sampleRate);
    },
    // `streamGenerateContent` as server-sent events: raw PCM pieces (`audio/l16; rate=24000`) from about a second in.
    async *stream(text, { sampleRate, signal, voice }) {
      const res = await doFetch(`${url.replace(/:generateContent$/, ":streamGenerateContent")}?alt=sse`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text }] }],
          generationConfig: { responseModalities: ["AUDIO"], speechConfig: { voiceConfig: voiceConfig(voice) } },
        }),
        signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 300);
        throw new VoiceOutError(`The voice service answered ${res.status}: ${detail}`, res.status);
      }
      let rate = 0;
      const resample = { from: 0, next: null as ((pcm: Uint8Array) => Uint8Array) | null };
      for await (const data of sseData(bodyChunks(res))) {
        let event: { candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] } }[] };
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        for (const part of event.candidates?.[0]?.content?.parts ?? []) {
          const inline = part.inlineData;
          if (!inline?.data) continue;
          let bytes: Uint8Array = new Uint8Array(Buffer.from(inline.data, "base64"));
          const wav = pcmOfWav(bytes);
          if (wav) bytes = wav.pcm;
          rate = wav?.rate ?? (Number(/rate=(\d+)/.exec(inline.mimeType ?? "")?.[1]) || rate || 24_000);
          if (resample.from !== rate) {
            resample.from = rate;
            resample.next = createPcmResampler(rate, sampleRate);
          }
          const out = resample.next ? resample.next(bytes) : bytes;
          if (out.byteLength) yield out;
        }
      }
    },
  };
}

/** A response body's pieces as they arrive. */
async function* bodyChunks(res: Response): AsyncIterable<Uint8Array> {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value?.byteLength) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** The `data:` of each server-sent event. */
async function* sseData(chunks: AsyncIterable<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const take = function* (final: boolean) {
    for (;;) {
      const at = buffer.indexOf("\n\n");
      if (at < 0 && !final) return;
      const event = at < 0 ? buffer : buffer.slice(0, at);
      buffer = at < 0 ? "" : buffer.slice(at + 2);
      const data = event
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield data;
      if (at < 0) return;
    }
  };
  for await (const chunk of chunks) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r/g, "");
    yield* take(false);
  }
  yield* take(true);
}

/** Pieces of PCM at `from` as pieces at `to`. */
async function* resampledStream(chunks: AsyncIterable<Uint8Array>, from: number, to: number) {
  const next = createPcmResampler(from, to);
  for await (const chunk of chunks) {
    const out = next(chunk);
    if (out.byteLength) yield out;
  }
}

/**
 * A resampler for 16-bit mono PCM that arrives in pieces: a piece may end mid-sample, and the line between two samples
 * may cross pieces, so it keeps the odd byte, the last sample and where the next output falls.
 */
export function createPcmResampler(from: number, to: number): (pcm: Uint8Array) => Uint8Array {
  let odd: number | null = null;
  let last: number | null = null;
  let pos = 0; // where the next output sample falls, counted from `last` (0 = on it)
  const step = from / to;
  return (pcm) => {
    let bytes = pcm;
    if (odd !== null) {
      const joined = new Uint8Array(pcm.byteLength + 1);
      joined[0] = odd;
      joined.set(pcm, 1);
      bytes = joined;
      odd = null;
    }
    if (bytes.byteLength & 1) {
      odd = bytes[bytes.byteLength - 1] ?? 0;
      bytes = bytes.subarray(0, bytes.byteLength - 1);
    }
    const copy = bytes.slice();
    const input = new Int16Array(copy.buffer, 0, copy.byteLength / 2);
    if (from === to) return new Uint8Array(input.buffer);
    // The samples with `last` in front, at index 0.
    const at = (i: number) => (last === null ? (input[i] ?? 0) : i === 0 ? last : (input[i - 1] ?? 0));
    const count = last === null ? input.length : input.length + 1;
    const out: number[] = [];
    while (pos + 1 < count) {
      const j = Math.floor(pos);
      const frac = pos - j;
      const a = at(j);
      const b = at(j + 1);
      out.push(Math.round(a + (b - a) * frac));
      pos += step;
    }
    if (count > 0) {
      last = at(count - 1);
      pos -= count - 1;
    }
    return new Uint8Array(Int16Array.from(out).buffer);
  };
}

/** The samples and rate of a 16-bit mono WAV file, or null when `bytes` is not one. */
export function pcmOfWav(bytes: Uint8Array): { pcm: Uint8Array; rate: number } | null {
  const text = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.byteLength < 12 || text(0) !== "RIFF" || text(8) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rate = 24_000;
  for (let at = 12; at + 8 <= bytes.byteLength; ) {
    const id = text(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") rate = view.getUint32(at + 12, true);
    if (id === "data") {
      const end = size === 0xffffffff ? bytes.byteLength : Math.min(bytes.byteLength, at + 8 + size);
      return { pcm: bytes.subarray(at + 8, end), rate };
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

export interface ElevenLabsVoiceOutConfig {
  apiKey: string;
  /** The voice's id in the ElevenLabs library. */
  voice: string;
  model?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
}

const ELEVENLABS_URL = "https://api.elevenlabs.io/v1";
export const ELEVENLABS_TTS_MODEL = "eleven_multilingual_v2";
/** The rates ElevenLabs sends raw PCM at (`output_format=pcm_<rate>`). */
const ELEVENLABS_RATES = [8000, 16000, 22050, 24000, 44100];

export function createElevenLabsVoiceOut(config: ElevenLabsVoiceOutConfig): VoiceOut {
  const doFetch = config.fetch ?? fetch;
  const base = (config.baseUrl ?? ELEVENLABS_URL).replace(/\/+$/, "");
  return {
    provider: "elevenlabs",
    async speak(text, { sampleRate, signal, voice }) {
      const rate = ELEVENLABS_RATES.includes(sampleRate) ? sampleRate : 24_000;
      const res = await doFetch(
        `${base}/text-to-speech/${encodeURIComponent(voice || config.voice)}?output_format=pcm_${rate}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "xi-api-key": config.apiKey },
          body: JSON.stringify({ text, model_id: config.model ?? ELEVENLABS_TTS_MODEL }),
          signal,
        },
      );
      if (!res.ok) throw await elevenLabsError(res);
      const pcm = new Uint8Array(await res.arrayBuffer());
      return rate === sampleRate ? pcm : resamplePcm16(pcm, rate, sampleRate);
    },
    async *stream(text, { sampleRate, signal, voice }) {
      const rate = ELEVENLABS_RATES.includes(sampleRate) ? sampleRate : 24_000;
      const res = await doFetch(
        `${base}/text-to-speech/${encodeURIComponent(voice || config.voice)}/stream?output_format=pcm_${rate}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "xi-api-key": config.apiKey },
          body: JSON.stringify({ text, model_id: config.model ?? ELEVENLABS_TTS_MODEL }),
          signal,
        },
      );
      if (!res.ok) throw await elevenLabsError(res);
      yield* resampledStream(bodyChunks(res), rate, sampleRate);
    },
  };
}

/** The voice a server's settings name, or null when it has none. */
export function createVoiceOut(config: {
  provider: VoiceOutProviderId;
  url?: string;
  apiKey?: string;
  model?: string;
  voice?: string;
}): VoiceOut | null {
  switch (config.provider) {
    case "openai":
      return config.url
        ? createOpenAiVoiceOut({
            baseUrl: config.url,
            apiKey: config.apiKey,
            model: config.model,
            voice: config.voice ?? "alloy",
          })
        : null;
    case "gemini":
      return config.apiKey
        ? createGeminiVoiceOut({ apiKey: config.apiKey, model: config.model, voice: config.voice, baseUrl: config.url })
        : null;
    case "elevenlabs":
      return config.apiKey && config.voice
        ? createElevenLabsVoiceOut({
            apiKey: config.apiKey,
            voice: config.voice,
            model: config.model,
            baseUrl: config.url,
          })
        : null;
  }
}

/** A choice offered for a provider: its id, a name to show, and a word on how it sounds (a key of the apps' words). */
export interface VoiceOutOption {
  id: string;
  name: string;
  /** Gemini's voices: one of `GEMINI_VOICE_STYLES`; ElevenLabs': the provider's own words (`labels`). */
  style?: string;
  /** ElevenLabs: a sample of the voice to hear before trying it. */
  previewUrl?: string;
  /** ElevenLabs: a Voice Library voice its owner keeps from free accounts (`sharing.free_users_allowed` false). */
  paidOnly?: boolean;
}

export interface VoiceOutOptions {
  models: VoiceOutOption[];
  voices: VoiceOutOption[];
  /** The models came from the provider (false: it doesn't list them, or refused; type one). */
  listedModels: boolean;
  listedVoices: boolean;
}

/**
 * Gemini's prebuilt voices with the style Google gives each (its API doesn't list them; every one speaks every
 * language the speech models do, Portuguese included).
 */
export const GEMINI_VOICES: readonly (readonly [string, string])[] = [
  ["Zephyr", "bright"],
  ["Puck", "upbeat"],
  ["Charon", "informative"],
  ["Kore", "firm"],
  ["Fenrir", "excitable"],
  ["Leda", "youthful"],
  ["Orus", "firm"],
  ["Aoede", "breezy"],
  ["Callirrhoe", "easygoing"],
  ["Autonoe", "bright"],
  ["Enceladus", "breathy"],
  ["Iapetus", "clear"],
  ["Umbriel", "easygoing"],
  ["Algieba", "smooth"],
  ["Despina", "smooth"],
  ["Erinome", "clear"],
  ["Algenib", "gravelly"],
  ["Rasalgethi", "informative"],
  ["Laomedeia", "upbeat"],
  ["Achernar", "soft"],
  ["Alnilam", "firm"],
  ["Schedar", "even"],
  ["Gacrux", "mature"],
  ["Pulcherrima", "forward"],
  ["Achird", "friendly"],
  ["Zubenelgenubi", "casual"],
  ["Vindemiatrix", "gentle"],
  ["Sadachbia", "lively"],
  ["Sadaltager", "knowledgeable"],
  ["Sulafat", "warm"],
];
export const GEMINI_VOICE_STYLES = [...new Set(GEMINI_VOICES.map(([, style]) => style))];

/** OpenAI's own voices (its API doesn't list them). */
const OPENAI_VOICES = ["alloy", "ash", "ballad", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer", "verse"];

/**
 * What can be chosen for a provider with this key: its speech models as the provider lists them, and its voices
 * (listed by ElevenLabs and by OpenAI-format servers that answer `GET <url>/audio/voices`, as Kokoro and our Edge
 * service do; Gemini's and OpenAI's are fixed lists). A refused key throws, so the person learns it here.
 */
export async function listVoiceOutOptions(
  config: { provider: VoiceOutProviderId; url?: string; apiKey?: string },
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<VoiceOutOptions> {
  const doFetch = options.fetch ?? fetch;
  const get = async (url: string, headers: Record<string, string>) => {
    const res = await doFetch(url, { headers, signal: options.signal ?? AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
    return (await res.json()) as Record<string, unknown>;
  };
  switch (config.provider) {
    case "gemini": {
      if (!config.apiKey) throw new Error("Gemini needs its key.");
      const base = (config.url ?? GEMINI_URL).replace(/\/+$/, "");
      const j = await get(`${base}/models?pageSize=1000`, { "x-goog-api-key": config.apiKey });
      const models = (
        (j.models as { name: string; displayName?: string; supportedGenerationMethods?: string[] }[]) ?? []
      )
        .filter((m) => /tts/i.test(m.name) && (m.supportedGenerationMethods ?? []).includes("generateContent"))
        .map((m) => ({ id: m.name.replace(/^models\//, ""), name: m.displayName ?? m.name }));
      return {
        models,
        voices: GEMINI_VOICES.map(([id, style]) => ({ id, name: id, style })),
        listedModels: true,
        listedVoices: true,
      };
    }
    case "elevenlabs": {
      if (!config.apiKey) throw new Error("ElevenLabs needs its key.");
      const base = (config.url ?? ELEVENLABS_URL).replace(/\/+$/, "");
      const headers = { "xi-api-key": config.apiKey };
      const voicesRes = await doFetch(`${base}/voices`, {
        headers,
        signal: options.signal ?? AbortSignal.timeout(10_000),
      });
      if (!voicesRes.ok) throw await elevenLabsError(voicesRes);
      const [v, m] = await Promise.all([
        voicesRes.json() as Promise<Record<string, unknown>>,
        doFetch(`${base}/models`, { headers, signal: options.signal ?? AbortSignal.timeout(10_000) })
          .then((r) => (r.ok ? r.json() : []))
          .catch(() => []),
      ]);
      type Voice = {
        voice_id: string;
        name: string;
        preview_url?: string;
        labels?: Record<string, string>;
        sharing?: { free_users_allowed?: boolean } | null;
      };
      type Model = { model_id: string; name: string; can_do_text_to_speech?: boolean };
      const voices = ((v.voices as Voice[]) ?? []).map((x) => ({
        id: x.voice_id,
        name: x.name,
        style: [x.labels?.description, x.labels?.accent, x.labels?.gender].filter(Boolean).join(" · ") || undefined,
        previewUrl: x.preview_url,
        ...(x.sharing?.free_users_allowed === false ? { paidOnly: true } : {}),
      }));
      const models = (Array.isArray(m) ? (m as Model[]) : [])
        .filter((x) => x.can_do_text_to_speech !== false)
        .map((x) => ({ id: x.model_id, name: x.name }));
      return { models, voices, listedModels: models.length > 0, listedVoices: true };
    }
    case "openai": {
      if (!config.url) throw new Error("This provider needs its address.");
      const base = config.url.replace(/\/+$/, "");
      const headers: Record<string, string> = config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {};
      const listed = await get(`${base}/models`, headers).catch(() => null);
      const models = ((listed?.data as { id: string }[] | undefined) ?? [])
        .filter((x) => /tts|speech|kokoro|orpheus|playai/i.test(x.id))
        .map((x) => ({ id: x.id, name: x.id }));
      const own = await get(`${base}/audio/voices`, headers).catch(() => null);
      const ownList = (own?.voices ?? own?.data) as
        | (string | { id?: string; name?: string; style?: string })[]
        | undefined;
      const voices = ownList
        ? ownList.map((x) =>
            typeof x === "string"
              ? { id: x, name: x }
              : { id: String(x.id ?? x.name), name: String(x.name ?? x.id), style: x.style },
          )
        : /api\.openai\.com/.test(base)
          ? OPENAI_VOICES.map((id) => ({ id, name: id }))
          : [];
      return { models, voices, listedModels: models.length > 0, listedVoices: voices.length > 0 };
    }
  }
}

/** Linear resampling of 16-bit mono PCM: good enough for speech on a small speaker. */
export function resamplePcm16(pcm: Uint8Array, from: number, to: number): Uint8Array {
  const input = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2));
  const length = Math.floor((input.length * to) / from);
  const out = new Int16Array(length);
  const step = from / to;
  for (let i = 0; i < length; i++) {
    const pos = i * step;
    const j = Math.floor(pos);
    const frac = pos - j;
    const a = input[j] ?? 0;
    const b = input[j + 1] ?? a;
    out[i] = Math.round(a + (b - a) * frac);
  }
  return new Uint8Array(out.buffer);
}

/** A WAV file around 16-bit mono PCM (what the gadget records), for the speech engines. */
export function wavOfPcm16(pcm: Uint8Array, sampleRate: number): Uint8Array {
  const header = new DataView(new ArrayBuffer(44));
  const text = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) header.setUint8(offset + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  header.setUint32(4, 36 + pcm.byteLength, true);
  text(8, "WAVE");
  text(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, "data");
  header.setUint32(40, pcm.byteLength, true);
  const out = new Uint8Array(44 + pcm.byteLength);
  out.set(new Uint8Array(header.buffer), 0);
  out.set(pcm, 44);
  return out;
}
