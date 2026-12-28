import type { BufferQueue } from "./bufferQueue";
import { readSamples, stretchFirst, type LaneInit } from "./lightSegments";
import { mediaSegment } from "./mp4Muxer";

/**
 * Le raccord de deux sources dans les mêmes tampons : ce qui suit l'image clé est retiré, le tampon
 * apprend le nouvel en-tête, et l'image clé ferme le trou que la norme ouvre devant elle. Mesuré sur iPhone avant d'entrer
 * dans le lecteur : 0,13 à 0,21 s sans image nouvelle, aucune attente (mesuré le 27/12/2026).
 */

/** Où en est la tête, et jusqu'où chaque tampon la couvre (horloge du lecteur). */
export interface SourceEnds {
  head: number;
  image: number;
  sound: number | null;
}

export interface SourceJoin {
  /** L'image clé où commence la nouvelle source (horloge du fichier). */
  at: number;
  video: { mime: string; init: Uint8Array; lane: LaneInit };
  audio: { mime: string; init: Uint8Array } | null;
}

export interface JoinReport {
  /** Horloge du lecteur. */
  joinAt: number;
  headAt: number;
  /** Le trou que la norme a ouvert devant le raccord, puis celui que Safari a laissé après l'envoi. */
  holeMs: number;
  gapMs: number;
  tookMs: number;
}

/** Au-delà d'une demi-seconde, ce n'est plus un raccord : tenir l'image clé figerait l'écran. */
const MAX_HOLE_S = 0.5;

async function describe(ops: BufferQueue, { mime, init }: { mime: string; init: Uint8Array }): Promise<void> {
  const buffer = ops.buffer as SourceBuffer & { changeType?: (type: string) => void };
  if (typeof buffer.changeType === "function") await ops.enqueue(() => buffer.changeType!(mime));
  await ops.enqueue(() => ops.buffer.appendBuffer(init as BufferSource));
}

/** Le trou autour de cet instant, dans le tampon tel qu'il est : la fin de ce qui précède, le début de ce qui suit. */
function around(ops: BufferQueue, at: number): { before: number | null; after: number | null } {
  const ranges = ops.buffer.buffered;
  let before: number | null = null;
  let after: number | null = null;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.end(i) > at + 0.001) after = after === null ? ranges.start(i) : Math.min(after, ranges.start(i));
    if (ranges.start(i) < at - 0.001) before = Math.max(before ?? 0, Math.min(at, ranges.end(i)));
  }
  return { before, after };
}

/**
 * Pose le premier morceau d'une nouvelle source. `clear` : retirer de ce tampon tout ce qui suit cet instant. Les deux
 * tampons ont changé d'en-tête quand la promesse se résout, quoi qu'il arrive entre-temps : la suite peut être envoyée.
 */
export async function joinSource(
  join: SourceJoin,
  fragment: Uint8Array,
  videoOps: BufferQueue,
  audioOps: BufferQueue | null,
  head: () => number,
  clear: (ops: BufferQueue, from: number) => Promise<void>
): Promise<JoinReport> {
  const began = performance.now();
  const { lane } = join.video;
  const { timescale } = lane.info;
  const samples = readSamples(fragment, lane);
  const joinAt = (samples[0].decodeTime + samples[0].compositionOffset) / timescale;
  const headAt = head();
  await clear(videoOps, joinAt - 0.002);
  await Promise.all([describe(videoOps, join.video), audioOps && join.audio ? describe(audioOps, join.audio) : null]);
  // Ce qui a été montré jusqu'ici s'arrête là ; une à trois images d'avant ont pu partir avec celles dont elles dépendaient.
  const { before } = around(videoOps, joinAt);
  const hole = before === null ? 0 : joinAt - before;
  const send = (ticks: number) => {
    const bytes = ticks > 0 ? mediaSegment(lane.info, 1, stretchFirst(samples, ticks)) : fragment;
    return videoOps.enqueue(() => videoOps.buffer.appendBuffer(bytes as BufferSource));
  };
  const fillable = (seconds: number) => seconds > 0.0005 && seconds < MAX_HOLE_S;
  await send(fillable(hole) ? Math.round(hole * timescale) : 0);
  // Safari retire, à l'envoi, des images d'avant que son retrait avait laissées (iPhone, 27/12/2026) : on regarde après aussi.
  const seen = around(videoOps, joinAt);
  const gap = seen.before !== null && seen.after !== null ? Math.max(0, seen.after - seen.before) : 0;
  if (seen.before !== null && gap > 0.001 && fillable(gap)) await send(Math.ceil((joinAt - seen.before) * timescale));
  return { joinAt, headAt, holeMs: Math.round(hole * 1000), gapMs: Math.round(gap * 1000), tookMs: Math.round(performance.now() - began) };
}
