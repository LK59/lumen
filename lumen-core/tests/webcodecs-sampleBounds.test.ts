import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { MemoryByteSource, type ByteSource } from "@lumen/engine/byteSource";
import { parseMatroska, type MediaSample } from "@lumen/engine/matroska";
import { Mp4Refusal, Mp4SampleReader, parseMp4 } from "@lumen/engine/mp4Demux";
import { SampleReader } from "@lumen/engine/sampleReader";
import { MAX_CLUSTER_BYTES, MAX_SAMPLE_BYTES, OversizedSample } from "@lumen/engine/sampleBounds";
import { isUnreadableZone } from "@lumen/engine/unreadableZone";
import { build, concat, el, idBytes, uint, vint } from "./helpers/zoneMatroska";

/**
 * La taille d'un échantillon ne vient plus du fichier seul (audit de sécurité du 10/12/2026, P8) :
 * un échantillon MP4 au-delà de `MAX_SAMPLE_BYTES` fait refuser le fichier à l'ouverture, un bloc
 * Matroska au-delà — ou une grappe qui en ferait garder plus que `MAX_CLUSTER_BYTES` — n'est pas lu.
 * Rien de ce qui précède ne change : les mêmes échantillons sortent, puis le refus nommé.
 */

const GIB = 1024 ** 3;

/**
 * Un fichier de la taille qu'on veut : de vrais octets au début, quelques morceaux posés plus loin,
 * des zéros ailleurs. Une lecture démesurée n'est jamais servie : le garde-fou du test lui-même.
 */
class VirtualSource implements ByteSource {
  largest = 0;
  constructor(
    private readonly head: Uint8Array,
    readonly size: number,
    private readonly patches: { at: number; bytes: Uint8Array }[] = []
  ) {}
  async read(offset: number, length: number): Promise<Uint8Array> {
    this.largest = Math.max(this.largest, length);
    if (length > MAX_SAMPLE_BYTES + 1024) throw new Error(`lecture de ${Math.round(length / 1048576)} Mio demandée`);
    const out = new Uint8Array(Math.max(0, Math.min(length, this.size - offset)));
    const end = offset + out.length;
    for (const part of [{ at: 0, bytes: this.head }, ...this.patches]) {
      const from = Math.max(offset, part.at);
      const to = Math.min(end, part.at + part.bytes.length);
      if (from < to) out.set(part.bytes.subarray(from - part.at, to - part.at), from - offset);
    }
    return out;
  }
  close(): void {}
}

async function readAll(source: ByteSource, strict: boolean): Promise<{ samples: MediaSample[]; error: unknown }> {
  const file = await parseMatroska(source);
  const reader = new SampleReader(source, file, file.firstClusterOffset ?? file.segmentDataStart, strict ? { unreadable: "throw" } : {});
  const samples: MediaSample[] = [];
  try {
    for (;;) {
      const s = await reader.next();
      if (!s) break;
      samples.push(s);
    }
    return { samples, error: null };
  } catch (error) {
    return { samples, error };
  }
}

const describeSamples = (samples: MediaSample[]) => samples.map((s) => `${s.trackNumber}@${s.timestampUs}:${s.data.length}`);

/** L'en-tête d'un SimpleBlock de piste 1, image clé, à la taille annoncée (données à part). */
function simpleBlockHeader(size: number): Uint8Array {
  return concat(idBytes(0xa3), vint(size, 8), new Uint8Array([0x81, 0x00, 0x00, 0x80]));
}

/**
 * Un Matroska sain de six grappes (segment de taille inconnue, index à la fin), suivi d'une grappe
 * forgée faite de blocs de `blockSize` octets annoncés — leurs données sont des zéros, jamais
 * stockées. `clusterSize: null` : une grappe de taille inconnue, comme un fichier enregistré en direct.
 */
function forged(blockSizes: number[], options: { clusterSize?: "declared" | null } = {}) {
  const healthy = build({ unknownSegment: true });
  const timestamp = el(0xe7, uint(12_000, 2));
  const blocksLength = blockSizes.reduce((n, size) => n + idBytes(0xa3).length + 8 + size, 0);
  const bodyLength = timestamp.length + blocksLength;
  const clusterHead = concat(idBytes(0x1f43b675), options.clusterSize === null ? new Uint8Array([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]) : vint(bodyLength, 8));
  const head = concat(healthy.bytes, clusterHead, timestamp);
  const patches: { at: number; bytes: Uint8Array }[] = [];
  let at = head.length;
  for (const size of blockSizes) {
    patches.push({ at, bytes: simpleBlockHeader(size) });
    at += idBytes(0xa3).length + 8 + size;
  }
  return { source: new VirtualSource(head, at, patches), healthy };
}

async function healthySamples(): Promise<string[]> {
  const { samples, error } = await readAll(new MemoryByteSource(build({ unknownSegment: true }).bytes), true);
  expect(error).toBeNull();
  return describeSamples(samples);
}

