/**
 * Un sous-titre en images de Blu-ray (PGS), décodé.
 *
 * Un bloc Matroska porte un jeu d'affichage entier : une suite de segments (type sur un octet, taille sur
 * deux). La composition dit ce qui est à l'écran et où ; les palettes, les couleurs ; les objets, les images,
 * en longueurs de plages. Un jeu « normal » (état 0) ne redit pas ce que les précédents ont défini : il se
 * lit avec eux, depuis le dernier départ d'époque.
 *
 * **Le fichier ne dicte ni la taille ni le nombre** : tout est borné ici, et une donnée qui déborde
 * rend `null` — un sous-titre absent, jamais une lecture qui s'arrête.
 */

/** Un bloc tel qu'il est dans le fichier, et une fois dégonflé. Les plus gros mesurés : 16 et 60 Ko. */
export const MAX_BLOCK_BYTES = 2 << 20;
export const MAX_INFLATED_BYTES = 8 << 20;
/** Une image 4K et rien au-delà ; le Blu-ray s'arrête à 1920 × 1080. */
const MAX_SIDE = 4096;
const MAX_CANVAS_PIXELS = 4096 * 2304;
/** La norme en permet deux ; quelques-uns de plus ne coûtent rien, mille coûteraient tout. */
const MAX_COMPOSED = 8;
const MAX_SEGMENTS = 512;

const PALETTE = 0x14;
const OBJECT = 0x15;
const COMPOSITION = 0x16;
const END = 0x80;

interface Crop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ComposedObject {
  id: number;
  x: number;
  y: number;
  crop: Crop | null;
}

interface ObjectPart {
  id: number;
  /** La première partie d'une image : elle en porte la taille. Les suivantes s'y ajoutent. */
  size: { width: number; height: number } | null;
  data: Uint8Array;
}

export interface DisplaySet {
  width: number;
  height: number;
  /** Tout est redit ici : rien d'avant n'est nécessaire. */
  selfContained: boolean;
  paletteId: number;
  objects: ComposedObject[];
  /** Par palette, les entrées écrites : index, Y, Cr, Cb, opacité. */
  palettes: { id: number; entries: Uint8Array }[];
  parts: ObjectPart[];
  /** Déjà décodée : un format dont chaque bloc porte son image entière (`vobsub.ts`). */
  ready?: SubtitleFrame;
  /** Combien de temps elle reste, si le bloc le dit lui-même. */
  lastsUs?: number;
}

/** Une image prête à poser, à sa place dans le cadre du sous-titre. */
export interface SubtitlePicture {
  x: number;
  y: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

export interface SubtitleFrame {
  /** Le cadre où les positions se mesurent — celui du disque, pas celui de l'image du fichier. */
  width: number;
  height: number;
  pictures: SubtitlePicture[];
}

/** Un en-tête zlib (RFC 1950) : méthode 8, et une somme de contrôle sur ses deux octets. Aucun segment ne commence ainsi. */
const isZlib = (data: Uint8Array): boolean => data.length > 2 && (data[0] & 0x0f) === 8 && data[0] <= 0x78 && ((data[0] << 8) | data[1]) % 31 === 0;

/** Les octets du jeu : mkvmerge compresse ces pistes en zlib d'office. `null` : illisible, ou trop gros. */
export async function inflateBlock(data: Uint8Array): Promise<Uint8Array | null> {
  if (data.length > MAX_BLOCK_BYTES) return null;
  if (!isZlib(data)) return data;
  try {
    const reader = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate")).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_INFLATED_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  } catch {
    return null;
  }
}

/** Les segments d'un bloc dégonflé. `null` : pas de composition, ou une taille hors bornes. */
export function parseDisplaySet(data: Uint8Array): DisplaySet | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let set: DisplaySet | null = null;
  const palettes: DisplaySet["palettes"] = [];
  const parts: ObjectPart[] = [];
  let at = 0;
  for (let count = 0; at + 3 <= data.length && count < MAX_SEGMENTS; count++) {
    const type = data[at];
    const size = view.getUint16(at + 1);
    const from = at + 3;
    const to = from + size;
    // Coupé avant sa fin : ce qui précède a été lu, le reste ne se devine pas.
    if (to > data.length) break;
    at = to;
    if (type === END) break;
    if (type === COMPOSITION && size >= 11) {
      const width = view.getUint16(from);
      const height = view.getUint16(from + 2);
      if (width === 0 || height === 0 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_CANVAS_PIXELS) return null;
      const objects: ComposedObject[] = [];
      let p = from + 11;
      for (let n = data[from + 10]; n > 0 && p + 8 <= to && objects.length < MAX_COMPOSED; n--) {
        const cropped = (data[p + 3] & 0x80) !== 0;
        if (cropped && p + 16 > to) break;
        objects.push({
          id: view.getUint16(p),
          x: view.getUint16(p + 4),
          y: view.getUint16(p + 6),
          crop: cropped ? { x: view.getUint16(p + 8), y: view.getUint16(p + 10), width: view.getUint16(p + 12), height: view.getUint16(p + 14) } : null,
        });
        p += cropped ? 16 : 8;
      }
      set = { width, height, selfContained: (data[from + 7] & 0xc0) !== 0, paletteId: data[from + 9], objects, palettes, parts };
    } else if (type === PALETTE && size >= 2) {
      palettes.push({ id: data[from], entries: data.subarray(from + 2, to) });
    } else if (type === OBJECT && size >= 4) {
      const first = (data[from + 3] & 0x80) !== 0;
      if (first && size < 11) continue;
      parts.push({
        id: view.getUint16(from),
        size: first ? { width: view.getUint16(from + 7), height: view.getUint16(from + 9) } : null,
        data: data.subarray(from + (first ? 11 : 4), to),
      });
    }
  }
  return set;
}

