/**
 * Les blocs d'images d'un film, gardés compressés, et l'image de l'instant.
 *
 * Les blocs arrivent au passage de la lecture, comme les répliques de texte. Trois choses les en distinguent :
 * ils pèsent (d'où un plafond en octets), un bloc peut avoir besoin des précédents, et l'index du fichier les
 * nomme un par un. Cet index dit donc, à chaque instant, quel bloc devrait être à l'écran : s'il manque —
 * saut au milieu d'une réplique, piste choisie en cours de film, bloc retiré faute de place —, il est relu seul.
 */

import type { ByteSource } from "../byteSource";
import { readingAs } from "../byteSource";
import { forEachChild, readElementHeader, readUint, UNREADABLE } from "../ebml";
import { parseBlock, strippedHeadersOf, type CuePoint, type MatroskaFile, type MediaSample } from "../matroska";
import { ID } from "../matroskaIds";
import { isVobSubCodec } from "../subtitleMarkup";
import { composeFrame, inflateBlock, MAX_BLOCK_BYTES, parseDisplaySet, type DisplaySet, type SubtitleFrame } from "./decode";
import { parseVobSub, parseVobSubHeader, type VobSubHeader } from "./vobsub";

/** Une piste complète pèse 5 à 15 Mo compressée : la plupart des films y tiennent, et le reste se relit. */
const MAX_HELD_BYTES = 8 << 20;
/** Un jeu qui s'appuie sur plus de jeux que cela n'est pas suivi : un fondu en envoie une trentaine. */
const MAX_EPOCH_SETS = 64;
/** Sans durée ni index, rien ne dit quand une image s'en va. */
const UNKNOWN_DURATION_US = 10_000_000;
/** Un bloc illisible n'est pas redemandé sans fin ; une lecture abandonnée par un saut a droit à une autre. */
const MAX_READS = 3;

interface Block {
  us: number;
  durationUs: number | null;
  data: Uint8Array;
}

/** Ce qui est à l'écran, et jusqu'à quand il est inutile de regarder à nouveau (µs, horloge du fichier). */
export interface ShownFrame {
  /** Nomme l'image : tant qu'elle ne change pas, il n'y a rien à redessiner. */
  key: number;
  frame: SubtitleFrame | null;
}

/** L'indice du dernier élément à cet instant ou avant, −1 sinon. */
function lastAt(list: readonly { us: number }[], us: number): number {
  let [low, high] = [0, list.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle].us <= us) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

export class PgsBlocks {
  private readonly tracks = new Map<number, Block[]>();
  private held = 0;
  private file: MatroskaFile | null = null;
  private source: ByteSource | null = null;
  private index = new Map<number, (CuePoint & { us: number })[]>();
  /** Les pistes au format DVD : leurs couleurs sont dans l'en-tête de la piste, pas dans les blocs. */
  private vobSub = new Map<number, VobSubHeader>();
  private readonly reads = new Map<string, number>();
  private reading = false;
  /** Les derniers jeux lus, pour qu'un fondu ne relise pas son époque à chaque pas. */
  private readonly parsed = new Map<string, DisplaySet | null>();

  /** Le fichier de ce pipeline, et de quoi y relire un bloc. Rappelé à chaque reconstruction. */
  attach(file: MatroskaFile, source: ByteSource): void {
    this.source = readingAs(source, "sous-titres");
    if (this.file === file) return;
    this.file = file;
    this.index = new Map();
    this.vobSub = new Map(file.tracks.filter((t) => isVobSubCodec(t.codecId)).map((t) => [t.number, parseVobSubHeader(t.codecPrivate)]));
  }

