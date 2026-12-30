import { body, boxes, damaged, Fields, FragmentMetadata } from "./fmp4Boxes";

/** Trois heures en fragments d'une seconde sur dix pistes en font 108 000 : `mfra` a une table par piste. */
const MAX_ENTRIES = 400_000;
const MAX_INDEX_BOXES = 32;
/**
 * Des `sidx` rangés chacun devant ses fragments se suivent d'un bout à l'autre du film : une requête par maillon, avant
 * la première image. Au-delà de quatre, le fichier se lit depuis le début plutôt que de faire attendre.
 */
const MAX_CHAIN = 4;

export interface FragmentPoint {
  track: number;
  timeUs: number;
  offset: number;
}

export interface FragmentIndex {
  points: FragmentPoint[];
  endUs: number | null;
  complete: boolean;
}

function clock(value: number, scale: number): number {
  return Math.round(value * 1e6 / scale);
}

/** Plusieurs index globaux peuvent coexister (un par piste). Un index hiérarchique adresse
 * d'autres sidx, et first_offset est relatif à la fin de chaque boîte, jamais au début du média.
 */
export async function segmentIndex(
  meta: FragmentMetadata, offsets: number[], video: number
): Promise<FragmentIndex> {
  const points: FragmentPoint[] = [];
  let endUs: number | null = null;
  let entries = 0;
  let boxesRead = 0;
  const visited = new Map<number, number>();
  async function visit(at: number, limit: number, depth: number): Promise<number> {
    const known = visited.get(at);
    if (known !== undefined) return known;
    if (++boxesRead > MAX_INDEX_BOXES || depth > 4) damaged("chaîne sidx démesurée");
    const box = await meta.box(at);
    if (!box || box.type !== "sidx" || box.end > limit || box.end > meta.size) damaged("référence sidx invalide");
    const fields = new Fields(await meta.payload(box));
    const { version } = fields.full();
    if (version > 1) damaged("version sidx inconnue");
    const track = fields.u32();
    const scale = fields.u32();
    if (!scale) damaged("échelle sidx nulle");
    let ticks = version === 1 ? fields.u64() : fields.u32();
    let offset = box.end + (version === 1 ? fields.u64() : fields.u32());
    fields.skip(2);
    const count = fields.u16();
    entries += count;
    if (entries > MAX_ENTRIES || count * 12 > fields.left) damaged("table sidx démesurée ou incomplète");
    let edge = offset;
    for (let i = 0; i < count; i++) {
      const ref = fields.u32();
      const duration = fields.u32();
      const sap = fields.u32();
      const length = ref & 0x7fffffff;
      const end = offset + length;
      if (!length || !Number.isSafeInteger(end)) damaged("plage sidx invalide");
      if (offset >= meta.size) break;
      if (ref >>> 31) {
        if (end <= meta.size) edge = Math.max(edge, await visit(offset, end, depth + 1));
      } else {
        // Les types 1 à 3 commencent sur une image où un décodeur peut partir (3 : CRA, dont le remultiplexeur écarte
        // les RASL). 0 dit « non précisé » : FFmpeg l'écrit, d'autres laissent tout le champ à zéro. Si l'image n'en est
        // pas une, le remultiplexeur repart de plus tôt (`backUp`).
        if (((sap >>> 28) & 7) <= 3) {
          points.push({ track: track || video, timeUs: clock(ticks + (sap & 0x0fffffff), scale), offset });
        }
        // Un index écrit avant la fin peut annoncer un mdat qui n'est pas encore là.
        if (end <= meta.size) endUs = Math.max(endUs ?? 0, clock(ticks + duration, scale));
      }
      ticks += duration;
      if (!Number.isSafeInteger(ticks)) damaged("horloge sidx hors précision");
      offset = end;
    }
    edge = Math.max(edge, offset);
    visited.set(at, edge);
    return edge;
  }

  for (const at of offsets) await visit(at, meta.size, 0);
  // Un multiplexeur peut juxtaposer des sidx de la même piste avec leurs fragments.
  let edge = Math.max(0, ...visited.values());
  for (let i = 0; edge > 0 && edge < meta.size && i < MAX_CHAIN; i++) {
    const box = await meta.box(edge);
    if (!box || box.end > meta.size) break;
    if (box.type === "sidx") edge = await visit(edge, meta.size, 0);
    else if (["styp", "emsg", "free", "skip", "mfra"].includes(box.type)) edge = box.end;
    else break;
  }
  return { points, endUs, complete: edge >= meta.size };
}

/** mfro donne la position du mfra depuis le dernier octet. Aucun balayage du mdat. */
export async function randomAccessIndex(
  meta: FragmentMetadata, timeUs: (track: number, ticks: number) => number | undefined
): Promise<FragmentPoint[]> {
  const last = await meta.read(meta.size - 16, 16);
  if (last.length !== 16 || String.fromCharCode(...last.subarray(4, 8)) !== "mfro") return [];
  const tail = await meta.box(meta.size - 16);
  if (!tail || tail.type !== "mfro" || tail.end !== meta.size || tail.body !== meta.size - 8) return [];
  const footer = new Fields(await meta.payload(tail));
  if (footer.full().version !== 0) return [];
  const size = footer.u32();
  if (size < 24 || size > meta.size) return [];
  const box = await meta.box(meta.size - size);
  if (!box || box.type !== "mfra" || box.end !== meta.size) return [];
  const bytes = await meta.payload(box);
  const points: FragmentPoint[] = [];
  let entries = 0;
  for (const tfra of boxes(bytes)) {
    if (tfra.type !== "tfra") continue;
    const fields = new Fields(body(bytes, tfra));
    const { version } = fields.full();
    if (version > 1) damaged("version tfra inconnue");
    const track = fields.u32();
    const widths = fields.u32();
    const locatorBytes = ((widths >>> 4) & 3) + ((widths >>> 2) & 3) + (widths & 3) + 3;
    const count = fields.u32();
    entries += count;
    if (entries > MAX_ENTRIES || count * ((version === 1 ? 16 : 8) + locatorBytes) > fields.left) {
      damaged("table tfra démesurée ou incomplète");
    }
    for (let i = 0; i < count; i++) {
      const ticks = version === 1 ? fields.u64() : fields.u32();
      const offset = version === 1 ? fields.u64() : fields.u32();
      fields.skip(locatorBytes);
      const time = timeUs(track, ticks);
      if (time !== undefined && offset < box.start) points.push({ track, timeUs: time, offset });
    }
  }
  return points;
}
