import { describe, expect, test } from "bun:test";
import {
  createElevenLabsVoiceOut,
  createGeminiVoiceOut,
  createOpenAiVoiceOut,
  createPcmResampler,
  createVoiceOut,
  listVoiceOutOptions,
  pcmOfWav,
  resamplePcm16,
  VoiceOutError,
  type VoiceOutFailure,
  wavOfPcm16,
} from "../src/voice-out";

const pcm = (n: number) => new Uint8Array(new Int16Array(n).fill(1000).buffer);

function fakeFetch(answer: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("openai: the OpenAI format, resampled from the server's rate", async () => {
  const f = fakeFetch(() => new Response(pcm(240), { headers: { "x-sample-rate": "24000" } }));
  const voice = createOpenAiVoiceOut({ baseUrl: "http://tts.example/v1/", apiKey: "k", voice: "nova", fetch: f.fn });
  const out = await voice.speak("Oi", { sampleRate: 16_000 });
  expect(f.calls[0]?.url).toBe("http://tts.example/v1/audio/speech");
  expect((f.calls[0]?.init.headers as Record<string, string> | undefined)?.Authorization).toBe("Bearer k");
  expect(out.byteLength).toBe(160 * 2);
});

test("gemini: base64 PCM from generateContent, at the rate its type says", async () => {
  const audio = Buffer.from(pcm(240)).toString("base64");
  const f = fakeFetch(() =>
    Response.json({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: audio } }] } },
      ],
    }),
  );
  const out = await createGeminiVoiceOut({ apiKey: "g", voice: "Puck", fetch: f.fn }).speak("Oi", {
    sampleRate: 16_000,
  });
  expect(f.calls[0]?.url).toContain("/models/gemini-3.8-flash-lite-tts:generateContent");
  expect((f.calls[0]?.init.headers as Record<string, string> | undefined)?.["x-goog-api-key"]).toBe("g");
  expect(JSON.parse(String(f.calls[0]?.init.body)).generationConfig.speechConfig.voiceConfig.voice).toBe("Puck");
  expect(out.byteLength).toBe(160 * 2);
});

test("elevenlabs: raw PCM at the rate asked, by voice id", async () => {
  const f = fakeFetch(() => new Response(pcm(160)));
  const out = await createElevenLabsVoiceOut({ apiKey: "e", voice: "abc", fetch: f.fn }).speak("Oi", {
    sampleRate: 16_000,
  });
  expect(f.calls[0]?.url).toBe("https://api.elevenlabs.io/v1/text-to-speech/abc?output_format=pcm_16000");
  expect(out.byteLength).toBe(160 * 2);
});

test("a provider without what it needs has no voice", () => {
  expect(createVoiceOut({ provider: "openai" })).toBeNull();
  expect(createVoiceOut({ provider: "gemini" })).toBeNull();
  expect(createVoiceOut({ provider: "elevenlabs", apiKey: "e" })).toBeNull();
});

test("helpers: resampling and the WAV header", () => {
  expect(resamplePcm16(pcm(300), 24_000, 16_000).byteLength).toBe(200 * 2);
  const wav = wavOfPcm16(pcm(10), 16_000);
  expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
  expect(wav.byteLength).toBe(44 + 20);
});

test("gemini 3.x: a WAV file in the answer is opened, at its own rate", async () => {
  const audio = Buffer.from(wavOfPcm16(pcm(240), 24_000)).toString("base64");
  const f = fakeFetch(() =>
    Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: audio } }] } }] }),
  );
  const out = await createGeminiVoiceOut({ apiKey: "g", fetch: f.fn }).speak("Oi", { sampleRate: 16_000 });
  expect(out.byteLength).toBe(160 * 2);
  expect(pcmOfWav(new Uint8Array([1, 2, 3]))).toBeNull();
});

test("gemini 2.x: the voice as a prebuilt voice", async () => {
  const f = fakeFetch(() =>
    Response.json({
      candidates: [{ content: { parts: [{ inlineData: { data: Buffer.from(pcm(10)).toString("base64") } }] } }],
    }),
  );
  await createGeminiVoiceOut({ apiKey: "g", model: "gemini-2.5-pro-preview-tts", voice: "Kore", fetch: f.fn }).speak(
    "Oi",
    {
      sampleRate: 24_000,
    },
  );
  const body = JSON.parse(String(f.calls[0]?.init.body));
  expect(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe("Kore");
});

describe("streamed speech", () => {
  test("the resampler gives the same samples whatever the pieces", () => {
    const pcm = new Int16Array(301).map((_, i) => Math.round(Math.sin(i / 7) * 10_000));
    const bytes = new Uint8Array(pcm.buffer);
    const whole = resamplePcm16(bytes, 24_000, 16_000);
    const next = createPcmResampler(24_000, 16_000);
    const parts: Uint8Array[] = [];
    for (let at = 0; at < bytes.byteLength; at += 37) parts.push(next(bytes.subarray(at, at + 37)));
    const joined = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      joined.set(p, at);
      at += p.byteLength;
    }
    const a = new Int16Array(whole.buffer, whole.byteOffset, whole.byteLength / 2);
    const b = new Int16Array(joined.buffer);
    expect(Math.abs(a.length - b.length)).toBeLessThanOrEqual(1);
    for (let i = 0; i < Math.min(a.length, b.length); i++)
      expect(Math.abs((a[i] ?? 0) - (b[i] ?? 0))).toBeLessThanOrEqual(1);
  });

  test("Gemini's events come out as PCM at the rate asked", async () => {
    const piece = (n: number) => Buffer.from(new Uint8Array(new Int16Array(n).fill(1000).buffer)).toString("base64");
    const event = (data: string) =>
      `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/l16; rate=24000", data } }] } }] })}\r\n\r\n`;
    const body = event(piece(240)) + event(piece(240));
    let asked = "";
    const voice = createGeminiVoiceOut({
      apiKey: "k",
      fetch: (async (url: string) => {
        asked = url;
        return new Response(body);
      }) as unknown as typeof fetch,
    });
    let bytes = 0;
    for await (const pcm of voice.stream("Oi", { sampleRate: 16_000 })) bytes += pcm.byteLength;
    expect(asked).toContain(":streamGenerateContent?alt=sse");
    expect(Math.abs(bytes - 320 * 2)).toBeLessThanOrEqual(4);
  });
});

