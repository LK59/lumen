// Le PCM : quelles pistes sont sûres, comment un MP4 ou un MOV les décrit, et comment les lire par blocs égaux.
//
// La conversion elle-même (`pcmOpener`, ownAudio.ts) existait sans être branchée. Trois choses lui manquaient :
// - **la disposition.** Un Matroska donne un nombre de canaux et rien d'autre. Un, deux et six se lisent sans pari
//   (L R C LFE Ls Rs, l'ordre WAVE, mesuré contre ffmpeg), huit aussi. Trois est un 2.1 pour ffmpeg et un 3.0 pour `fold` ; quatre,
//   cinq et sept ont chacun plusieurs lectures : refusés, plutôt que des voix dans le caisson ;
// - **la taille.** Un bloc de PCM peut porter des secondes de son, et la conversion en flottants le multiplie jusqu'à quatre fois ;
// - **les MOV.** Un échantillon y vaut une seule trame : 48 000 par seconde, et trois minutes épuisaient la borne du
//   démultiplexeur (`MAX_SAMPLES`). On lit donc ses blocs, coupés en morceaux.
import type { DemuxedAudioPacket } from "./audioDemux";
import type { MatroskaTrack } from "./matroska";

/** Les dispositions qu'un nombre de canaux suffit à dire — voir l'en-tête. */
const SAFE_CHANNELS = new Set([1, 2, 6, 8]);

/** Cette piste PCM a-t-elle un format et une disposition que `pcmOpener` rend sans rien deviner ? */
export function pcmTrackKnown(track: MatroskaTrack): boolean {
  const { codecId, audio } = track;
  if (!audio || !SAFE_CHANNELS.has(audio.channels) || !(audio.sampleRate > 0)) return false;
  // La profondeur absente n'est pas « 16 » : ce serait du bruit à plein volume si elle est autre.
  const bits = audio.bitDepth ?? 0;
  if (codecId === "A_PCM/INT/LIT" || codecId === "A_PCM/INT/BIG") return bits === 8 || bits === 16 || bits === 24 || bits === 32;
  if (codecId === "A_PCM/FLOAT/IEEE" || codecId === "A_PCM/FLOAT/BIG") return bits === 32 || bits === 64;
  return false;
}

/**
 * Le PCM rendu en blocs d'une trame AAC, quelle que soit la taille de ceux du fichier.
 *
 * Un bloc de plusieurs secondes ne tient ainsi jamais décodé entier en mémoire, et une piste de Blu-ray (blocs de 5 ms) ne fait
 * pas deux cents allers-retours par seconde. La taille n'est pas libre : l'encodeur AAC de WebKit sous Linux date ses trames sur
 * les blocs reçus, et quatre trames tirées d'un bloc de 4 096 sortaient à une microseconde l'une de l'autre (29/12/2026).
 */
const BLOCK_FRAMES = 1024;

/** L'écart entre un paquet et la fin du précédent au-delà duquel il y a un trou : la valeur de `withLeadSilence`, au-dessus de l'arrondi des instants Matroska. */
const HOLE_S = 0.008;

export async function* pcmBlocks(
  packets: AsyncIterable<DemuxedAudioPacket>,
  frameBytes: number,
  sampleRate: number
): AsyncGenerator<DemuxedAudioPacket> {
  const blockBytes = BLOCK_FRAMES * frameBytes;
  /** Le début d'un bloc que le paquet suivant complétera. */
  let kept: Uint8Array = new Uint8Array(0);
  /** L'instant de `kept`, compté depuis le dernier calage : pas d'arrondi qui s'additionne. */
  let anchor: number | null = null;
  let done = 0;
  const block = (data: Uint8Array): DemuxedAudioPacket => {
    const packet = { data, timestamp: anchor! + done / sampleRate, duration: data.byteLength / frameBytes / sampleRate };
    done += data.byteLength / frameBytes;
    return packet;
  };
  for await (const packet of packets) {
    const expected = anchor === null ? null : anchor + (done + kept.byteLength / frameBytes) / sampleRate;
    if (packet.silent || expected === null || Math.abs(packet.timestamp - expected) > HOLE_S) {
      if (kept.byteLength > 0) yield block(kept);
      kept = new Uint8Array(0);
      anchor = packet.silent ? null : packet.timestamp;
      done = 0;
      if (packet.silent) {
        yield packet;
        continue;
      }
    }
    let at = 0;
    const bytes = packet.data.byteLength - (packet.data.byteLength % frameBytes);
    if (kept.byteLength > 0) {
      at = Math.min(bytes, blockBytes - kept.byteLength);
      const joined = new Uint8Array(kept.byteLength + at);
      joined.set(kept);
      joined.set(packet.data.subarray(0, at), kept.byteLength);
      kept = joined;
      if (kept.byteLength < blockBytes) continue;
      yield block(kept);
    }
    for (; at + blockBytes <= bytes; at += blockBytes) yield block(packet.data.subarray(at, at + blockBytes));
    kept = packet.data.subarray(at, bytes);
  }
  if (kept.byteLength > 0) yield block(kept);
}