  /** Un bloc passé sous le lecteur. Ses octets sont déjà à nous (`ImageSubtitles.push`). */
  add(sample: MediaSample, playhead = sample.timestampUs, selected: number | null = null): void {
    if (sample.data.length > MAX_BLOCK_BYTES) return;
    let blocks = this.tracks.get(sample.trackNumber);
    if (!blocks) this.tracks.set(sample.trackNumber, (blocks = []));
    const at = lastAt(blocks, sample.timestampUs);
    // Une relecture — saut en arrière, reconstruction — redonne les mêmes.
    if (at >= 0 && blocks[at].us === sample.timestampUs) return;
    blocks.splice(at + 1, 0, { us: sample.timestampUs, durationUs: sample.durationUs, data: sample.data });
    this.held += sample.data.length;
    while (this.held > MAX_HELD_BYTES && this.dropFarthest(playhead, selected));
  }

  get heldBytes(): number {
    return this.held;
  }

  /** Retire le bloc le plus loin de la tête, d'abord dans les pistes que personne ne regarde. */
  private dropFarthest(playhead: number, selected: number | null): boolean {
    let best: { blocks: Block[]; first: boolean; away: number } | undefined;
    for (const wanted of [false, true]) {
      for (const [track, blocks] of this.tracks) {
        if ((track === selected) !== wanted || blocks.length === 0) continue;
        const start = { blocks, first: true, away: Math.abs(blocks[0].us - playhead) };
        const end = { blocks, first: false, away: Math.abs(blocks[blocks.length - 1].us - playhead) };
        const farther = start.away > end.away ? start : end;
        if (!best || farther.away > best.away) best = farther;
      }
      if (best) break;
    }
    const gone = best?.first ? best.blocks.shift() : best?.blocks.pop();
    if (!gone) return false;
    this.held -= gone.data.length;
    return true;
  }

  private cuesOf(track: number): (CuePoint & { us: number })[] {
    let cues = this.index.get(track);
    if (!cues) {
      cues = (this.file?.cues ?? []).filter((cue) => cue.track === track).map((cue) => ({ ...cue, us: cue.timeUs }));
      this.index.set(track, cues);
    }
    return cues;
  }

  /**
   * L'image de cette piste à cet instant. `undefined` : pas encore connue — un bloc est en route ; l'appelant
   * n'affiche rien et redemande. `changesAt` : le prochain changement connu, pour tomber juste entre deux
   * battements de l'horloge du lecteur.
   */
  async at(track: number, us: number): Promise<{ shown: ShownFrame | undefined; changesAt: number | null }> {
    const blocks = this.tracks.get(track) ?? [];
    const cues = this.cuesOf(track);
    const i = lastAt(blocks, us);
    const cue = cues[lastAt(cues, us)];
    const next = Math.min(blocks[i + 1]?.us ?? Infinity, cues[lastAt(cues, us) + 1]?.us ?? Infinity);
    const until = (end: number) => (Math.min(end, next) === Infinity ? null : Math.min(end, next));
    if (cue && (i < 0 || blocks[i].us < cue.us) && this.want(cue)) return { shown: undefined, changesAt: until(Infinity) };
    const block = blocks[i];
    // Le bloc voulu est perdu pour de bon : rien, plutôt que la réplique d'avant.
    if (!block || (cue && block.us < cue.us)) return { shown: { key: -1, frame: null }, changesAt: until(Infinity) };
    let end = block.durationUs !== null ? block.us + block.durationUs : cues.length > 0 ? Infinity : block.us + UNKNOWN_DURATION_US;
    if (us >= end) return { shown: { key: -1, frame: null }, changesAt: until(Infinity) };

    // Depuis le départ de l'époque : on remonte jusqu'à un jeu qui se suffit.
    const sets: DisplaySet[] = [];
    for (let k = i; k >= 0 && sets.length < MAX_EPOCH_SETS; k--) {
      const set = await this.setOf(track, blocks[k]);
      // Illisible : celui de l'instant ne montre rien ; un plus ancien arrête la remontée.
      if (!set) break;
      sets.unshift(set);
      if (set.selfContained || set.objects.length === 0) break;
      const before = cues[lastAt(cues, blocks[k].us - 1)];
      if (before && (blocks[k - 1]?.us ?? -1) < before.us && this.want(before)) return { shown: undefined, changesAt: until(end) };
    }
    const last = sets.at(-1);
    if (block.durationUs === null && last?.lastsUs !== undefined) {
      end = block.us + last.lastsUs;
      if (us >= end) return { shown: { key: -1, frame: null }, changesAt: until(Infinity) };
    }
    if (!last || (await this.setOf(track, block)) !== last) return { shown: { key: -1, frame: null }, changesAt: until(end) };
    return { shown: { key: block.us, frame: composeFrame(sets) }, changesAt: until(end) };
  }

