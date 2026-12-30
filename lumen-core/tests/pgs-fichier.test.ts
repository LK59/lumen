import { describe, expect, it } from "vitest";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { parseMatroska } from "@lumen/engine/matroska";
import { createSampleReader, listenToImageBlocks } from "@lumen/engine/mediaFile";
import { readIndexedBlock } from "@lumen/engine/pgs/blocks";
import { line } from "./fixtures/pgsSynthetic";

const bytes = (...parts: (number | number[] | Uint8Array)[]) => Uint8Array.from(parts.flatMap((p) => (typeof p === "number" ? [p] : [...p])));
const el = (id: number[], body: Uint8Array) => bytes(id, [0x10 | (body.length >> 24), (body.length >> 16) & 0xff, (body.length >> 8) & 0xff, body.length & 0xff], body);
const text = (s: string) => new TextEncoder().encode(s);
const u32 = (n: number) => bytes([(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
const track = (number: number, type: number, codec: string) => el([0xae], bytes(el([0xd7], bytes(number)), el([0x83], bytes(type)), el([0x86], text(codec))));
const cue = (time: number, trackNumber: number, cluster: number, inside: number) =>
  el([0xbb], bytes(el([0xb3], u32(time)), el([0xb7], bytes(el([0xf7], bytes(trackNumber)), el([0xf1], u32(cluster)), el([0xf0], u32(inside))))));

/** Un film d'une grappe : une image, une ligne de texte, un sous-titre en images de 3 s. */
function film(picture: Uint8Array) {
  const info = el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], u32(1_000_000)));
  const tracks = el([0x16, 0x54, 0xae, 0x6b], bytes(track(1, 1, "V_MPEG4/ISO/AVC"), track(2, 17, "S_TEXT/UTF8"), track(3, 17, "S_HDMV/PGS")));
  const time = el([0xe7], u32(60_000));
  const video = el([0xa3], bytes(0x81, 0, 0, 0x80, 1, 2, 3));
  const words = el([0xa0], bytes(el([0xa1], bytes(0x82, 0, 10, 0, text("Bonjour"))), el([0x9b], u32(1000))));
  const image = el([0xa0], bytes(el([0xa1], bytes(0x83, 0, 40, 0, picture)), el([0x9b], u32(3000))));
  const cluster = el([0x1f, 0x43, 0xb6, 0x75], bytes(time, video, words, image));
  const seek = (cues: number) => el([0x11, 0x4d, 0x9b, 0x74], el([0x4d, 0xbb], bytes(el([0x53, 0xab], bytes(0x1c, 0x53, 0xbb, 0x6b)), el([0x53, 0xac], u32(cues)))));
  const at = seek(0).length + info.length + tracks.length;
  const cues = el(
    [0x1c, 0x53, 0xbb, 0x6b],
    bytes(cue(60_000, 1, at, time.length), cue(60_010, 2, at, time.length + video.length), cue(60_040, 3, at, time.length + video.length + words.length))
  );
  return bytes(el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x86], bytes(1))), el([0x18, 0x53, 0x80, 0x67], bytes(seek(at + cluster.length), info, tracks, cluster, cues)));
}

describe("l'index d'un sous-titre en images", () => {
  it("dit où est le bloc, pour les pistes de sous-titres seulement, et le bloc se relit seul", async () => {
    const picture = line(700, 900, 500, 40);
    const source = new MemoryByteSource(film(picture));
    const file = await parseMatroska(source);
    // La piste de texte aussi, depuis le 30/12/2026 : une réplique commencée avant la reprise se relit par l'index
    // (subtitleLookback.ts). La vidéo, jamais.
    expect(file.cues.map((c) => [c.track, "blockOffset" in c])).toEqual([[1, false], [2, true], [3, true]]);
    const found = file.cues.find((c) => c.track === 3)!;
    const block = await readIndexedBlock(source, file, found);
    expect(block).toMatchObject({ trackNumber: 3, timestampUs: 60_040_000, durationUs: 3_000_000 });
    expect(block!.data).toEqual(picture);
    // Un index qui montre ailleurs ne rend rien, plutôt que le bloc d'une autre piste.
    expect(await readIndexedBlock(source, file, { ...found, blockOffset: 6 })).toBeNull();
  });

  it("est tendu au passage par le lecteur du film, et par lui seul, sans rien changer à ce qu'il rend", async () => {
    const source = new MemoryByteSource(film(line(700, 900, 500, 40)));
    const file = await parseMatroska(source);
    const read = async (options?: { unreadable: "throw" }) => {
      const reader = createSampleReader(source, file, file.firstClusterOffset!, options);
      const out: number[] = [];
      for (let sample = await reader.next(); sample; sample = await reader.next()) out.push(sample.trackNumber);
      return out;
    };
    const plain = await read({ unreadable: "throw" });
    const heard: number[] = [];
    listenToImageBlocks(source, new Set([3]), (sample) => heard.push(sample.trackNumber));
    expect(await read()).toEqual(plain);
    expect(heard).toEqual([]);
    expect(await read({ unreadable: "throw" })).toEqual(plain);
    expect(heard).toEqual([3]);
  });
});
