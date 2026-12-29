import { avcCodecString, hevcCodecString } from "./codecConfig";
import { initSegment, mediaSegment, type MuxSample, type MuxTrackInfo } from "./mp4Muxer";

/**
 * Les morceaux HLS fMP4 du serveur, lus pour être donnés à une MediaSource de la page. Le serveur mêle image et son dans chaque segment ; ici chaque piste est relue échantillon par
 * échantillon et réécrite par le muxeur du dépôt, seule dans ses morceaux : on peut alors changer l'image sans toucher
 * au son, et décaler les instants sans dépendre de `timestampOffset` ni de la façon dont chaque moteur lit une liste
 * d'édition (`elst`). Les octets des images et du son ne sont jamais modifiés.
 */

export interface LaneInit {
  kind: "video" | "audio";
  codec: string;
  mime: string;
  info: MuxTrackInfo;
  /** `elst` : l'instant du média qui se montre à zéro, en unités de la piste. Retiré des instants à la réécriture. */
  mediaStart: number;
}

export interface LaneChunk {
  bytes: Uint8Array;
  /** Première présentation et fin de la dernière, en secondes, décalage compris. */
  start: number;
  end: number;
  frames: number;
  startsOnKey: boolean;
  /** Images montrées avant la première dans l'ordre de décodage (GOP ouvert) : à zéro, le raccord est net. */
  leading: number;
}

interface Box {
  type: string;
  body: number;
  end: number;
}

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const v = view(b);
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = v.getUint32(at);
    let body = at + 8;
    if (size === 1 && at + 16 <= to) {
      size = Number(v.getBigUint64(at + 8));
      body = at + 16;
    } else if (size === 0) size = to - at;
    if (size < body - at || at + size > to) throw new Error("morceau coupé");
    out.push({ type: String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]), body, end: at + size });
    at += size;
  }
  return out;
}

function find(b: Uint8Array, from: { body: number; end: number }, ...path: string[]): Box | null {
  let at: { body: number; end: number } | null = from;
  for (const type of path) at = at ? (boxes(b, at.body, at.end).find((x) => x.type === type) ?? null) : null;
  return at as Box | null;
}

/** L'entrée d'échantillon (`hvc1`, `avc1`, `mp4a`, `ac-3`…) telle quelle, `hev1` renommé (Safari le refuse). */
function sampleEntryOf(b: Uint8Array, trak: Box): { entry: Uint8Array; type: string; codec: string } {
  const stsd = find(b, trak, "mdia", "minf", "stbl", "stsd");
  const first = stsd && boxes(b, stsd.body + 8, stsd.end)[0];
  if (!first) throw new Error("piste sans description");
  const entry = b.slice(first.body - 8, first.end);
  const inner = (skip: number, type: string) => {
    const box = boxes(b, first.body + skip, first.end).find((x) => x.type === type);
    if (!box) throw new Error(`${first.type} sans ${type}`);
    return b.subarray(box.body, box.end);
  };
  switch (first.type) {
    case "hev1":
      entry.set([0x68, 0x76, 0x63, 0x31], 4);
      return { entry, type: "hvc1", codec: hevcCodecString(inner(78, "hvcC")) ?? "" };
    case "hvc1":
    // Dolby Vision : la même entrée HEVC, une boîte de plus. Relue seulement pour ses instants, l'en-tête reste celui du moteur.
    case "dvh1":
      return { entry, type: first.type, codec: hevcCodecString(inner(78, "hvcC")) ?? "" };
    case "avc1":
      return { entry, type: first.type, codec: avcCodecString(inner(78, "avcC")) ?? "" };
    case "mp4a":
      return { entry, type: first.type, codec: "mp4a.40.2" };
    case "ac-3":
    case "ec-3":
      return { entry, type: first.type, codec: first.type };
    case "fLaC":
      return { entry, type: first.type, codec: "flac" };
    default:
      throw new Error(`piste ${first.type} non prévue`);
  }
}