describe("Matroska : la taille d'un bloc et d'une grappe (P8)", () => {
  it("un bloc annoncé de 4 Gio n'est pas lu : zone illisible pour le lecteur principal, après tout ce qui précède", async () => {
    const { source } = forged([4 * GIB]);
    const { samples, error } = await readAll(source, true);
    expect(isUnreadableZone(error)).toBe(true);
    expect(describeSamples(samples)).toEqual(await healthySamples());
    expect(source.largest).toBeLessThanOrEqual(1024);
  });

  it("un autre lecteur reçoit un refus nommé, sans rien lire du bloc", async () => {
    const { source } = forged([4 * GIB]);
    const { samples, error } = await readAll(source, false);
    expect(error).toBeInstanceOf(OversizedSample);
    expect((error as OversizedSample).what).toBe("bloc");
    expect((error as Error).message).toMatch(/^Matroska : bloc démesuré \(4096 Mio à l'octet \d+\) — refusé par ce lecteur\.$/);
    expect(describeSamples(samples)).toEqual(await healthySamples());
    expect(source.largest).toBeLessThanOrEqual(1024);
  });

  it("une grappe de taille inconnue sans film derrière : le lecteur principal reçoit le refus nommé", async () => {
    const { source } = forged([4 * GIB], { clusterSize: null });
    const { error } = await readAll(source, true);
    expect(error).toBeInstanceOf(OversizedSample);
  });

  it("des blocs chacun sous la borne ne font pas garder plus que `MAX_CLUSTER_BYTES` d'une grappe", async () => {
    const count = MAX_CLUSTER_BYTES / MAX_SAMPLE_BYTES + 1;
    const { source } = forged(new Array(count).fill(MAX_SAMPLE_BYTES));
    const { samples, error } = await readAll(source, false);
    expect(error).toBeInstanceOf(OversizedSample);
    expect((error as OversizedSample).what).toBe("grappe");
    expect((error as Error).message).toMatch(/grappe démesurée/);
    // Rien de la grappe forgée n'est rendu : elle est refusée avant son premier échantillon.
    expect(describeSamples(samples)).toEqual(await healthySamples());
  });

  it("un bloc exactement à la borne se lit", async () => {
    const { source } = forged([MAX_SAMPLE_BYTES]);
    const { samples, error } = await readAll(source, false);
    expect(error).toBeNull();
    expect(samples.at(-1)!.data.length).toBe(MAX_SAMPLE_BYTES - 4);
  });

  it("un fichier sain se lit à l'identique, en blocs simples comme en groupes", async () => {
    for (const groups of [false, true]) {
      const { samples, error } = await readAll(new MemoryByteSource(build({ groups }).bytes), true);
      expect(error).toBeNull();
      expect(samples).toHaveLength(6 * 5);
    }
  });
});

const fixture = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/mp4/${name}`));

/** Les `stsz` de chaque piste d'un MP4 à `moov` en tête. */
function stszBoxes(bytes: Uint8Array): { body: number }[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const found: { body: number }[] = [];
  const walk = (from: number, to: number) => {
    for (let at = from; at + 8 <= to; ) {
      const size = dv.getUint32(at);
      const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
      if (size < 8 || at + size > to) break;
      if (type === "stsz") found.push({ body: at + 8 });
      else if (["moov", "trak", "mdia", "minf", "stbl"].includes(type)) walk(at + 8, at + size);
      at += size;
    }
  };
  walk(0, bytes.length);
  return found;
}

describe("MP4 : la taille d'un échantillon (P8)", () => {
  it("refuse à l'ouverture un échantillon annoncé de 4 Gio, sans rien lire de lui", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    const stsz = stszBoxes(bytes)[0];
    expect(dv.getUint32(stsz.body + 4)).toBe(0); // tailles une à une
    dv.setUint32(stsz.body + 12 + 4 * 3, 0xffff_fff0);
    const source = new VirtualSource(bytes, 5 * GIB);
    await expect(parseMp4(source)).rejects.toBeInstanceOf(Mp4Refusal);
    await expect(parseMp4(source)).rejects.toThrow(/^MP4 : échantillon démesuré \(4096 Mio\) — refusé par ce lecteur\.$/);
    expect(source.largest).toBeLessThanOrEqual(bytes.length);
  });

  it("refuse aussi une taille fixe démesurée", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    // Une table à taille fixe garde le même nombre d'échantillons : la boîte reste cohérente.
    const stsz = stszBoxes(bytes)[1];
    dv.setUint32(stsz.body + 4, MAX_SAMPLE_BYTES + 1);
    await expect(parseMp4(new MemoryByteSource(bytes))).rejects.toThrow(/échantillon démesuré/);
  });

  it("un échantillon exactement à la borne passe", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    const stsz = stszBoxes(bytes)[0];
    dv.setUint32(stsz.body + 12 + 4 * 3, MAX_SAMPLE_BYTES);
    const file = await parseMp4(new MemoryByteSource(bytes));
    expect(Math.max(...file.mp4!.tracks.flatMap((t) => [...t.sizes]))).toBe(MAX_SAMPLE_BYTES);
  });

  it("les fichiers d'essai se lisent à l'identique, jusqu'au dernier échantillon", async () => {
    for (const name of ["a-faststart.mp4", "b-moov-end.mp4", "c-hevc-multi.mp4"]) {
      const bytes = fixture(name);
      const source = new MemoryByteSource(bytes);
      const file = await parseMp4(source);
      const reader = new Mp4SampleReader(source, file, file.firstClusterOffset ?? file.segmentDataStart);
      let count = 0;
      while (await reader.next()) count++;
      expect(count).toBe(file.mp4!.tracks.reduce((n, t) => n + t.sizes.length, 0));
    }
  });
});