/**
 * La palette choisie, chaque jeu ajoutant ou remplaçant des entrées de celle d'avant (un fondu n'envoie que
 * cela). Du plus ancien au plus récent.
 *
 * Y va de 16 à 235, la couleur de 16 à 240, dans la matrice de l'image : BT.709 en haute définition, BT.601 en
 * dessous. Lu comme du plein 0–255, le blanc d'un sous-titre serait gris.
 */
function coloursOf(sets: readonly DisplaySet[], id: number, height: number): Uint32Array | null {
  const bytes = new Uint8ClampedArray(1024);
  let found = false;
  const [rv, gu, gv, bu] = height > 576 ? [1.5748, 0.1873, 0.4681, 1.8556] : [1.402, 0.3441, 0.7141, 1.772];
  for (const set of sets) {
    for (const palette of set.palettes) {
      if (palette.id !== id) continue;
      found = true;
      const e = palette.entries;
      for (let i = 0; i + 5 <= e.length; i += 5) {
        const y = ((e[i + 1] - 16) * 255) / 219;
        const cr = ((e[i + 2] - 128) * 255) / 224;
        const cb = ((e[i + 3] - 128) * 255) / 224;
        const to = e[i] * 4;
        bytes[to] = y + rv * cr;
        bytes[to + 1] = y - gu * cb - gv * cr;
        bytes[to + 2] = y + bu * cb;
        bytes[to + 3] = e[i + 4];
      }
    }
  }
  return found ? new Uint32Array(bytes.buffer) : null;
}

/** La dernière définition complète d'une image : sa première partie, et celles qui la suivent. */
function objectOf(sets: readonly DisplaySet[], id: number): { width: number; height: number; data: Uint8Array[] } | null {
  let found: { width: number; height: number; data: Uint8Array[] } | null = null;
  for (const set of sets) {
    for (const part of set.parts) {
      if (part.id !== id) continue;
      if (part.size) found = { ...part.size, data: [part.data] };
      else found?.data.push(part.data);
    }
  }
  return found;
}

function joined(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** Les longueurs de plages, en pixels. Une ligne trop longue s'arrête à son bord ; le reste demeure transparent. */
function unpack(data: Uint8Array, width: number, height: number, colours: Uint32Array): Uint32Array {
  const pixels = new Uint32Array(width * height);
  let at = 0;
  let x = 0;
  let y = 0;
  while (at < data.length && y < height) {
    let colour = data[at++];
    let run = 1;
    if (colour === 0) {
      const flags = data[at++];
      if (flags === undefined) break;
      if (flags === 0) {
        x = 0;
        y += 1;
        continue;
      }
      run = flags & 0x3f;
      if (flags & 0x40) run = (run << 8) | (data[at++] ?? 0);
      colour = flags & 0x80 ? data[at++] ?? 0 : 0;
    }
    const end = Math.min(width, x + run);
    if (end > x) pixels.fill(colours[colour], y * width + x, y * width + end);
    x = end;
  }
  return pixels;
}

const ALPHA_AT = new Uint8Array(new Uint32Array([0xff000000]).buffer)[3] === 0xff ? 0xff000000 : 0x000000ff;

/** Le rectangle demandé, réduit à ce qui se voit : les disques entourent leurs lignes de marges vides. */
function trimmed(pixels: Uint32Array, width: number, height: number, object: ComposedObject): SubtitlePicture | null {
  const left = Math.min(object.crop?.x ?? 0, width);
  const top = Math.min(object.crop?.y ?? 0, height);
  const right = object.crop ? Math.min(width, left + object.crop.width) : width;
  const bottom = object.crop ? Math.min(height, top + object.crop.height) : height;
  let [x0, y0, x1, y1] = [right, bottom, left, top];
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      if ((pixels[y * width + x] & ALPHA_AT) === 0) continue;
      if (x < x0) x0 = x;
      if (x >= x1) x1 = x + 1;
      if (y < y0) y0 = y;
      y1 = y + 1;
    }
  }
  if (x1 <= x0 || y1 <= y0) return null;
  const [w, h] = [x1 - x0, y1 - y0];
  const out = new Uint32Array(w * h);
  for (let y = 0; y < h; y++) out.set(pixels.subarray((y0 + y) * width + x0, (y0 + y) * width + x1), y * w);
  return { x: object.x + x0 - left, y: object.y + y0 - top, width: w, height: h, rgba: new Uint8ClampedArray(out.buffer) };
}

/**
 * Ce que le dernier de ces jeux met à l'écran. `sets` : depuis le départ de son époque, dans l'ordre. Un objet
 * que rien ne définit est laissé de côté ; les autres s'affichent.
 */
export function composeFrame(sets: readonly DisplaySet[]): SubtitleFrame | null {
  const shown = sets.at(-1);
  if (!shown) return null;
  if (shown.ready) return shown.ready;
  const pictures: SubtitlePicture[] = [];
  const colours = shown.objects.length > 0 ? coloursOf(sets, shown.paletteId, shown.height) : null;
  if (colours) {
    // Le total aussi : huit fois une image pleine tiendrait dans les bornes de chacune.
    let budget = MAX_CANVAS_PIXELS;
    for (const object of shown.objects) {
      const image = objectOf(sets, object.id);
      if (!image || image.width === 0 || image.height === 0 || image.width > MAX_SIDE || image.height > MAX_SIDE) continue;
      budget -= image.width * image.height;
      if (budget < 0) break;
      const picture = trimmed(unpack(joined(image.data), image.width, image.height, colours), image.width, image.height, object);
      if (picture) pictures.push(picture);
    }
  }
  return { width: shown.width, height: shown.height, pictures };
}
