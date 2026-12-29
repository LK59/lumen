import { describe, it, expect } from "vitest";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import type { DemuxedAudioPacket } from "@lumen/engine/audioDemux";
import type { MatroskaFile, MatroskaTrack } from "@lumen/engine/matroska";
import { createSampleReader, openMediaFile } from "@lumen/engine/mediaFile";
import { mp4Pcm, pcmBlocks, pcmTrackKnown } from "@lumen/engine/pcmAudio";
import { audioDelivery, unifiedAudioChannels } from "@lumen/engine/remuxer";
import { SoftwareAudioTrack } from "@lumen/engine/softwareAudio";

// Le PCM (29/12/2026) : converti ici depuis longtemps, jamais demandé par le lecteur. Ce qui est lu, ce qui est refusé, et ce que
// coûte un gros bloc.
const track = (codecId: string, channels: number, bitDepth?: number): MatroskaTrack =>
  ({ number: 2, type: "audio", codecId, codecPrivate: null, audio: { sampleRate: 48000, channels, bitDepth } }) as MatroskaTrack;

describe("PCM — les pistes prises et les pistes refusées", () => {
  it("les formats de Matroska se ré-encodent", () => {
    for (const [id, bits] of [["A_PCM/INT/LIT", 16], ["A_PCM/INT/LIT", 24], ["A_PCM/INT/BIG", 16], ["A_PCM/FLOAT/IEEE", 32]] as const) {
      expect(audioDelivery(track(id, 2, bits))).toBe("transcode");
    }
  });

  it("une disposition que le nombre de canaux ne dit pas est refusée", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8].filter((n) => pcmTrackKnown(track("A_PCM/INT/LIT", n, 24)))).toEqual([1, 2, 6, 8]);
  });

  it("une profondeur absente ou inconnue est refusée, jamais supposée", () => {
    for (const bits of [undefined, 12, 20, 64]) expect(audioDelivery(track("A_PCM/INT/LIT", 2, bits))).toBe("none");
    expect(audioDelivery(track("A_PCM/FLOAT/IEEE", 2, 16))).toBe("none");
  });

  it("ne change pas les canaux des autres pistes ré-encodées du fichier", () => {
    const dts = { ...track("A_DTS", 2), number: 1 };
    const file = { tracks: [dts, track("A_PCM/INT/LIT", 6, 24)] } as MatroskaFile;
    expect(unifiedAudioChannels(file)).toBeNull();
  });
});

describe("PCM — des blocs d'une trame AAC, quelle que soit la taille de ceux du fichier", () => {
  async function* from(...packets: DemuxedAudioPacket[]) {
    yield* packets;
  }
  const collect = async (...packets: DemuxedAudioPacket[]) => {
    const out: DemuxedAudioPacket[] = [];
    for await (const p of pcmBlocks(from(...packets), 4, 48000)) out.push(p);
    return out;
  };

  it("dix secondes d'un bloc : des vues sur ses octets, bout à bout, sans copie", async () => {
    const data = new Uint8Array(480_000 * 4);
    const out = await collect({ data, timestamp: 5, duration: 10 });
    expect(out).toHaveLength(Math.ceil(480_000 / 1024));
    expect(out.every((p) => p.data.buffer === data.buffer)).toBe(true);
    expect(out[37].timestamp).toBeCloseTo(5 + (37 * 1024) / 48000, 9);
  });

  it("des blocs de 5 ms sont joints, dans l'ordre, sans suivre l'arrondi de leurs instants", async () => {
    const small = Array.from({ length: 64 }, (_, i) => ({
      data: new Uint8Array(240 * 4).fill(i),
      timestamp: 1 + i * 0.005 + (i % 2) * 0.0004,
      duration: 0,
    }));
    const out = await collect(...small);
    expect(out.map((p) => p.data.byteLength / 4)).toEqual([...new Array<number>(15).fill(1024)]);
    expect(out[1].timestamp).toBeCloseTo(1 + 1024 / 48000, 9);
    expect([out[0].data[240 * 4 - 1], out[0].data[240 * 4]]).toEqual([0, 1]);
  });

  it("un trou ou un silence annoncé garde sa place", async () => {
    const data = new Uint8Array(100 * 4);
    const out = await collect(
      { data, timestamp: 0, duration: 0 },
      { data, timestamp: 3, duration: 0 },
      { data: new Uint8Array(0), timestamp: 9, duration: 0, silent: true },
      { data, timestamp: 9.5, duration: 0 }
    );
    expect(out.map((p) => [p.timestamp, p.silent ?? false])).toEqual([[0, false], [3, false], [9, true], [9.5, false]]);
  });
});

// ─── MOV ──────────────────────────────────────────────────────────────────────────────────────