  private async setOf(track: number, block: Block): Promise<DisplaySet | null> {
    const name = `${track}:${block.us}`;
    const known = this.parsed.get(name);
    if (known !== undefined) return known;
    const bytes = await inflateBlock(block.data);
    const dvd = this.vobSub.get(track);
    const set = bytes ? (dvd ? parseVobSub(bytes, dvd) : parseDisplaySet(bytes)) : null;
    this.parsed.set(name, set);
    if (this.parsed.size > MAX_EPOCH_SETS + 1) this.parsed.delete(this.parsed.keys().next().value!);
    return set;
  }

  /** Demande un bloc que l'index nomme. Faux : il n'y a plus rien à en attendre. */
  private want(cue: CuePoint): boolean {
    const name = `${cue.track}:${cue.timeUs}`;
    const reads = this.reads.get(name) ?? 0;
    if (cue.blockOffset === undefined || !this.source || !this.file) return false;
    if (this.reading) return true;
    if (reads >= MAX_READS) return false;
    this.reads.set(name, reads + 1);
    this.reading = true;
    void readIndexedBlock(this.source, this.file, cue)
      .then((sample) => {
        if (sample) this.add(sample, cue.timeUs, cue.track);
        else this.reads.set(name, MAX_READS);
      })
      // Un saut a abandonné la lecture, ou le réseau a manqué : redemandé au prochain instant.
      .catch(() => {})
      .finally(() => {
        this.reading = false;
      });
    return true;
  }
}

/** Un seul bloc, là où l'index le dit — sans lire la grappe, qui pèse des mégaoctets d'image. */
export async function readIndexedBlock(source: ByteSource, file: MatroskaFile, cue: CuePoint): Promise<MediaSample | null> {
  if (cue.blockOffset === undefined) return null;
  const cluster = await readElementHeader(source, cue.clusterOffset);
  if (!cluster || cluster === UNREADABLE || cluster.id !== ID.Cluster) return null;
  const element = await readElementHeader(source, cluster.offset + cue.blockOffset);
  if (!element || element === UNREADABLE || element.size === null || element.size > MAX_BLOCK_BYTES) return null;
  let data: Uint8Array | null = null;
  let ticks: number | null = null;
  if (element.id === ID.SimpleBlock) data = await source.read(element.offset, element.size);
  else if (element.id === ID.BlockGroup) {
    await forEachChild(source, element.offset, element.offset + element.size, async (child) => {
      if (child.size === null) return "stop";
      if (child.id === ID.Block) data = await source.read(child.offset, child.size);
      if (child.id === ID.BlockDuration) ticks = readUint(await source.read(child.offset, Math.min(8, child.size)));
      return "continue";
    });
  }
  if (!data) return null;
  const sample = parseBlock(data, 0, file.timestampScaleNs, element.id === ID.SimpleBlock, true, strippedHeadersOf(file))[0];
  if (!sample || sample.trackNumber !== cue.track) return null;
  return {
    ...sample,
    data: sample.data.slice(),
    // L'heure de l'index est celle du bloc : la grappe n'a pas à être lue pour la connaître.
    timestampUs: cue.timeUs,
    durationUs: ticks === null ? null : Math.round((ticks * file.timestampScaleNs) / 1000),
  };
}
