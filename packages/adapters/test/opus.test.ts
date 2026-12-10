import { expect, test } from "bun:test";
import { loadOpus, OPUS_FRAME_MS } from "../src/opus";

test("libopus, where the host has it, makes small 40 ms packets", async () => {
  const opus = await loadOpus();
  if (!opus) return; // no libopus here: speech stays PCM, nothing to check
  const encoder = opus.encoder(16_000);
  expect(encoder.frameSamples).toBe((16_000 * OPUS_FRAME_MS) / 1000);
  const tone = new Int16Array(encoder.frameSamples).map((_, i) => Math.round(Math.sin(i / 5) * 8000));
  let bytes = 0;
  for (let i = 0; i < 25; i++) bytes += encoder.encode(tone).byteLength;
  encoder.close();
  // 25 packets are one second: about 24 kbps, against 256 kbps of PCM.
  expect(bytes).toBeGreaterThan(500);
  expect(bytes).toBeLessThan(6000);
});

test("what the encoder makes, the decoder turns back into speech of the same length", async () => {
  const opus = await loadOpus();
  if (!opus) return;
  const encoder = opus.encoder(16_000);
  const decoder = opus.decoder(16_000);
  const tone = new Int16Array(encoder.frameSamples).map((_, i) => Math.round(Math.sin(i / 5) * 8000));
  let samples = 0;
  let loud = 0;
  for (let i = 0; i < 10; i++) {
    const pcm = decoder.decode(encoder.encode(tone));
    samples += pcm.length;
    for (const v of pcm) loud = Math.max(loud, Math.abs(v));
  }
  encoder.close();
  decoder.close();
  expect(samples).toBe(10 * encoder.frameSamples);
  expect(loud).toBeGreaterThan(2000);
  expect(() => opus.decoder(16_000).decode(new Uint8Array(0))).toThrow();
});
