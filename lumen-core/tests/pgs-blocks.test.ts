import { describe, expect, it, vi } from "vitest";
import { MemoryByteSource, type ByteSource } from "@lumen/engine/byteSource";
import type { CuePoint, MatroskaFile, MediaSample } from "@lumen/engine/matroska";
import { PgsBlocks, readIndexedBlock } from "@lumen/engine/pgs/blocks";
import { clear, composition, END, line, palette } from "./fixtures/pgsSynthetic";

const S = 1_000_000;
const sample = (seconds: number, data: Uint8Array, durationS: number | null = null, trackNumber = 5): MediaSample => ({
  trackNumber,
  timestampUs: seconds * S,
  durationUs: durationS === null ? null : durationS * S,
  isKey: true,
  data,
});
const file = (cues: CuePoint[] = []): MatroskaFile => ({
  timestampScaleNs: 1_000_000,
  durationSeconds: 100,
  tracks: [],
  cues,
  segmentDataStart: 0,
  segmentEnd: 1 << 20,
  firstClusterOffset: 0,
});
const empty: ByteSource = new MemoryByteSource(new Uint8Array(0));
const x = async (blocks: PgsBlocks, seconds: number, track = 5) => {
  const { shown } = await blocks.at(track, seconds * S);
  return shown === undefined ? "attendu" : (shown.frame?.pictures[0]?.x ?? null);
};

/** Une grappe de deux octets d'en-tête par élément : un horodatage, puis un BlockGroup avec sa durée. */
function cluster(track: number, data: Uint8Array, durationMs: number): { bytes: Uint8Array; blockOffset: number } {
  const size = (n: number) => [0x40 | (n >> 8), n & 0xff];
  const block = [0xa1, ...size(data.length + 4), 0x80 | track, 0, 0, 0, ...data];
  const group = [...block, 0x9b, 0x82, durationMs >> 8, durationMs & 0xff];
  const body = [0xe7, 0x81, 0, 0xa0, ...size(group.length), ...group];
  return { bytes: Uint8Array.from([0x1f, 0x43, 0xb6, 0x75, ...size(body.length), ...body]), blockOffset: 3 };
}

describe("l'image de l'instant", () => {
  it("de son heure à la fin de sa durée, ou au bloc suivant", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file(), empty);
    blocks.add(sample(10, line(100, 900, 20, 5), 2));
    blocks.add(sample(20, line(200, 900, 20, 5)));
    blocks.add(sample(23, clear()));
    expect(await x(blocks, 9.9)).toBeNull();
    expect(await x(blocks, 10)).toBe(100);
    expect(await x(blocks, 12.5)).toBeNull();
    expect(await x(blocks, 22.9)).toBe(200);
    expect(await x(blocks, 23)).toBeNull();
  });

  it("dit quand regarder à nouveau", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file(), empty);
    blocks.add(sample(10, line(100, 900, 20, 5), 2));
    expect((await blocks.at(5, 9 * S)).changesAt).toBe(10 * S);
    expect((await blocks.at(5, 11 * S)).changesAt).toBe(12 * S);
  });

  it("un retour en arrière redonne les mêmes blocs sans les doubler, chaque piste chez elle", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file(), empty);
    for (let i = 0; i < 2; i++) blocks.add(sample(10, line(100, 900, 20, 5), 2));
    blocks.add(sample(10, line(300, 900, 20, 5), 2, 6));
    expect(blocks.heldBytes).toBe(2 * line(100, 900, 20, 5).length);
    expect(await x(blocks, 11, 6)).toBe(300);
    expect(await x(blocks, 11)).toBe(100);
  });

  it("un bloc corrompu ne montre rien, et le suivant s'affiche", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file(), empty);
    blocks.add(sample(10, Uint8Array.from([0x78, 0x9c, 9, 9, 9, 9]), 2));
    blocks.add(sample(20, line(200, 900, 20, 5), 2));
    expect(await x(blocks, 11)).toBeNull();
    expect(await x(blocks, 21)).toBe(200);
  });

  it("garde un volume borné, et d'abord ce qu'on regarde", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file(), empty);
    const big = new Uint8Array(1 << 20);
    big.set(line(100, 900, 20, 5));
    for (let i = 0; i < 12; i++) blocks.add(sample(i, big, 1, 6), 0, 5);
    blocks.add(sample(3, big, 1, 5), 0, 5);
    expect(blocks.heldBytes).toBeLessThanOrEqual(8 << 20);
    expect(await x(blocks, 3.5, 5)).toBe(100);
  });
});

describe("un bloc que l'index nomme et qu'on n'a pas", () => {
  const data = line(100, 900, 20, 5);
  const { bytes, blockOffset } = cluster(5, data, 4000);
  const cue: CuePoint = { track: 5, timeUs: 10 * S, clusterOffset: 0, blockOffset };

  it("se relit seul, avec sa durée", async () => {
    const read = await readIndexedBlock(new MemoryByteSource(bytes), file([cue]), cue);
    expect(read).toMatchObject({ trackNumber: 5, timestampUs: 10 * S, durationUs: 4 * S });
    expect(read!.data).toEqual(data);
  });

  it("saut au milieu d'une réplique : rien d'abord, puis elle", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file([cue]), new MemoryByteSource(bytes));
    expect(await x(blocks, 12)).toBe("attendu");
    await vi.waitFor(async () => expect(await x(blocks, 12)).toBe(100));
    expect(await x(blocks, 14.1)).toBeNull();
  });

  it("jamais la réplique d'avant à la place de celle qui manque", async () => {
    const blocks = new PgsBlocks();
    blocks.attach(file([{ ...cue, blockOffset: undefined }]), empty);
    blocks.add(sample(5, line(900, 900, 20, 5)));
    expect(await x(blocks, 6)).toBe(900);
    expect(await x(blocks, 11)).toBeNull();
  });

  it("abandonne après quelques essais, sans boucler", async () => {
    const read = vi.fn(async () => {
      throw new Error("abandonnée");
    });
    const blocks = new PgsBlocks();
    blocks.attach(file([cue]), { size: 1 << 20, read, close() {} });
    for (let i = 0; i < 20; i++) {
      await x(blocks, 12);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(read).toHaveBeenCalledTimes(3);
    expect(await x(blocks, 12)).toBeNull();
  });

  it("va chercher le départ d'époque dont un fondu a besoin", async () => {
    const blocks = new PgsBlocks();
    const faded = Uint8Array.from([...composition({ state: 0, objects: [{ id: 1, x: 100, y: 900 }] }), ...palette(0, [[1, 235, 128, 128, 90]]), ...END]);
    blocks.attach(file([cue, { ...cue, timeUs: 11 * S }]), new MemoryByteSource(bytes));
    blocks.add(sample(11, faded, 2));
    expect(await x(blocks, 11.5)).toBe("attendu");
    await vi.waitFor(async () => expect(await x(blocks, 11.5)).toBe(100));
  });
});