export function readInit(b: Uint8Array): { video: LaneInit | null; audio: LaneInit | null } {
  const moov = boxes(b, 0, b.length).find((x) => x.type === "moov");
  if (!moov) throw new Error("en-tête sans moov");
  const v = view(b);
  const lanes: { video: LaneInit | null; audio: LaneInit | null } = { video: null, audio: null };
  for (const trak of boxes(b, moov.body, moov.end).filter((x) => x.type === "trak")) {
    const tkhd = find(b, trak, "tkhd");
    const mdhd = find(b, trak, "mdia", "mdhd");
    const hdlr = find(b, trak, "mdia", "hdlr");
    if (!tkhd || !mdhd || !hdlr) continue;
    const handler = String.fromCharCode(...b.subarray(hdlr.body + 8, hdlr.body + 12));
    const kind = handler === "vide" ? "video" : handler === "soun" ? "audio" : null;
    if (!kind) continue;
    const { entry, codec } = sampleEntryOf(b, trak);
    const elst = find(b, trak, "edts", "elst");
    let mediaStart = 0;
    if (elst) {
      const wide = b[elst.body] === 1;
      const entries = v.getUint32(elst.body + 4);
      for (let i = 0, at = elst.body + 8; i < entries; i++, at += wide ? 20 : 12) {
        const media = wide ? Number(v.getBigInt64(at + 8)) : v.getInt32(at + 4);
        if (media >= 0) {
          mediaStart = media;
          break;
        }
      }
    }
    lanes[kind] = {
      kind,
      codec,
      mime: `${kind}/mp4; codecs="${codec}"`,
      mediaStart,
      info: {
        id: v.getUint32(tkhd.body + (b[tkhd.body] === 1 ? 20 : 12)),
        kind,
        timescale: v.getUint32(mdhd.body + (b[mdhd.body] === 1 ? 20 : 12)),
        sampleEntry: entry,
        width: v.getUint32(tkhd.end - 8) >>> 16,
        height: v.getUint32(tkhd.end - 4) >>> 16,
        language: "und",
      },
    };
  }
  return lanes;
}

export const laneInit = (lane: LaneInit, durationS: number): Uint8Array => initSegment(lane.info, durationS);

/** Les échantillons d'une piste dans un segment, dans l'ordre de décodage, sur l'horloge de la piste. */
export function readSamples(b: Uint8Array, lane: LaneInit): MuxSample[] {
  const v = view(b);
  const out: MuxSample[] = [];
  let at = 0;
  for (const moof of boxes(b, 0, b.length)) {
    const start = at;
    at = moof.end;
    if (moof.type !== "moof") continue;
    for (const traf of boxes(b, moof.body, moof.end).filter((x) => x.type === "traf")) {
      const inside = boxes(b, traf.body, traf.end);
      const tfhd = inside.find((x) => x.type === "tfhd")!;
      if (v.getUint32(tfhd.body + 4) !== lane.info.id) continue;
      const flags = v.getUint32(tfhd.body) & 0xffffff;
      let p = tfhd.body + 8;
      // Une adresse absolue désigne le fichier entier, que la page n'a pas : FFmpeg y écrit celle du moof.
      if (flags & 0x1) p += 8;
      if (flags & 0x2) p += 4;
      const duration = flags & 0x8 ? v.getUint32((p += 4) - 4) : 0;
      const size = flags & 0x10 ? v.getUint32((p += 4) - 4) : 0;
      const sampleFlags = flags & 0x20 ? v.getUint32(p) : 0;
      const tfdt = inside.find((x) => x.type === "tfdt")!;
      let decode = b[tfdt.body] === 1 ? Number(v.getBigInt64(tfdt.body + 4)) : v.getUint32(tfdt.body + 4);
      let data = start;
      for (const trun of inside.filter((x) => x.type === "trun")) {
        const tf = v.getUint32(trun.body) & 0xffffff;
        const signed = b[trun.body] === 1;
        const count = v.getUint32(trun.body + 4);
        let q = trun.body + 8;
        if (tf & 0x1) data = start + v.getInt32((q += 4) - 4);
        const firstFlags = tf & 0x4 ? v.getUint32((q += 4) - 4) : null;
        for (let i = 0; i < count; i++) {
          const d = tf & 0x100 ? v.getUint32((q += 4) - 4) : duration;
          const s = tf & 0x200 ? v.getUint32((q += 4) - 4) : size;
          const own = tf & 0x400 ? v.getUint32((q += 4) - 4) : i === 0 && firstFlags !== null ? firstFlags : sampleFlags;
          const offset = tf & 0x800 ? (signed ? v.getInt32((q += 4) - 4) : v.getUint32((q += 4) - 4)) : 0;
          if (data + s > b.length) throw new Error("morceau coupé");
          out.push({ data: b.subarray(data, data + s), decodeTime: decode, duration: d, compositionOffset: offset, isKeyframe: (own & 0x10000) === 0 });
          decode += d;
          data += s;
        }
      }
    }
  }
  return out;
}

