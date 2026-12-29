/**
 * Un sous-titre en images de DVD (VobSub), décodé.
 *
 * Un bloc porte une image entière : quatre couleurs, prises parmi seize que l'en-tête de la piste nomme (le texte d'un
 * `.idx`), puis des ordres datés — montrer, effacer, où, dans quelles couleurs. Rien ne dépend du bloc d'avant.
 *
 * Mêmes bornes que le PGS : une donnée qui déborde rend `null`, un sous-titre absent.
 */

import type { DisplaySet, SubtitlePicture } from "./decode";

const MAX_WIDTH = 1920;
const MAX_HEIGHT = 1088;
const MAX_ORDERS = 64;
const MAX_HEADER = 64 << 10;
/** Les dates des ordres se comptent en 1024 battements d'une horloge à 90 kHz. */
const DATE_US = (1024 / 90_000) * 1e6;

export interface VobSubHeader {
  width: number;
  height: number;
  /** Seize couleurs 0xRRGGBB, ou `null` : l'en-tête ne les dit pas. */
  palette: number[] | null;
}

/** L'en-tête d'une piste : les lignes `size:` et `palette:` d'un `.idx`. Muet ou abîmé, un DVD PAL ordinaire. */
export function parseVobSubHeader(data: Uint8Array | null): VobSubHeader {
  const header: VobSubHeader = { width: 720, height: 576, palette: null };
  if (!data) return header;
  for (const line of new TextDecoder("latin1").decode(data.subarray(0, MAX_HEADER)).split("\n")) {
    const at = line.indexOf(":");
    if (at < 0) continue;
    const name = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    if (name === "size") {
      const [width, height] = value.split("x").map(Number);
      if (width > 0 && height > 0 && width <= MAX_WIDTH && height <= MAX_HEIGHT) Object.assign(header, { width, height });
    } else if (name === "palette") {
      const colours = value.split(",").map((c) => Number.parseInt(c.trim(), 16));
      if (colours.length >= 16 && colours.slice(0, 16).every((c) => c >= 0 && c <= 0xffffff)) header.palette = colours.slice(0, 16);
    }
  }
  return header;
}

interface Orders {
  shownAfterUs: number;
  hiddenAfterUs: number | null;
  colours: number[];
  opacities: number[];
  area: { x: number; y: number; width: number; height: number } | null;
  fields: [number, number] | null;
}

const nibbles = (a: number, b: number): number[] => [b & 15, b >> 4, a & 15, a >> 4];

function readOrders(data: Uint8Array, view: DataView): Orders | null {
  const orders: Orders = { shownAfterUs: 0, hiddenAfterUs: null, colours: [0, 1, 2, 3], opacities: [0, 15, 15, 15], area: null, fields: null };
  let at = view.getUint16(2);
  for (let count = 0; count < MAX_ORDERS && at + 4 <= data.length; count++) {
    const date = Math.round(view.getUint16(at) * DATE_US);
    const next = view.getUint16(at + 2);
    let p = at + 4;
    for (let more = true; more && p < data.length; ) {
      const order = data[p++];
      if (order === 0x01) orders.shownAfterUs = date;
      else if (order === 0x02) orders.hiddenAfterUs ??= date;
      else if (order === 0x03 && p + 2 <= data.length) {
        orders.colours = nibbles(data[p], data[p + 1]);
        p += 2;
      } else if (order === 0x04 && p + 2 <= data.length) {
        // Un fondu redonne l'opacité plus tard, vers zéro : c'est la première, celle de l'affichage, qui compte.
        if (count === 0) orders.opacities = nibbles(data[p], data[p + 1]);
        p += 2;
      } else if (order === 0x05 && p + 6 <= data.length) {
        const x = (data[p] << 4) | (data[p + 1] >> 4);
        const right = ((data[p + 1] & 15) << 8) | data[p + 2];
        const y = (data[p + 3] << 4) | (data[p + 4] >> 4);
        const bottom = ((data[p + 4] & 15) << 8) | data[p + 5];
        orders.area = { x, y, width: right - x + 1, height: bottom - y + 1 };
        p += 6;
      } else if (order === 0x06 && p + 4 <= data.length) {
        orders.fields = [view.getUint16(p), view.getUint16(p + 2)];
        p += 4;
      } else if (order === 0x07 && p + 2 <= data.length) p += Math.max(2, view.getUint16(p));
      else if (order !== 0x00) more = false;
    }
    // Le dernier ordre se désigne lui-même ; un retour en arrière tournerait sans fin.
    if (next <= at) break;
    at = next;
  }
  return orders.area && orders.fields ? orders : null;
}

/** Une image de la piste. `null` : illisible. */
export function parseVobSub(data: Uint8Array, header: VobSubHeader): DisplaySet | null {
  if (data.length < 8) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const orders = readOrders(data, view);
  if (!orders?.area || !orders.fields) return null;
  const { x: left, y: top, width, height } = orders.area;
  if (width <= 0 || height <= 0 || width > MAX_WIDTH || height > MAX_HEIGHT) return null;

  const rgba = new Uint8ClampedArray(width * height * 4);
  const inks = coloursOf(orders, header);
  let [x0, y0, x1, y1] = [width, height, 0, 0];
  for (const field of [0, 1] as const) {
    let nibble = orders.fields[field] * 2;
    const end = data.length * 2;
    const next = () => {
      const byte = data[nibble >> 1] ?? 0;
      return nibble++ & 1 ? byte & 15 : byte >> 4;
    };
    // Les lignes paires d'abord, les impaires ensuite : l'image d'un DVD est entrelacée.
    for (let y = field; y < height && nibble < end; y += 2) {
      for (let x = 0; x < width && nibble < end; ) {
        let code = next();
        for (let digits = 1; digits < 4 && code < 1 << (2 * digits); digits++) code = (code << 4) | next();
        const run = code >> 2 || width;
        const ink = inks[code & 3];
        const stop = Math.min(width, x + run);
        if (ink[3] > 0) {
          for (let px = x; px < stop; px++) rgba.set(ink, (y * width + px) * 4);
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, stop);
          y0 = Math.min(y0, y);
          y1 = Math.max(y1, y + 1);
        }
        x = stop;
      }
      nibble += nibble & 1;
    }
  }
  const pictures: SubtitlePicture[] = [];
  if (x1 > x0 && y1 > y0) {
    const [w, h] = [x1 - x0, y1 - y0];
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) out.set(rgba.subarray(((y0 + y) * width + x0) * 4, ((y0 + y) * width + x1) * 4), y * w * 4);
    pictures.push({ x: left + x0, y: top + y0, width: w, height: h, rgba: out });
  }
  return {
    width: header.width,
    height: header.height,
    selfContained: true,
    paletteId: 0,
    objects: [],
    palettes: [],
    parts: [],
    ready: { width: header.width, height: header.height, pictures },
    ...(orders.hiddenAfterUs !== null && orders.hiddenAfterUs > orders.shownAfterUs ? { lastsUs: orders.hiddenAfterUs } : {}),
  };
}

/** Les quatre encres. Sans palette, on ne sait que les opacités : du blanc cerné de noir, l'usage des disques. */
function coloursOf({ colours, opacities }: Orders, { palette }: VobSubHeader): [number, number, number, number][] {
  const plain = [0x000000, 0xffffff, 0x000000, 0x808080];
  return colours.map((index, i) => {
    const rgb = palette ? palette[index] : plain[i];
    return [rgb >> 16, (rgb >> 8) & 0xff, rgb & 0xff, opacities[i] * 17];
  });
}
