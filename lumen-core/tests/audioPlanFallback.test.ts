import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudioTranscoder, chooseTranscodePlan, forgetBitrateCeilings, knownTranscodePlan, transcodeTargetCodec } from "@lumen/engine/audioTranscode";
import { errorCode } from "@lumen/engine/errorCode";

// L'encodeur ment : `isConfigSupported` dit oui, l'usage dit « Encoding failed » (AAC 5.1 de WebKit sous Linux,
// 29/12/2026). Le plan suivant est essayé pour de vrai, et retenu pour la page.
vi.mock("@lumen/engine/softwareAudio", () => ({
  SoftwareAudioTrack: {
    open: async () => ({ format: { sampleRate: 48000, numberOfChannels: 6 }, samples: () => blocks(), close: () => {} }),
  },
}));
async function* blocks() {
  const planes = Array.from({ length: 6 }, () => new Float32Array(1024));
  for (let i = 0; i < 40; i++) yield { planes, sampleRate: 48000, timestampSeconds: (i * 1024) / 48000 };
}

const SAFARI = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15";
const LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:155.0) Gecko/20100101 Firefox/155.0";
const opusHead = (channels: number, family: number) =>
  Uint8Array.from([...new TextEncoder().encode("OpusHead"), 1, channels, 56, 1, 0x80, 0xbb, 0, 0, 0, 0, family, ...(family ? [channels, 0, ...Array(channels).keys()] : [])]);

let asked: string[];
let configured: string[];
let failing: (config: AudioEncoderConfig) => boolean;
let family: number;

const name = (c: AudioEncoderConfig) => `${c.codec}/${c.numberOfChannels}`;
class Encoder {
  static async isConfigSupported(config: AudioEncoderConfig) {
    asked.push(name(config));
    return { supported: true, config };
  }
  encodeQueueSize = 0;
  private config!: AudioEncoderConfig;
  constructor(private readonly init: AudioEncoderInit) {}
  configure(config: AudioEncoderConfig) {
    this.config = config;
    configured.push(name(config));
  }
  encode(data: { timestamp: number }) {
    if (failing(this.config)) return this.init.error(new DOMException("Encoding failed", "EncodingError"));
    const { codec, numberOfChannels: n } = this.config;
    const description = codec === "opus" ? opusHead(n, n > 2 ? family : 0) : Uint8Array.from([0x11, 0x80 | (n << 3)]);
    this.init.output({ timestamp: data.timestamp, duration: 21333, byteLength: 1, copyTo: () => {} } as never, { decoderConfig: { description } } as never);
  }
  close() {}
}

const track = { number: 2, codecId: "A_DTS", audio: { sampleRate: 48000, channels: 6 } };
const open = () => AudioTranscoder.open({} as never, track as never);
const channelsIn = (entry: Uint8Array) => new DataView(entry.buffer, entry.byteOffset).getUint16(24);

beforeEach(() => {
  forgetBitrateCeilings();
  asked = [];
  configured = [];
  failing = () => false;
  family = 1;
  vi.stubGlobal("window", { ManagedMediaSource: { isTypeSupported: () => true } });
  vi.stubGlobal("navigator", { userAgent: LINUX });
  vi.stubGlobal("AudioEncoder", Encoder);
  vi.stubGlobal(
    "AudioData",
    class {
      timestamp: number;
      constructor(init: { timestamp: number }) {
        this.timestamp = init.timestamp;
      }
      close() {}
    }
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("le plan audio suivant, quand l'encodeur a menti", () => {
  it("rien n'échoue : les mêmes questions et les mêmes encodeurs qu'avant", async () => {
    const transcoder = await open();
    // Une question pour le plan, cinq pour l'échelle des débits ; un encodeur pour l'amorçage, un pour le saut.
    expect(asked).toEqual(Array(6).fill("mp4a.40.2/6"));
    expect(configured).toEqual(["mp4a.40.2/6", "mp4a.40.2/6"]);
    expect([transcoder.codecString, transcoder.channels]).toEqual(["mp4a.40.2", 6]);
  });

  it("l'AAC 5.1 échoue : l'Opus 5.1 prend la suite, et tout ce qui décrit la piste le dit", async () => {
    failing = (c) => c.codec !== "opus";
    const transcoder = await open();
    expect([transcoder.codecString, transcoder.channels, channelsIn(transcoder.sampleEntry)]).toEqual(["opus", 6, 6]);
    expect(knownTranscodePlan(48000, 6)).toEqual({ codec: "opus", channels: 6 });
    expect(transcodeTargetCodec()).toBe("opus");
    expect((await transcoder.framesUpTo(0.2)).length).toBeGreaterThan(0);
  });

  it("un Opus 5.1 sans disposition est écarté : la stéréo, retenue pour la piste suivante et le saut", async () => {
    failing = (c) => c.codec !== "opus" && c.numberOfChannels === 6;
    family = 255;
    await chooseTranscodePlan(48000, 8); // une piste 7.1 du même fichier, demandée avant l'échec
    const transcoder = await open();
    expect([transcoder.codecString, transcoder.channels, channelsIn(transcoder.sampleEntry)]).toEqual(["mp4a.40.2", 2, 2]);
    expect(knownTranscodePlan(48000, 6)).toEqual({ codec: "mp4a.40.2", channels: 2 });
    configured = [];
    transcoder.seekTo(5);
    await open();
    expect(new Set(configured)).toEqual(new Set(["mp4a.40.2/2"]));
  });

  it("sur un système Apple, l'Opus multicanal n'est jamais pris en remplacement : son ordre n'y est pas mesuré", async () => {
    vi.stubGlobal("navigator", { userAgent: SAFARI });
    failing = (c) => c.codec !== "opus" && c.numberOfChannels === 6;
    expect((await open()).channels).toBe(2);
  });

  it("rien ne marche : l'erreur d'avant, et l'ouverture suivante essaie de nouveau", async () => {
    failing = () => true;
    const error = await open().catch((e: Error) => e);
    expect((error as Error).message).toBe("Encodage audio refusé : Encoding failed");
    expect(errorCode(error)).toBe("audio-conversion-failed");
    expect(new Set(configured)).toEqual(new Set(["mp4a.40.2/6", "opus/6", "mp4a.40.2/2", "opus/2"]));
    failing = () => false;
    expect((await open()).channels).toBe(6);
  });
});
