import { afterEach, describe, expect, it, vi } from "vitest";
import { askVorbis, vorbisOpener, vorbisTranscodable } from "@lumen/engine/vorbisAudio";
import { decodedFrom, type DemuxedAudioPacket } from "@lumen/engine/audioDemux";
import { __testing } from "@lumen/engine/ownAudio";

const track = (channels: number, priv: Uint8Array | null = new Uint8Array([2, 1, 1])) =>
  ({ number: 2, type: "audio", codecId: "A_VORBIS", codecPrivate: priv, audio: { channels, sampleRate: 48000 } }) as never;
const browser = (supported: boolean, userAgent = "Mozilla/5.0 Chrome/161.0") => {
  vi.stubGlobal("AudioDecoder", { isConfigSupported: async () => ({ supported }) });
  vi.stubGlobal("navigator", { userAgent, vendor: userAgent.includes("Chrome") ? "Google Inc." : "Apple Computer, Inc.", maxTouchPoints: 0 });
};
afterEach(() => vi.unstubAllGlobals());

describe("une piste Vorbis", () => {
  it("reste refusée tant que le navigateur n'a pas dit oui", async () => {
    browser(false);
    const t = track(2);
    expect(vorbisTranscodable(t)).toBe(false);
    await askVorbis(t);
    expect(vorbisTranscodable(t)).toBe(false);
  });

  it("passe en mono, en stéréo, en 3.0 et en 5.1 mesurés, pas dans les autres dispositions ni sans en-tête", async () => {
    browser(true);
    const answer = async (t: never) => (await askVorbis(t), vorbisTranscodable(t));
    for (const n of [1, 2, 3, 6]) expect(await answer(track(n))).toBe(true);
    for (const n of [4, 5, 7, 8]) expect(await answer(track(n))).toBe(false);
    expect(await answer(track(2, null))).toBe(false);
  });

  it("n'ouvre pas le 5.1 sur Safari, où l'ordre n'est pas mesuré", async () => {
    browser(true, "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15");
    const [stereo, surround] = [track(2), track(6)];
    await askVorbis(stereo);
    await askVorbis(surround);
    expect(vorbisTranscodable(stereo)).toBe(true);
    expect(vorbisTranscodable(surround)).toBe(false);
  });
});

describe("le calage du Vorbis", () => {
  /** Chromium : rien pour le premier paquet, puis des instants comptés depuis lui. Firefox : une trame vide, puis les vrais. */
  const decoderOf = (kind: "chromium" | "firefox") =>
    class {
      state = "configured";
      decodeQueueSize = 0;
      private n = 0;
      private clock = 0;
      constructor(private readonly init: { output: (data: unknown) => void }) {}
      addEventListener() {}
      configure() {}
      async flush() {}
      reset() {
        this.n = 0;
      }
      close() {}
      decode(chunk: { timestamp: number }) {
        if (this.n++ === 0) {
          this.clock = chunk.timestamp;
          if (kind === "firefox") this.emit(chunk.timestamp, 0);
          return;
        }
        this.emit(kind === "chromium" ? this.clock : chunk.timestamp, 960);
        this.clock += 20_000;
      }
      private emit(timestamp: number, frames: number) {
        this.init.output({
          timestamp,
          numberOfFrames: frames,
          numberOfChannels: 1,
          sampleRate: 48000,
          copyTo: () => {
            if (frames === 0) throw new RangeError("Frame offset of 0 greater or equal than frame count 0");
          },
          close() {},
        });
      }
    };

  for (const kind of ["chromium", "firefox"] as const) {
    it.each([
      ["donne au premier son l'instant du deuxième paquet", [10, 10.02, 10.04], [10.02, 10.04]],
      ["reprend l'instant du fichier après un trou", [10, 10.02, 10.04, 11, 11.02], [10.02, 10.04, 11.02]],
    ])(`%s (${kind})`, async (_name, instants, expected) => {
      vi.stubGlobal("AudioDecoder", decoderOf(kind));
      vi.stubGlobal("EncodedAudioChunk", class { timestamp: number; constructor(i: { timestamp: number }) { this.timestamp = i.timestamp; } });
      const packets = (async function* (): AsyncGenerator<DemuxedAudioPacket> {
        for (const timestamp of instants) yield { data: new Uint8Array(1), timestamp, duration: 0.02 };
      })();
      const at: number[] = [];
      for await (const f of decodedFrom(packets, vorbisOpener(__testing.webCodecsOpener({ codec: "vorbis", sampleRate: 48000, numberOfChannels: 1 }), 48000), 0, 48000)) at.push(f.timestampSeconds);
      expect(at).toEqual(expected);
    });
  }
});
