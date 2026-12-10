/**
 * Opus for a voice gadget, both ways: about a tenth of 16-bit PCM at 16 kHz (24 kbps against 256), so a reply and
 * what the person says fit a phone's mobile data. Encoded by the host's libopus (Xiph, BSD-3-Clause) through `bun:ffi`, with no package: where
 * the library is missing, `loadOpus` answers null and the speech goes as PCM, as it did before.
 */

/** One 40 ms frame per packet: few packets a second, and the most Opus keeps in one frame at speech quality. */
export const OPUS_FRAME_MS = 40;
export const OPUS_BITRATE = 24_000;

const APPLICATION_VOIP = 2048;
const SET_BITRATE_REQUEST = 4002;
const MAX_PACKET = 1500;

export interface OpusEncoder {
  /** Samples per packet at the encoder's rate. */
  frameSamples: number;
  /** One packet of `frameSamples` samples of 16-bit mono PCM (a shorter last frame is padded with silence). */
  encode(pcm: Int16Array): Uint8Array;
  close(): void;
}

export interface OpusDecoder {
  /** One packet back to 16-bit mono PCM (up to 120 ms); a packet it cannot read throws. */
  decode(packet: Uint8Array): Int16Array;
  close(): void;
}

export interface Opus {
  encoder(rate: number, bitrate?: number): OpusEncoder;
  decoder(rate: number): OpusDecoder;
}

const LIBRARIES = ["libopus.so.0", "libopus.so", "libopus.0.dylib", "libopus.dylib"];
let loaded: Promise<Opus | null> | null = null;

/** The host's libopus, or null when it has none (then speech stays PCM). Loaded once. */
export function loadOpus(): Promise<Opus | null> {
  loaded ??= open().catch(() => null);
  return loaded;
}

async function open(): Promise<Opus | null> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const symbols = {
    opus_encoder_create: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
    // Variadic in C: one int argument after the request, which Linux's calling conventions pass like a fixed one.
    opus_encoder_ctl: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    opus_encode: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32],
      returns: FFIType.i32,
    },
    opus_encoder_destroy: { args: [FFIType.ptr], returns: FFIType.void },
    opus_decoder_create: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.ptr },
    opus_decode: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i32],
      returns: FFIType.i32,
    },
    opus_decoder_destroy: { args: [FFIType.ptr], returns: FFIType.void },
  } as const;
  let lib: ReturnType<typeof dlopen<typeof symbols>> | null = null;
  for (const name of LIBRARIES) {
    try {
      lib = dlopen(name, symbols);
      break;
    } catch {
      // the next name
    }
  }
  if (!lib) return null;
  const fns = lib.symbols;
  return {
    encoder(rate, bitrate = OPUS_BITRATE) {
      const error = new Int32Array(1);
      const state = fns.opus_encoder_create(rate, 1, APPLICATION_VOIP, ptr(error));
      if (!state || error[0] !== 0) throw new Error(`Opus encoder for ${rate} Hz unavailable (${error[0]})`);
      fns.opus_encoder_ctl(state, SET_BITRATE_REQUEST, bitrate);
      const frameSamples = (rate * OPUS_FRAME_MS) / 1000;
      const frame = new Int16Array(frameSamples);
      const out = new Uint8Array(MAX_PACKET);
      let open = true;
      return {
        frameSamples,
        encode(pcm) {
          if (!open) throw new Error("Opus encoder closed");
          frame.fill(0);
          frame.set(pcm.subarray(0, frameSamples));
          const n = fns.opus_encode(state, ptr(frame), frameSamples, ptr(out), MAX_PACKET);
          if (n < 0) throw new Error(`Opus encode failed (${n})`);
          return out.slice(0, n);
        },
        close() {
          if (open) fns.opus_encoder_destroy(state);
          open = false;
        },
      };
    },
    decoder(rate) {
      const error = new Int32Array(1);
      const state = fns.opus_decoder_create(rate, 1, ptr(error));
      if (!state || error[0] !== 0) throw new Error(`Opus decoder for ${rate} Hz unavailable (${error[0]})`);
      // 120 ms, the longest a packet holds.
      const most = (rate * 120) / 1000;
      const pcm = new Int16Array(most);
      let open = true;
      return {
        decode(packet) {
          if (!open) throw new Error("Opus decoder closed");
          if (packet.byteLength === 0 || packet.byteLength > MAX_PACKET) throw new Error("Not an Opus packet");
          const n = fns.opus_decode(state, ptr(packet), packet.byteLength, ptr(pcm), most, 0);
          if (n < 0) throw new Error(`Opus decode failed (${n})`);
          return pcm.slice(0, n);
        },
        close() {
          if (open) fns.opus_decoder_destroy(state);
          open = false;
        },
      };
    },
  };
}
