import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { composeFrame, inflateBlock, MAX_INFLATED_BYTES, parseDisplaySet } from "@lumen/engine/pgs/decode";
import { clear, composition, END, line, object, objectOf, palette, WHITE } from "./fixtures/pgsSynthetic";

const set = (...parts: number[][]) => parseDisplaySet(Uint8Array.from(parts.flat()))!;
const pixel = (rgba: Uint8ClampedArray, at = 0) => [...rgba.slice(at * 4, at * 4 + 4)];

describe("décodage d'un sous-titre en images", () => {
  it("rend un rectangle à sa place, en blanc plein", () => {
    const frame = composeFrame([parseDisplaySet(line(700, 900, 500, 40))!])!;
    expect(frame).toMatchObject({ width: 1920, height: 1080 });
    expect(frame.pictures).toHaveLength(1);
    expect(frame.pictures[0]).toMatchObject({ x: 700, y: 900, width: 500, height: 40 });
    expect(pixel(frame.pictures[0].rgba)).toEqual([255, 255, 255, 255]);
  });

  it("prend la matrice de la haute définition, et l'ancienne en dessous", () => {
    const red = [1, 81, 240, 90, 255];
    const at = (width: number, height: number) =>
      pixel(composeFrame([set(composition({ width, height, objects: [{ id: 1, x: 0, y: 0 }] }), palette(0, [red]), object(1, 4, 4, 1), END)])!.pictures[0].rgba);
    const [hd, sd] = [at(1920, 1080), at(720, 576)];
    expect(sd[0]).toBeGreaterThan(250);
    expect(sd[1]).toBeLessThan(5);
    expect(hd[1]).toBeGreaterThan(sd[1]);
  });

  it("retire les marges vides autour du texte", () => {
    const row = (inner: number[]) => [...inner, 0, 0];
    const data = [row([0, 10]), row([0, 3, 1, 1, 0, 5]), row([0, 10])].flat();
    const frame = composeFrame([set(composition({ objects: [{ id: 1, x: 100, y: 200 }] }), palette(0, [WHITE]), objectOf(1, 10, 3, data), END)])!;
    expect(frame.pictures[0]).toMatchObject({ x: 103, y: 201, width: 2, height: 1 });
  });

  it("recolle un objet envoyé en plusieurs segments, et en pose deux", () => {
    const frame = composeFrame([
      set(composition({ objects: [{ id: 1, x: 10, y: 20 }, { id: 2, x: 30, y: 900 }] }), palette(0, [WHITE]), object(1, 300, 30, 1, 3), object(2, 20, 5, 1), END),
    ])!;
    expect(frame.pictures.map((p) => [p.x, p.y, p.width, p.height])).toEqual([[10, 20, 300, 30], [30, 900, 20, 5]]);
  });

  it("ne garde que la partie demandée d'un objet rogné", () => {
    const frame = composeFrame([set(composition({ objects: [{ id: 1, x: 50, y: 60, crop: [5, 2, 10, 4] }] }), palette(0, [WHITE]), object(1, 40, 20, 1), END)])!;
    expect(frame.pictures[0]).toMatchObject({ x: 50, y: 60, width: 10, height: 4 });
  });

  it("un fondu : la palette seule change, l'image vient du départ de l'époque", () => {
    const start = parseDisplaySet(line(0, 0, 8, 8))!;
    const faded = set(composition({ state: 0, objects: [{ id: 1, x: 0, y: 0 }] }), palette(0, [[1, 235, 128, 128, 90]]), END);
    expect(faded.selfContained).toBe(false);
    expect(pixel(composeFrame([start, faded])!.pictures[0].rgba)[3]).toBe(90);
    // Sans son départ, un jeu incomplet ne montre rien et ne casse rien.
    expect(composeFrame([faded])!.pictures).toEqual([]);
  });

  it("un jeu vide efface", () => {
    expect(composeFrame([parseDisplaySet(clear())!])!.pictures).toEqual([]);
  });
});

describe("un bloc abîmé n'est qu'un sous-titre absent", () => {
  it("dégonfle le zlib, laisse le reste tel quel", async () => {
    const raw = line(1, 2, 30, 4);
    expect(await inflateBlock(new Uint8Array(deflateSync(raw)))).toEqual(raw);
    expect(await inflateBlock(raw)).toBe(raw);
  });

  it("refuse un zlib coupé, faux ou qui enfle sans fin", async () => {
    const packed = new Uint8Array(deflateSync(line(1, 2, 30, 4)));
    expect(await inflateBlock(packed.slice(0, packed.length - 8))).toBeNull();
    expect(await inflateBlock(Uint8Array.from([0x78, 0x9c, 1, 2, 3, 4, 5]))).toBeNull();
    expect(await inflateBlock(new Uint8Array(deflateSync(new Uint8Array(MAX_INFLATED_BYTES + 1))))).toBeNull();
  });

  it("refuse un cadre ou une image démesurés", () => {
    expect(parseDisplaySet(Uint8Array.from(composition({ width: 65535, height: 65535, objects: [] })))).toBeNull();
    expect(parseDisplaySet(Uint8Array.from(composition({ width: 0, objects: [] })))).toBeNull();
    const huge = set(composition({ objects: [{ id: 1, x: 0, y: 0 }] }), palette(0, [WHITE]), objectOf(1, 65535, 65535, [0, 0]), END);
    expect(composeFrame([huge])!.pictures).toEqual([]);
  });

  it("une ligne trop longue s'arrête à son bord", () => {
    const frame = composeFrame([set(composition({ objects: [{ id: 1, x: 0, y: 0 }] }), palette(0, [WHITE]), objectOf(1, 4, 2, [0, 0xc0 | 0x3f, 0xff, 1, 0, 0, 1, 0, 0]), END)])!;
    expect(frame.pictures[0]).toMatchObject({ width: 4, height: 2 });
    expect(pixel(frame.pictures[0].rgba, 5)[3]).toBe(0);
  });

  it("coupé ou brouillé n'importe où, ne lève jamais", () => {
    const raw = line(700, 900, 500, 12);
    for (let cut = 0; cut < raw.length; cut++) {
      const parsed = parseDisplaySet(raw.subarray(0, cut));
      if (parsed) composeFrame([parsed]);
    }
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let round = 0; round < 1500; round++) {
      const broken = raw.slice();
      for (let n = 0; n < 6; n++) broken[Math.floor(random() * 90)] = Math.floor(random() * 256);
      const parsed = parseDisplaySet(broken);
      if (parsed) composeFrame([parsed]);
    }
  });
});
