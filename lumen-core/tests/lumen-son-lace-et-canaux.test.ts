import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import type { MatroskaFile, MediaSample } from "@lumen/engine/matroska";
import type { ByteSource } from "@lumen/engine/byteSource";

// Deux défauts du son décodé ici (24/12/2026) : l'AAC en WebAssembly perdait les blocs laçés après un
// saut, et un lot qui traverse un changement de canaux sortait en bruit. Les échantillons sont donnés
// tels quels ; les décodeurs sont les vrais, sauf celui de l'AC-3, qui rend un lot mélangé.

let samples: MediaSample[] = [];
vi.mock("@lumen/engine/mediaFile", async (original) => ({
  ...(await original<typeof import("@lumen/engine/mediaFile")>()),
  createSampleReader: () => {
    const queue = [...samples];
    return { next: async () => queue.shift() ?? null, seekTo: () => {} };
  },
}));

const wasmDecode = vi.fn();
vi.mock("@lumen/engine/truehd/truehdDecoder", async (original) => ({
  ...(await original<typeof import("@lumen/engine/truehd/truehdDecoder")>()),
  openAc3DtsDecoder: async () => ({ thread: "principal", decode: wasmDecode, reset: () => {}, close: () => {} }),
}));

const SOURCE: ByteSource = { size: 1000, read: async () => new Uint8Array(0), close: () => {} };

function fileWith(codecId: string, channels: number, codecPrivate: Uint8Array | null, defaultDurationNs: number | null = null): MatroskaFile {
  const common = { language: "fra", name: null, isDefault: true, isForced: false, isHearingImpaired: false, isEnabled: true };
  return {
    timestampScaleNs: 1_000_000, durationSeconds: 60, cues: [], segmentDataStart: 0, segmentEnd: 1000, firstClusterOffset: 0,
    tracks: [
      { ...common, number: 1, type: "video", codecId: "V_MPEGH/ISO/HEVC", codecPrivate: null, defaultDurationNs: null, video: { width: 1920, height: 1080 } },
      { ...common, number: 2, type: "audio", codecId, codecPrivate, defaultDurationNs, audio: { sampleRate: 48000, channels } },
    ],
  };
}
const sound = (timestampUs: number, data: Uint8Array): MediaSample => ({ trackNumber: 2, timestampUs, durationUs: null, isKey: true, data });

afterEach(() => {
  samples = [];
  wasmDecode.mockReset();
});

describe("l'AAC décodé en WebAssembly, blocs laçés", () => {
  /** AudioSpecificConfig AAC-LC, 48 kHz, trois canaux. */
  const ASC = new Uint8Array([0x11, 0x98]);
  /** Les trames ADTS du fichier d'essai, sans leur en-tête. */
  const frames = (() => {
    const bytes = new Uint8Array(readFileSync("tests/fixtures/aac/trois-canaux.aac"));
    const out: Uint8Array[] = [];
    for (let at = 0; at + 7 <= bytes.length; ) {
      const size = ((bytes[at + 3] & 3) << 11) | (bytes[at + 4] << 3) | (bytes[at + 5] >> 5);
      out.push(bytes.subarray(at + (bytes[at + 1] & 1 ? 7 : 9), at + size));
      at += size;
    }
    return out;
  })();
  const FRAME_US = (1024 / 48000) * 1e6;

  async function heardFrom(fromSeconds: number, perBlock: number) {
    samples = frames.map((data, i) => sound(Math.round(Math.floor(i / perBlock) * perBlock * FRAME_US), data));
    const { openWasmAacTrack } = await import("@lumen/engine/aac/aacWasmAudio");
    const track = await openWasmAacTrack(SOURCE, 2, fileWith("A_AAC", 3, ASC, Math.round(FRAME_US * 1000)));
    const pcm = new Map<number, number>();
    for await (const block of track.samples(fromSeconds)) {
      const at = Math.round(block.timestampSeconds * 48000);
      block.planes[0].forEach((v, i) => pcm.set(at + i, v));
    }
    track.close();
    return pcm;
  }

  it("un saut au milieu d'un bloc de huit trames rend le même son que sans laçage", async () => {
    expect(frames.length).toBeGreaterThanOrEqual(16);
    const from = (12 * 1024) / 48000;
    const [plain, laced] = [await heardFrom(from, 1), await heardFrom(from, 8)];
    const first = Math.min(...plain.keys());
    expect(first).toBeLessThanOrEqual(12 * 1024 + 2);
    // Le même instant de départ (à l'arrondi près), et les mêmes échantillons ensuite.
    expect(Math.abs(Math.min(...laced.keys()) - first)).toBeLessThanOrEqual(2);
    expect(laced.size).toBe(plain.size);
    const [a, b] = [plain, laced].map((m) => [...m.entries()].sort((x, y) => x[0] - y[0]).map(([, v]) => v));
    expect(b).toEqual(a);
  });
});

describe("un lot AC-3 qui passe de la stéréo au 5.1", () => {
  it("chaque trame sort avec ses canaux, ses échantillons et sa fréquence", async () => {
    const at = (frame: number, channel: number, f: number) => frame * 100 + channel * 10 + f;
    const shape = [2, 2, 6];
    const pcm: number[] = [];
    shape.forEach((channels, frame) => {
      for (let f = 0; f < 4; f++) for (let c = 0; c < channels; c++) pcm.push(at(frame, c, f));
    });
    wasmDecode.mockResolvedValue({
      pcm: Float32Array.from(pcm), frames: Int32Array.from([4, 4, 4]), channels: 6, sampleRate: 48000, errors: 0,
      mixed: { channels: Int32Array.from(shape), sampleRates: Int32Array.from([48000, 48000, 48000]) },
    });
    samples = [0, 32_000, 64_000].map((us) => sound(us, new Uint8Array([1])));
    const { openOwnAudioTrack } = await import("@lumen/engine/ownAudio");
    const track = await openOwnAudioTrack(SOURCE, fileWith("A_AC3", 6, null), 2);
    const out = [];
    for await (const block of track.samples(0)) out.push(block);
    expect(out.map((b) => b.planes.length)).toEqual(shape);
    out.forEach((b, frame) => b.planes.forEach((plane, c) => expect([...plane]).toEqual([0, 1, 2, 3].map((f) => at(frame, c, f)))));
  });
});