/**
 * Une piste d'un segment, réécrite seule, `shiftS` secondes plus tard. `null` : pas d'échantillon.
 * `from` : ce qui se montre avant est laissé de côté — pour le son seulement, dont chaque trame se décode seule.
 */
export function laneChunk(b: Uint8Array, lane: LaneInit, sequence: number, shiftS = 0, from = -Infinity): LaneChunk | null {
  const scale = lane.info.timescale;
  const shift = Math.round(shiftS * scale) - lane.mediaStart;
  let samples = readSamples(b, lane).map((s) => ({ ...s, decodeTime: s.decodeTime + shift }));
  // Rien avant zéro : l'amorce d'un encodeur AAC au tout début du film, que `tfdt` ne sait pas écrire.
  if (lane.kind === "audio") samples = samples.filter((s) => s.decodeTime >= 0 && s.decodeTime / scale >= from);
  if (samples.length === 0) return null;
  const early = Math.min(...samples.map((s) => s.decodeTime));
  // Une image se décode avant de se montrer : au tout début, son décodage peut tomber avant zéro. L'instant montré ne bouge pas.
  if (early < 0) samples = samples.map((s) => ({ ...s, decodeTime: s.decodeTime - early, compositionOffset: s.compositionOffset + early }));
  const shown = samples.map((s) => s.decodeTime + s.compositionOffset);
  const start = Math.min(...shown);
  return {
    bytes: mediaSegment(lane.info, sequence, samples),
    start: start / scale,
    end: Math.max(...shown.map((t, i) => t + samples[i].duration)) / scale,
    frames: samples.length,
    startsOnKey: samples[0].isKeyframe,
    leading: shown.filter((t) => t < shown[0]).length,
  };
}

export interface PlaylistSegment {
  index: number;
  url: string;
  /** D'après les `#EXTINF` cumulés : à une fraction de seconde près, l'instant exact se lit dans le segment. */
  at: number;
  duration: number;
}

/** La liste d'une variante : l'en-tête et tous ses segments. */
export function readPlaylist(text: string, base: string): { init: string; segments: PlaylistSegment[] } {
  const init = /#EXT-X-MAP:URI="([^"]+)"/.exec(text)?.[1];
  if (!init) throw new Error("liste sans en-tête fMP4");
  const segments: PlaylistSegment[] = [];
  let at = 0;
  let duration: number | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXTINF:")) duration = Number.parseFloat(line.slice(8));
    else if (line && !line.startsWith("#") && duration !== null) {
      segments.push({ index: segments.length, url: new URL(line, base).href, at, duration });
      at += duration;
      duration = null;
    }
  }
  return { init: new URL(init, base).href, segments };
}

export function segmentIndexAt(segments: readonly PlaylistSegment[], seconds: number): number {
  const i = segments.findIndex((s) => seconds < s.at + s.duration);
  return i < 0 ? segments.length - 1 : i;
}

/** L'adresse de la première variante d'une liste maître ; `null` si la liste est déjà celle d'une variante. */
export function firstVariantUrl(master: string, base: string): string | null {
  const lines = master.split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith("#EXT-X-STREAM-INF"));
  const url = i < 0 ? undefined : lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#"));
  return url ? new URL(url.trim(), base).href : null;
}

/**
 * Étire la première image d'un morceau vers l'arrière, jusqu'à `from` : elle se montre plus tôt et dure d'autant plus.
 * Poser un morceau sur la fin d'un autre retire de celui-ci, avec chaque image recouverte, celles qui en dépendent
 * (norme MSE) : une à trois images d'*avant* le raccord peuvent partir, et un trou y arrêterait la lecture. L'image du
 * raccord, tenue un instant, le ferme ; rien d'autre ne bouge.
 */
export function stretchFirst(samples: MuxSample[], ticks: number): MuxSample[] {
  if (ticks <= 0 || samples.length === 0) return samples;
  const [first, ...rest] = samples;
  return [{ ...first, decodeTime: first.decodeTime - ticks, duration: first.duration + ticks }, ...rest];
}