const u32 = (...values: number[]) => values.flatMap((v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
const box = (type: string, ...parts: number[][]) => {
  const body = parts.flat();
  return [...u32(body.length + 8), ...[...type].map((c) => c.charCodeAt(0)), ...body];
};
const zeros = (n: number) => new Array<number>(n).fill(0);

/** Une entrée `sowt` (version 0), 48 kHz. */
const sowt = (channels: number, ...more: number[][]) =>
  box("sowt", zeros(6), [0, 1], zeros(8), [0, channels, 0, 16], zeros(4), u32(48000 * 65536), ...more);
const chan = (tag: number, bitmap: number) => box("chan", u32(0, tag, bitmap, 0));

describe("PCM — l'ordre des canaux d'un MOV", () => {
  const read = (entry: number[], extra: number[]) => {
    const bytes = Uint8Array.from(entry);
    const start = entry.length - extra.length;
    const boxes = extra.length ? [{ type: "chan", start, body: start + 8, end: entry.length }] : [];
    return mp4Pcm(bytes, { type: "sowt", start: 0, body: 8, end: entry.length }, boxes, { sampleRate: 48000, channels: 6 });
  };
  it("lit un 5.1 dont l'ordre est dit, refuse les autres", () => {
    const wave = chan(1 << 16, 0x3f);
    expect(read(sowt(6, wave), wave)?.codecId).toBe("A_PCM/INT/LIT");
    // MPEG_5_1_B : L R Ls Rs C LFE — le centre au rang de l'ambiance gauche.
    const other = chan((122 << 16) | 6, 0);
    expect(read(sowt(6, other), other)).toBeNull();
    expect(read(sowt(6), [])).toBeNull();
  });
});

describe("PCM — un MOV long, lu par blocs", () => {
  // Deux cents secondes à une trame par échantillon : 9,6 millions, au-delà de la borne de huit millions du démultiplexeur.
  const FRAMES = 48000 * 200;
  const mov = () => {
    const tkhd = (id: number) => box("tkhd", u32(1, 0, 0, id), zeros(64));
    const mdhd = (scale: number, duration: number) => box("mdhd", u32(0, 0, 0, scale, duration), zeros(4));
    const hdlr = (type: string) => box("hdlr", u32(0, 0), [...type].map((c) => c.charCodeAt(0)), zeros(13));
    const trak = (id: number, type: string, scale: number, duration: number, ...stbl: number[][]) =>
      box("trak", tkhd(id), box("mdia", mdhd(scale, duration), hdlr(type), box("minf", box("stbl", ...stbl))));
    const video = trak(1, "vide", 1, 200,
      box("stsd", u32(0, 1), box("avc1", zeros(78))),
      box("stts", u32(0, 1, 200, 1)), box("stsz", u32(0, 4, 200)), box("stsc", u32(0, 1, 1, 200, 1)), box("stco", u32(0, 1, 16)));
    const audio = trak(2, "soun", 48000, FRAMES,
      box("stsd", u32(0, 1), sowt(2)),
      box("stts", u32(0, 1, FRAMES, 1)), box("stsz", u32(0, 4, FRAMES)), box("stsc", u32(0, 1, 1, 48000, 1)),
      box("stco", u32(0, 200, ...Array.from({ length: 200 }, (_, i) => 1000 + i * 192_000))));
    return box("moov", box("mvhd", u32(0, 0, 0, 1, 200), zeros(80)), video, audio);
  };

  it("s'ouvre, et range ses morceaux aux bons octets et aux bons instants", async () => {
    const file = await openMediaFile(new MemoryByteSource(Uint8Array.from([...box("ftyp", zeros(8)), ...mov()])));
    expect(file.tracks[1]).toMatchObject({ codecId: "A_PCM/INT/LIT", audio: { sampleRate: 48000, channels: 2, bitDepth: 16 } });
    const index = file.mp4!.tracks[1];
    expect(index.sizes).toHaveLength(2000);
    expect(index.sizes[15]).toBe(4800 * 4);
    expect(index.offsets[15]).toBe(1000 + 192_000 + 5 * 19_200);
    expect(index.dtsUs[15]).toBe(1_500_000);
  });
});

describe("PCM — d'un MOV au décodé", () => {
  it("rend les échantillons du fichier, à l'instant demandé", async () => {
    // Un fichier d'une seconde : la valeur de chaque trame dit son rang.
    const head = box("ftyp", zeros(8));
    const at = head.length + 8;
    const samples = Array.from({ length: 48000 }, (_, i) => [i & 255, (i >> 8) & 127, 0, 0]).flat();
    const frames = 48000;
    const moov = box("moov", box("mvhd", u32(0, 0, 0, 1000, 1000), zeros(80)),
      box("trak", box("tkhd", u32(1, 0, 0, 2), zeros(64)), box("mdia", box("mdhd", u32(0, 0, 0, 48000, frames), zeros(4)),
        box("hdlr", u32(0, 0), [...("soun")].map((c) => c.charCodeAt(0)), zeros(13)),
        box("minf", box("stbl", box("stsd", u32(0, 1), sowt(2)), box("stts", u32(0, 1, frames, 1)), box("stsz", u32(0, 4, frames)),
          box("stsc", u32(0, 1, 1, frames, 1)), box("stco", u32(0, 1, at)))))));
    const bytes = new Uint8Array(at + samples.length + moov.length);
    bytes.set(head);
    bytes.set([...u32(samples.length + 8), ...[..."mdat"].map((c) => c.charCodeAt(0))], head.length);
    bytes.set(Uint8Array.from(samples), at);
    bytes.set(moov, at + samples.length);
    const source = new MemoryByteSource(bytes);
    const file = await openMediaFile(source);
    expect((await createSampleReader(source, file, file.firstClusterOffset!).next())?.data.byteLength).toBe(19_200);
    const software = await SoftwareAudioTrack.open(source, 2, "A_PCM/INT/LIT", file);
    let next = 0;
    for await (const block of software.samples(0)) {
      expect(Math.round(block.timestampSeconds * 48000)).toBe(next);
      expect(Math.round(block.planes[0][7] * 32768)).toBe((next + 7) & 32767);
      expect(block.planes[1][7]).toBe(0);
      next += block.planes[0].length;
    }
    expect(next).toBe(48000);
  });
});
