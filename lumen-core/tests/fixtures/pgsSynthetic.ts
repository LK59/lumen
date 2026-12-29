/** Des sous-titres en images fabriqués de toutes pièces pour les tests : aucun octet ne vient d'un film. */

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const segment = (type: number, body: number[]) => [type, ...u16(body.length), ...body];

export interface SyntheticObject {
  id: number;
  x: number;
  y: number;
  crop?: [number, number, number, number];
}

export const composition = (o: { width?: number; height?: number; state?: number; palette?: number; objects: SyntheticObject[] }) =>
  segment(0x16, [
    ...u16(o.width ?? 1920),
    ...u16(o.height ?? 1080),
    0x10,
    ...u16(1),
    o.state ?? 0x80,
    0,
    o.palette ?? 0,
    o.objects.length,
    ...o.objects.flatMap((c) => [...u16(c.id), 0, c.crop ? 0x80 : 0, ...u16(c.x), ...u16(c.y), ...(c.crop ?? []).flatMap(u16)]),
  ]);

/** Des entrées `[index, Y, Cr, Cb, opacité]`. */
export const palette = (id: number, entries: number[][]) => segment(0x14, [id, 0, ...entries.flat()]);

/** Un rectangle plein d'une couleur, coupé en `parts` segments. */
export function object(id: number, width: number, height: number, colour: number, parts = 1): number[] {
  const run = width < 64 ? [0, 0x80 | width, colour] : [0, 0xc0 | (width >> 8), width & 0xff, colour];
  const data = Array.from({ length: height }, () => [...run, 0, 0]).flat();
  return objectOf(id, width, height, data, parts);
}

export function objectOf(id: number, width: number, height: number, data: number[], parts = 1): number[] {
  const each = Math.ceil(data.length / parts);
  const out: number[] = [];
  for (let p = 0; p < parts; p++) {
    const flags = (p === 0 ? 0x80 : 0) | (p === parts - 1 ? 0x40 : 0);
    const head = p === 0 ? [0, ...u16(data.length + 4), ...u16(width), ...u16(height)] : [];
    out.push(...segment(0x15, [...u16(id), 0, flags, ...head, ...data.slice(p * each, (p + 1) * each)]));
  }
  return out;
}

export const END = segment(0x80, []);
export const WHITE = [1, 235, 128, 128, 255];

/** Une réplique d'un rectangle blanc. */
export const line = (x: number, y: number, width: number, height: number) =>
  Uint8Array.from([...composition({ objects: [{ id: 1, x, y }] }), ...palette(0, [WHITE]), ...object(1, width, height, 1), ...END]);

/** Le jeu vide qui l'efface. */
export const clear = () => Uint8Array.from([...composition({ state: 0, objects: [] }), ...END]);
