// Les répliques commencées avant l'endroit d'où la lecture reprend.
//
// Un saut, une ouverture en cours de film, la reprise après une coupure : la lecture repart de la grappe de l'image clé
// d'avant, et ne voit passer que les blocs qui la suivent. Une réplique commencée plus tôt, encore à l'écran à
// l'instant voulu, n'était jamais lue : rien jusqu'à la suivante, en texte simple comme en style (mesuré le 30/12/2026
// dans les trois moteurs, saut à 31 s au milieu d'une réplique de 28,7 à 34,7 s, image clé à 30 s). L'index du fichier
// nomme chaque bloc de sous-titres, avec sa place et le plus souvent sa durée (mkvmerge et ffmpeg l'écrivent) : ceux
// qui couvrent l'instant sont relus seuls, comme une image de sous-titres (pgs/blocks.ts).
import type { ByteSource } from "./byteSource";
import { readIndexedBlock } from "./indexedBlock";
import type { CuePoint, MatroskaFile, MediaSample } from "./matroska";

/** Sans durée dans l'index, le dernier bloc d'une piste est regardé s'il a commencé moins de tant avant. */
const UNTIMED_LOOKBACK_US = 10_000_000;
/** Plus de répliques que cela à un instant donné ne se relisent pas : quarante pistes de langues, par exemple. */
export const MAX_LOOKBACK_LINES = 32;
/** Une réplique de texte, même ASS chargé, tient dans ce qui est lu d'un coup autour d'elle. */
const MAX_LINE_BYTES = 64 << 10;
/** Ce qu'une requête lit autour du premier octet demandé : un en-tête de grappe, ou des blocs voisins. */
const WINDOW_BYTES = 16 << 10;

/**
 * Les blocs de sous-titres que la lecture qui repart de `fromOffset` ne verra pas et qui sont à l'écran à `atUs`
 * (horloge du fichier) : dans une grappe antérieure, commencés avant, finis après.
 */
export function linesBefore(file: MatroskaFile, tracks: ReadonlySet<number>, fromOffset: number, atUs: number): CuePoint[] {
  const found: CuePoint[] = [];
  const untimed = new Map<number, CuePoint>();
  for (const cue of file.cues) {
    if (cue.timeUs > atUs) break;
    if (!tracks.has(cue.track) || cue.blockOffset === undefined || cue.clusterOffset >= fromOffset) continue;
    if (cue.durationUs === undefined) {
      if (atUs - cue.timeUs <= UNTIMED_LOOKBACK_US) untimed.set(cue.track, cue);
    } else if (cue.timeUs + cue.durationUs > atUs) found.push(cue);
  }
  found.push(...untimed.values());
  return found.slice(-MAX_LOOKBACK_LINES);
}

/**
 * Lit ces blocs, et garde ceux qui couvrent `atUs`. Par petites requêtes exactes quand la source le permet
 * (`readExactly`) : 16 Kio autour de l'en-tête de grappe et autant autour des blocs, au lieu des morceaux de 1 Mio du
 * cache, qu'elles ne chassent pas. Les répliques des différentes langues d'un même instant se suivent dans le fichier
 * et tombent dans la même fenêtre.
 */
export async function readLines(source: ByteSource & { readExactly?: (start: number, end: number) => Promise<Uint8Array> }, file: MatroskaFile, cues: CuePoint[], atUs: number, fallbackUs: number): Promise<MediaSample[]> {
  const reader = source.readExactly ? windowed(source as ByteSource & { readExactly: (start: number, end: number) => Promise<Uint8Array> }) : source;
  const lines: MediaSample[] = [];
  for (const cue of cues) {
    const sample = await readIndexedBlock(reader, file, cue, MAX_LINE_BYTES);
    if (sample && sample.timestampUs + (sample.durationUs ?? fallbackUs) > atUs) lines.push(sample);
  }
  return lines;
}

/** Une source qui garde la dernière fenêtre lue : les petites lectures d'un en-tête puis d'un bloc en font une requête. */
function windowed(source: ByteSource & { readExactly: (start: number, end: number) => Promise<Uint8Array> }): ByteSource {
  let at = -1;
  let bytes: Uint8Array = new Uint8Array(0);
  return {
    size: source.size,
    async read(offset: number, length: number) {
      if (at < 0 || offset < at || offset + length > at + bytes.length) {
        const end = Math.min(source.size, offset + Math.max(length, WINDOW_BYTES)) - 1;
        bytes = end >= offset ? await source.readExactly(offset, end) : new Uint8Array(0);
        at = offset;
      }
      return bytes.subarray(offset - at, Math.min(bytes.length, offset - at + length));
    },
    close() {},
  };
}
