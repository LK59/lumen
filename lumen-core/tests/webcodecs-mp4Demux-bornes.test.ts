import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import type { ByteSource } from "@lumen/engine/byteSource";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { Mp4Refusal, parseMp4 } from "@lumen/engine/mp4Demux";

/**
 * Un MP4 forgé ne fait plus télécharger ni allouer ce que ses champs réclament (audit de sécurité du
 * 10/12/2026, F77) : la description (`moov`) est bornée en octets, les tables en échantillons, et un
 * dépassement est un refus nommé — que l'hôte confie au lecteur serveur, comme tout refus.
 */

const fixture = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/mp4/${name}`));

/** Une source qui sert un vrai début de fichier, puis des zéros, sur la taille qu'on veut. */
class HugeSource implements ByteSource {
  largest = 0;
  constructor(private readonly head: Uint8Array, readonly size: number) {}
  async read(offset: number, length: number): Promise<Uint8Array> {
    this.largest = Math.max(this.largest, length);
    // Le garde-fou du test lui-même : une lecture de plusieurs gigaoctets ne doit jamais être servie.
    if (length > 256 * 1024 * 1024) throw new Error(`lecture de ${Math.round(length / 1048576)} Mio demandée`);
    const out = new Uint8Array(Math.max(0, Math.min(length, this.size - offset)));
    if (offset < this.head.length) out.set(this.head.subarray(offset, Math.min(this.head.length, offset + out.length)));
    return out;
  }
  close(): void {}
}

/** Les boîtes filles d'une plage — juste de quoi retrouver une table à modifier. */
function boxes(bytes: Uint8Array, from: number, to: number): { type: string; start: number; body: number; end: number }[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = [];
  for (let at = from; at + 8 <= to; ) {
    const size = dv.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (size < 8 || at + size > to) break;
    out.push({ type, start: at, body: at + 8, end: at + size });
    at += size;
  }
  return out;
}

/** Les `stbl` de chaque piste d'un MP4 à `moov` en tête. */
function sampleTables(bytes: Uint8Array) {
  const moov = boxes(bytes, 0, bytes.length).find((b) => b.type === "moov")!;
  const tables = [];
  for (const trak of boxes(bytes, moov.body, moov.end).filter((b) => b.type === "trak")) {
    const mdia = boxes(bytes, trak.body, trak.end).find((b) => b.type === "mdia")!;
    const minf = boxes(bytes, mdia.body, mdia.end).find((b) => b.type === "minf")!;
    const stbl = boxes(bytes, minf.body, minf.end).find((b) => b.type === "stbl")!;
    tables.push(Object.fromEntries(boxes(bytes, stbl.body, stbl.end).map((b) => [b.type, b])));
  }
  return tables;
}

describe("les bornes du démultiplexeur MP4 (F77)", () => {
  it("refuse un `moov` qui court jusqu'à la fin d'un fichier de 4 Go, sans le lire", async () => {
    // ftyp, puis un moov de taille 0 : « jusqu'à la fin du fichier ».
    const head = new Uint8Array(32);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, 16);
    head.set([0x66, 0x74, 0x79, 0x70], 4); // ftyp
    head.set([0x69, 0x73, 0x6f, 0x6d], 8); // isom
    dv.setUint32(16, 0);
    head.set([0x6d, 0x6f, 0x6f, 0x76], 20); // moov
    const source = new HugeSource(head, 4 * 1024 ** 3);
    await expect(parseMp4(source)).rejects.toBeInstanceOf(Mp4Refusal);
    await expect(parseMp4(source)).rejects.toThrow(/description démesurée/);
    expect(source.largest).toBeLessThanOrEqual(16);
  });

  it("refuse un `stsz` à taille fixe qui annonce des millions d'échantillons sans les octets qui vont avec", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    const stsz = sampleTables(bytes)[0].stsz;
    dv.setUint32(stsz.body + 4, 1); // taille fixe
    dv.setUint32(stsz.body + 8, 9 * 1024 * 1024); // 9,4 millions d'échantillons
    await expect(parseMp4(new MemoryByteSource(bytes))).rejects.toThrow(/tables d'échantillons démesurées/);
  });

  it("refuse une table de tailles plus longue que sa boîte", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    const stsz = sampleTables(bytes)[1].stsz;
    dv.setUint32(stsz.body + 8, dv.getUint32(stsz.body + 8) + 1000);
    await expect(parseMp4(new MemoryByteSource(bytes))).rejects.toThrow(/plus longue que sa boîte/);
  });

  it("ne parcourt pas les blocs annoncés vides par `stsc` — ni lecture hors de la table, ni quatre milliards de tours", async () => {
    const bytes = fixture("a-faststart.mp4").slice();
    const dv = new DataView(bytes.buffer);
    const tables = sampleTables(bytes)[1];
    // Une seule série : à partir du bloc 1, zéro échantillon par bloc — et 0xffffffff blocs.
    dv.setUint32(tables.stsc.body + 4, 1);
    dv.setUint32(tables.stsc.body + 8, 1);
    dv.setUint32(tables.stsc.body + 12, 0);
    dv.setUint32(tables.stco.body + 4, 0xffffffff);
    const started = performance.now();
    const file = await parseMp4(new MemoryByteSource(bytes));
    expect(performance.now() - started).toBeLessThan(1000);
    // La piste n'a rien de lisible, comme avant : elle n'est pas indexée.
    expect(file.mp4!.tracks).toHaveLength(1);
  });

  it("refuse une coupe sans ré-encodage, dont la liste de montage met des images avant zéro (24/12/2026)", async () => {
    const shifted = (ticks: number) => {
      const bytes = fixture("a-faststart.mp4").slice();
      const dv = new DataView(bytes.buffer);
      const moov = boxes(bytes, 0, bytes.length).find((b) => b.type === "moov")!;
      const video = boxes(bytes, moov.body, moov.end).find((b) => b.type === "trak")!;
      const edts = boxes(bytes, video.body, video.end).find((b) => b.type === "edts")!;
      const elst = boxes(bytes, edts.body, edts.end).find((b) => b.type === "elst")!;
      // Version 0 : version et drapeaux, compte, puis durée et media_time de la première entrée.
      dv.setInt32(elst.body + 12, dv.getInt32(elst.body + 12) + ticks);
      return new MemoryByteSource(bytes);
    };
    await expect(parseMp4(shifted(20_000))).rejects.toBeInstanceOf(Mp4Refusal);
    await expect(parseMp4(shifted(20_000))).rejects.toThrow(/coupe sans ré-encodage/);
    // Un tick de trop n'est pas une coupe.
    expect((await parseMp4(shifted(1))).cues.length).toBeGreaterThan(0);
  });

  it("lit toujours les fichiers d'essai à l'identique", async () => {
    for (const name of ["a-faststart.mp4", "b-moov-end.mp4", "c-hevc-multi.mp4"]) {
      const file = await parseMp4(new MemoryByteSource(fixture(name)));
      expect(file.mp4!.tracks.reduce((n, t) => n + t.sizes.length, 0)).toBeGreaterThan(0);
    }
  });
});