// ─── MP4 et MOV ───────────────────────────────────────────────────────────────────────────────

/** Une boîte, bornée dans le tampon du `moov` : la forme de `Box` (mp4Demux.ts). */
interface BoxRange {
  type: string;
  start: number;
  body: number;
  end: number;
}

export interface Mp4Pcm {
  codecId: string;
  audio: { sampleRate: number; channels: number; bitDepth: number };
}

const at32 = (dv: DataView, box: BoxRange, offset: number): number | null =>
  box.body + offset + 4 <= box.end ? dv.getUint32(box.body + offset) : null;

/**
 * Six ou huit canaux dans l'ordre WAVE, dit par le fichier — sinon faux.
 *
 * Un MOV peut ranger un 5.1 autrement (L R Ls Rs C LFE, C L R…), et sa boîte `chan` ou `chnl` est la seule à le savoir :
 * absente ou dite d'une manière qu'on ne lit pas ici, la piste est refusée.
 */
function waveOrder(dv: DataView, boxes: BoxRange[], channels: number): boolean {
  if (channels <= 2) return true;
  const chan = boxes.find((b) => b.type === "chan");
  if (chan) {
    const tag = at32(dv, chan, 4);
    const bitmap = at32(dv, chan, 8);
    // MPEG_5_1_A : L R C LFE Ls Rs.
    if (channels === 6 && tag === ((121 << 16) | 6)) return true;
    // UseChannelBitmap : les bits sont ceux de WAVE, et les canaux suivent leur ordre. Ambiances arrière ou latérales.
    if (tag === 1 << 16) return channels === 6 ? bitmap === 0x3f || bitmap === 0x60f : channels === 8 && bitmap === 0x63f;
    return false;
  }
  const chnl = boxes.find((b) => b.type === "chnl");
  // Version 0, disposition par canaux, donnée position par position (ISO 14496-12, positions de 23091-3).
  if (!chnl || channels !== 6 || chnl.end - chnl.body < 12 || dv.getUint8(chnl.body) !== 0) return false;
  if (!(dv.getUint8(chnl.body + 4) & 1) || dv.getUint8(chnl.body + 5) !== 0) return false;
  const positions = Array.from({ length: 6 }, (_, i) => dv.getUint8(chnl.body + 6 + i)).join(" ");
  return positions === "0 1 2 3 4 5" || positions === "0 1 2 3 8 9";
}

/** La piste PCM que décrit cette entrée d'échantillon, ou `null` : autre chose, ou une forme qu'on ne lit pas. */
export function mp4Pcm(
  bytes: Uint8Array,
  entry: BoxRange,
  /** Les boîtes de l'entrée, celles de `wave` comprises. */
  boxes: BoxRange[],
  audio: { sampleRate: number; channels: number }
): Mp4Pcm | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = dv.getUint16(entry.start + 16);
  const find = (type: string) => boxes.find((b) => b.type === type);
  let bits: number;
  let little: boolean;
  let float = false;
  switch (entry.type) {
    case "sowt":
    case "twos":
      // Huit bits signés sous le même nom : pas ce que lit `pcmOpener`, qui les prend non signés.
      bits = dv.getUint16(entry.start + 26);
      if (bits !== 16) return null;
      little = entry.type === "sowt";
      break;
    case "in24":
    case "in32":
    case "fl32":
    case "fl64": {
      bits = Number(entry.type.slice(2));
      float = entry.type.startsWith("fl");
      // Gros-boutiste, sauf si `enda` dit le contraire.
      const enda = find("enda");
      little = !!enda && enda.end - enda.body >= 2 && dv.getUint16(enda.body) === 1;
      break;
    }
    case "lpcm": {
      if (version !== 2 || entry.start + 72 > entry.end) return null;
      bits = dv.getUint32(entry.start + 56);
      const flags = dv.getUint32(entry.start + 60);
      float = (flags & 1) !== 0;
      little = (flags & 2) === 0;
      // Entier signé, tassé, entrelacé : 24 bits dans 32, ou un canal par plan, se liraient de travers.
      if ((!float && !(flags & 4)) || flags & 0x20 || bits < 16) return null;
      if (dv.getUint32(entry.start + 64) !== (audio.channels * bits) / 8 || dv.getUint32(entry.start + 68) !== 1) return null;
      break;
    }
    case "ipcm":
    case "fpcm": {
      const pcmC = find("pcmC");
      if (!pcmC || pcmC.end - pcmC.body < 6) return null;
      little = (dv.getUint8(pcmC.body + 4) & 1) === 1;
      bits = dv.getUint8(pcmC.body + 5);
      float = entry.type === "fpcm";
      if (bits < 16) return null;
      break;
    }
    default:
      return null;
  }
  const codecId = `A_PCM/${float ? (little ? "FLOAT/IEEE" : "FLOAT/BIG") : little ? "INT/LIT" : "INT/BIG"}`;
  const described = { codecId, audio: { ...audio, bitDepth: bits } };
  if (!waveOrder(dv, boxes, audio.channels) || !pcmTrackKnown(described as MatroskaTrack)) return null;
  return described;
}