test("an agent's own voice replaces the server's, on every provider", async () => {
  const audio = Buffer.from(pcm(240)).toString("base64");
  const g = fakeFetch(() =>
    Response.json({
      candidates: [
        { content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: audio } }] } },
      ],
    }),
  );
  const gemini = createGeminiVoiceOut({ apiKey: "g", voice: "Kore", fetch: g.fn });
  await gemini.speak("Oi", { sampleRate: 16_000, voice: "Achird" });
  await gemini.speak("Oi", { sampleRate: 16_000 });
  const said = g.calls.map((c) => JSON.parse(String(c.init.body)).generationConfig.speechConfig.voiceConfig.voice);
  expect(said).toEqual(["Achird", "Kore"]);

  const o = fakeFetch(() => new Response(pcm(160), { headers: { "x-sample-rate": "16000" } }));
  await createOpenAiVoiceOut({ baseUrl: "http://tts.example/v1", voice: "nova", fetch: o.fn }).speak("Oi", {
    sampleRate: 16_000,
    voice: "pt-BR-AntonioNeural",
  });
  expect(JSON.parse(String(o.calls[0]?.init.body)).voice).toBe("pt-BR-AntonioNeural");

  const e = fakeFetch(() => new Response(pcm(160)));
  await createElevenLabsVoiceOut({ apiKey: "e", voice: "abc", fetch: e.fn }).speak("Oi", {
    sampleRate: 16_000,
    voice: "xyz",
  });
  expect(e.calls[0]?.url).toContain("/text-to-speech/xyz?");
});

describe("elevenlabs says why it refused", () => {
  const refusal = (status: number, detail: Record<string, string>) => () => Response.json({ detail }, { status });
  const speakWith = async (answer: () => Response) => {
    const f = fakeFetch(answer);
    return createElevenLabsVoiceOut({ apiKey: "e", voice: "abc", fetch: f.fn })
      .speak("Oi", { sampleRate: 16_000 })
      .catch((e: unknown) => e);
  };

  test("its code names the fix: the key, a permission, credit, a paid voice, a voice that's gone, busy, blocked", async () => {
    const cases: [number, Record<string, string>, VoiceOutFailure][] = [
      [401, { type: "authentication_error", code: "invalid_api_key" }, "key_invalid"],
      [403, { type: "authorization_error", code: "insufficient_permissions" }, "key_permissions"],
      [402, { type: "payment_required", code: "insufficient_credits" }, "no_credit"],
      [403, { type: "authorization_error", code: "voice_access_denied" }, "voice_paid"],
      [404, { type: "not_found", code: "voice_not_found" }, "voice_missing"],
      [429, { type: "rate_limit_error", code: "concurrent_limit_exceeded" }, "busy"],
      // The older body: `status` only.
      [401, { status: "missing_permissions", message: "missing voices_read" }, "key_permissions"],
      [401, { status: "detected_unusual_activity" }, "blocked"],
    ];
    for (const [status, detail, failure] of cases) {
      const error = await speakWith(refusal(status, detail));
      expect(error).toBeInstanceOf(VoiceOutError);
      // The detail beside the reason, so a failing case names its code.
      expect([detail, (error as VoiceOutError).failure]).toEqual([detail, failure]);
      expect((error as VoiceOutError).status).toBe(status);
    }
  });

  test("a refusal it doesn't word, or no body at all, has no reason: the app says the plain failure", async () => {
    const unknown = await speakWith(refusal(400, { code: "text_too_long" }));
    expect((unknown as VoiceOutError).failure).toBeUndefined();
    const bare = await speakWith(() => new Response("upstream", { status: 502 }));
    expect(bare).toBeInstanceOf(VoiceOutError);
    expect((bare as VoiceOutError).failure).toBeUndefined();
  });

  test("listing with a key that can't read voices says so too", async () => {
    const f = fakeFetch(refusal(403, { code: "insufficient_permissions" }));
    const error = await listVoiceOutOptions({ provider: "elevenlabs", apiKey: "e" }, { fetch: f.fn }).catch(
      (e: unknown) => e,
    );
    expect((error as VoiceOutError).failure).toBe("key_permissions");
  });
});

test("elevenlabs: a library voice its owner keeps from free accounts is listed as paid only", async () => {
  const f = fakeFetch(() =>
    Response.json({
      voices: [
        { voice_id: "p1", name: "Premade", category: "premade" },
        { voice_id: "l1", name: "Keren", category: "professional", sharing: { free_users_allowed: false } },
        { voice_id: "l2", name: "Open", category: "professional", sharing: { free_users_allowed: true } },
      ],
    }),
  );
  const { voices } = await listVoiceOutOptions({ provider: "elevenlabs", apiKey: "e" }, { fetch: f.fn });
  expect(voices.map((v) => [v.id, v.paidOnly ?? false])).toEqual([
    ["p1", false],
    ["l1", true],
    ["l2", false],
  ]);
});
