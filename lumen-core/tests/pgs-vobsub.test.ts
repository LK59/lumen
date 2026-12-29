import { describe, expect, it } from "vitest";
import { PgsBlocks } from "@lumen/engine/pgs/blocks";
import { composeFrame } from "@lumen/engine/pgs/decode";
import { groupPictures, placeGroup } from "@lumen/engine/pgs/place";
import { parseVobSub, parseVobSubHeader } from "@lumen/engine/pgs/vobsub";
import type { ByteSource } from "@lumen/engine/byteSource";
import type { MatroskaFile } from "@lumen/engine/matroska";

// Les sous-titres en images des DVD. Images fabriquées : aucun octet ne vient d'un film.

const IDX = new TextEncoder().encode(`size: 720x576\npalette: ${["101010", "ff0000", "eeeeee", ...Array(13).fill("000000")].join(", ")}\n`);
const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];

/** Une ligne en longueurs de plages : `[longueur, encre]`, une longueur de 0 allant au bord. */
function row(runs: [number, number][]): number[] {
  const nibbles: number[] = [];
  for (const [run, ink] of runs) {
    const code = (run << 2) | ink;
    const digits = run === 0 ? 4 : code < 0x10 && run < 4 ? 1 : code < 0x40 ? 2 : code < 0x100 ? 3 : 4;
    for (let d = digits - 1; d >= 0; d--) nibbles.push((code >> (4 * d)) & 15);
  }
  if (nibbles.length % 2) nibbles.push(0);
  return Array.from({ length: nibbles.length / 2 }, (_, i) => (nibbles[2 * i] << 4) | nibbles[2 * i + 1]);
}

function packet({ x = 100, y = 500, width = 200, rows, stop = 220 }: { x?: number; y?: number; width?: number; rows: [number, number][][]; stop?: number | null }): Uint8Array {
  const even = rows.filter((_, i) => i % 2 === 0).flatMap(row);
  const odd = rows.filter((_, i) => i % 2 === 1).flatMap(row);
  const control = 4 + even.length + odd.length;
  const [right, bottom] = [x + width - 1, y + rows.length - 1];
  const area = [x >> 4, ((x & 15) << 4) | (right >> 8), right & 0xff, y >> 4, ((y & 15) << 4) | (bottom >> 8), bottom & 0xff];
  // Encre 1 : la couleur 2 de la palette, pleine ; encre 2 : la couleur 1, à demi ; fond transparent.
  const show = [0x03, 0x01, 0x20, 0x04, 0x08, 0xf0, 0x05, ...area, 0x06, ...u16(4), ...u16(4 + even.length), 0x01, 0xff];
  const second = control + 4 + show.length;
  const tail = stop === null ? [] : [...u16(stop), ...u16(second), 0x02, 0xff];
  const body = [...even, ...odd, ...u16(0), ...u16(stop === null ? control : second), ...show, ...tail];
  return Uint8Array.from([...u16(4 + body.length), ...u16(control), ...body]);
}

const ROWS: [number, number][][] = [[[10, 0], [50, 1], [0, 0]], [[10, 0], [3, 2], [47, 1], [0, 0]], [[0, 0]], [[70, 0], [20, 1], [0, 0]]];
const header = parseVobSubHeader(IDX);

describe("un sous-titre de DVD", () => {
  it("l'image, ses couleurs et sa place, sans ses marges vides", () => {
    const set = parseVobSub(packet({ rows: ROWS }), header)!;
    const [picture] = composeFrame([set])!.pictures;
    expect(picture).toMatchObject({ x: 110, y: 500, width: 80, height: 4 });
    const at = (x: number, y: number) => [...picture.rgba.subarray((y * 80 + x) * 4, (y * 80 + x) * 4 + 4)];
    expect(at(0, 0)).toEqual([0xee, 0xee, 0xee, 255]);
    // Les lignes impaires viennent d'une autre moitié du paquet.
    expect(at(0, 1)).toEqual([0xff, 0, 0, 136]);
    expect(at(3, 1)).toEqual([0xee, 0xee, 0xee, 255]);
    expect(at(0, 2)[3]).toBe(0);
    expect(at(60, 3)).toEqual([0xee, 0xee, 0xee, 255]);
  });

  it("un en-tête muet ou abîmé : un DVD ordinaire, du blanc cerné de noir", () => {
    for (const data of [null, new Uint8Array(0), new TextEncoder().encode("size: 99999x2\npalette: bleu, rouge")]) {
      const plain = parseVobSubHeader(data);
      expect(plain).toEqual({ width: 720, height: 576, palette: null });
      expect([...composeFrame([parseVobSub(packet({ rows: ROWS }), plain)!])!.pictures[0].rgba.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
    }
  });

  it("coupé ou faux à n'importe quel octet : rien, jamais une erreur", () => {
    const good = packet({ rows: ROWS });
    for (let n = 0; n < good.length; n++) {
      expect(() => parseVobSub(good.subarray(0, n), header)).not.toThrow();
      for (const value of [0, 0x7f, 0xff]) {
        const bad = good.slice();
        bad[n] = value;
        const set = parseVobSub(bad, header);
        for (const p of set?.ready?.pictures ?? []) expect(p.rgba.length).toBe(p.width * p.height * 4);
      }
    }
  });

  it("dans un film : à son heure, et effacé quand le paquet le dit si le fichier n'en dit rien", async () => {
    const blocks = new PgsBlocks();
    const file = { cues: [], tracks: [{ number: 4, codecId: "S_VOBSUB", codecPrivate: IDX }] } as unknown as MatroskaFile;
    blocks.attach(file, { size: 1, read: async () => new Uint8Array(0), close() {} } as unknown as ByteSource);
    blocks.add({ trackNumber: 4, timestampUs: 1_000_000, durationUs: null, keyframe: true, data: packet({ rows: ROWS }) } as never);
    expect((await blocks.at(4, 1_500_000)).shown?.frame?.pictures).toHaveLength(1);
    // 220 battements de 1024/90 000 s : 2,5 s.
    expect((await blocks.at(4, 3_400_000)).shown?.frame?.pictures).toHaveLength(1);
    expect((await blocks.at(4, 3_600_000)).shown?.frame).toBeNull();
  });

  it("des pixels qui ne sont pas carrés : le texte garde ses proportions", () => {
    const frame = { width: 720, height: 576, pictures: [{ x: 160, y: 500, width: 400, height: 30, rgba: new Uint8ClampedArray(0) }] };
    const [group] = groupPictures(frame);
    const shape = (video: { width: number; height: number }) => {
      const place = placeGroup(group, frame, { width: 1920, height: 1080 }, video, 1);
      expect(place.left + place.width / 2).toBeCloseTo(960, 0);
      return place.width / place.height / (400 / 30);
    };
    expect(shape({ width: 1024, height: 576 })).toBeCloseTo((16 / 9) / 1.25, 3);
    expect(shape({ width: 768, height: 576 })).toBeCloseTo((4 / 3) / 1.25, 3);
  });
});