/** Un dixième de seconde par morceau lu d'un MOV : 36 000 entrées par heure de film. */
const PIECE_S = 0.1;

export interface PcmTable {
  offsets: Float64Array;
  sizes: Uint32Array;
  dtsUs: Float64Array;
  lastDurationUs: number;
}

/**
 * La table des échantillons d'une piste PCM, par morceaux d'un bloc et non par trame.
 *
 * `null` quand les tables ne disent pas une piste ordinaire (cadence variable ou qui n'est pas celle du son, taille de trame
 * inattendue) : la piste garde alors le refus d'avant. `reserve` compte les morceaux dans le budget du fichier.
 */
export function pcmChunkTable(
  bytes: Uint8Array,
  boxes: BoxRange[],
  pcm: Mp4Pcm,
  timescale: number,
  shiftTicks: number,
  reserve: (count: number) => void
): PcmTable | null {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const find = (type: string) => boxes.find((b) => b.type === type);
  /** Le nombre d'entrées d'une table, si elles tiennent toutes dans sa boîte. */
  const entries = (box: BoxRange | undefined, size: number): number | null => {
    const count = box ? at32(dv, box, 4) : null;
    return count !== null && 8 + count * size <= box!.end - box!.body ? count : null;
  };
  const stsz = find("stsz");
  const stts = find("stts");
  const stsc = find("stsc");
  const wide = find("co64");
  const chunks = find("stco") ?? wide;
  const sttsCount = entries(stts, 8);
  const runs = entries(stsc, 12);
  const chunkCount = entries(chunks, chunks === wide ? 8 : 4);
  const total = stsz ? at32(dv, stsz, 8) : null;
  if (!stsz || !stts || !stsc || !chunks || !sttsCount || !runs || !chunkCount || !total) return null;

  const { sampleRate, channels, bitDepth } = pcm.audio;
  const frameBytes = (channels * bitDepth) / 8;
  // QuickTime écrit parfois 1 pour « une trame » ; toute autre taille dit un autre rangement que le nôtre.
  const fixed = at32(dv, stsz, 4);
  if (fixed !== frameBytes && fixed !== 1) return null;
  const delta = dv.getUint32(stts.body + 12);
  for (let r = 1; r < sttsCount; r++) if (dv.getUint32(stts.body + 12 + r * 8) !== delta) return null;
  if (Math.abs((delta * sampleRate) / timescale - 1) > 0.001) return null;

  const step = Math.max(1, Math.round(sampleRate * PIECE_S));
  const offsets: number[] = [];
  const sizes: number[] = [];
  const dtsUs: number[] = [];
  const usPerTick = 1e6 / timescale;
  let frame = 0;
  let last = 0;
  for (let r = 0; r < runs && frame < total; r++) {
    const first = dv.getUint32(stsc.body + 8 + r * 12) - 1;
    const perChunk = dv.getUint32(stsc.body + 12 + r * 12);
    const next = r + 1 < runs ? dv.getUint32(stsc.body + 8 + (r + 1) * 12) - 1 : chunkCount;
    if (perChunk === 0) continue;
    for (let c = Math.max(0, first); c < next && c < chunkCount && frame < total; c++) {
      const frames = Math.min(perChunk, total - frame);
      const at = chunks.body + 8 + c * (chunks === wide ? 8 : 4);
      const offset = chunks === wide ? dv.getUint32(at) * 2 ** 32 + dv.getUint32(at + 4) : dv.getUint32(at);
      reserve(Math.ceil(frames / step));
      for (let k = 0; k < frames; k += step) {
        last = Math.min(step, frames - k);
        offsets.push(offset + k * frameBytes);
        sizes.push(last * frameBytes);
        dtsUs.push(Math.round(((frame + k) * delta - shiftTicks) * usPerTick));
      }
      frame += frames;
    }
  }
  if (frame < total) return null;
  return {
    offsets: Float64Array.from(offsets),
    sizes: Uint32Array.from(sizes),
    dtsUs: Float64Array.from(dtsUs),
    lastDurationUs: Math.round(last * delta * usPerTick),
  };
}
