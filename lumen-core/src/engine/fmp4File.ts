import type { ByteSource } from "./byteSource";
import type { CuePoint, MatroskaFile, MatroskaTrack, MediaSample } from "./matroska";
import type { MediaSampleReader } from "./mediaFile";
import { Mp4Refusal, Mp4SampleReader, timedText } from "./mp4Demux";
import { MAX_SAMPLE_BYTES, oversizedMp4SampleMessage } from "./sampleBounds";
import { body, boxes, damaged, Fields, FragmentMetadata, FragmentWindows, type FragmentBox } from "./fmp4Boxes";
import { randomAccessIndex, segmentIndex, type FragmentIndex, type FragmentPoint } from "./fmp4Index";
import { trace } from "./trace";

/**
 * Un fragment de dix secondes de TrueHD fait 12 000 échantillons, et le PCM en compte un par trame : 480 000. Un `trun`
 * sans champ par échantillon ne prouve pas son nombre, d'où la borne ; ceux du PCM sont réunis (`PCM_PIECE_S`).
 */
const MAX_SAMPLES_PER_MOOF = 1_000_000;
/** Et ce qui en reste en mémoire, une fois le PCM réuni. */
const MAX_KEPT_PER_MOOF = 100_000;
/** Une trame PCM par échantillon ferait 48 000 lectures par seconde : réunies par dixième, comme `pcmChunkTable`. */
const PCM_PIECE_S = 0.1;
/** Quand une piste reste introuvable, jusqu'où la chercher avant de rendre ce qu'on a. */
const LOOKAHEAD = 4;
const SCAN_AT_OPEN = 4;
/** Depuis le dernier point d'accès : un fragment par piste suffit, et il peut y avoir beaucoup de pistes. */
const SCAN_AT_END = 16;
const TOP_LEVEL_GAP = 64;
/** Ce qu'on peut trouver là où un index envoie. Autre chose : l'index parle d'un autre fichier. */
const FRAGMENT_START = new Set(["moof", "styp", "sidx", "ssix", "emsg", "prft", "free", "skip", "uuid"]);
/** D'un point d'index sans image clé, combien de fragments remonter pour en trouver une. */
const BACK_TO_KEY = 64;
/** Écart toléré entre l'instant d'un point d'index et l'image qu'on y trouve. */
const INDEX_TOLERANCE_US = 1_000_000;

interface TrackClock {
  track: MatroskaTrack;
  timescale: number;
  shiftTicks: number;
  /** Fin des échantillons décrits par le `moov`, en tics : zéro quand il n'en décrit pas. */
  prefixEnd: number;
  pcmFrameBytes?: number;
}

interface FragmentDescription {
  tracks: TrackClock[];
  firstMoof: number;
  sidx: number[];
  mvex?: Uint8Array;
  movieTimescale: number;
}

interface Defaults {
  entry: number;
  duration: number;
  size: number;
  flags: number;
}

interface Track extends TrackClock {
  defaults: Defaults;
}

/** Une piste dont on ne lit rien, mais dont les fragments déplacent ceux qui les suivent. */
function unread(number: number): Track {
  const track: MatroskaTrack = {
    number, type: "other", codecId: "D_MP4/?", codecPrivate: null, language: null, name: null,
    isDefault: false, isForced: false, isHearingImpaired: false, isEnabled: true, defaultDurationNs: null,
  };
  return { track, timescale: 1, shiftTicks: 0, prefixEnd: 0, defaults: { entry: 1, duration: 0, size: 0, flags: 0 } };
}

interface Sample {
  track: Track;
  offset: number;
  size: number;
  dts: number;
  pts: number;
  duration: number;
  key: boolean;
}

interface Fragment {
  samples: Sample[];
  cursor: number;
  /** Les pistes image et son qu'il porte. */
  av: Set<number>;
}

function clock(track: TrackClock, ticks: number): number {
  const us = Math.round((ticks - track.shiftTicks) * 1e6 / track.timescale);
  if (!Number.isSafeInteger(us)) damaged("horloge de piste hors précision");
  return us;
}

function getTracks(description: FragmentDescription): { tracks: Map<number, Track>; durationUs: number | null } {
  const empty = { entry: 1, duration: 0, size: 0, flags: 0 };
  const tracks = new Map<number, Track>();
  for (const track of description.tracks) {
    if (!track.track.number || tracks.has(track.track.number)) damaged("identifiant de piste invalide");
    tracks.set(track.track.number, { ...track, defaults: empty });
  }
  let durationUs: number | null = null;
  const extensions = description.mvex;
  if (!extensions) return { tracks, durationUs };
  for (const box of boxes(extensions)) {
    if (box.type !== "trex" && box.type !== "mehd") continue;
    const fields = new Fields(body(extensions, box));
    const { version } = fields.full();
    if (box.type === "trex") {
      if (version !== 0) damaged("version trex inconnue");
      const id = fields.u32();
      const track = tracks.get(id) ?? unread(id);
      const defaults = { entry: fields.u32(), duration: fields.u32(), size: fields.u32(), flags: fields.u32() };
      track.defaults = defaults;
      tracks.set(id, track);
    } else {
      if (version > 1) damaged("version mehd inconnue");
      // UINT_MAX est aussi employé pour une durée inconnue.
      const hi = fields.u32();
      const ticks = version === 1 ? hi * 2 ** 32 + fields.u32() : hi;
      if (Number.isSafeInteger(ticks) && ticks > 0 && ticks !== 0xffffffff) {
        durationUs = Math.round(ticks * 1e6 / description.movieTimescale);
        if (!Number.isSafeInteger(durationUs)) damaged("durée mehd hors précision");
      }
    }
  }
  return { tracks, durationUs };
}

/** Les groupes RAP/sync décrivent un point d'accès quand il n'est pas marqué dans les flags.
 * Un groupe roll/prol indique du préroulage, et ne suffit pas à rendre une image autonome.
 */
function accessGroups(bytes: Uint8Array, children: FragmentBox[], count: number): Uint8Array | null {
  let access: Uint8Array | null = null;
  const descriptions = new Map<string, number>();
  for (const box of children) {
    if (box.type !== "sgpd") continue;
    const fields = new Fields(body(bytes, box));
    const { version } = fields.full();
    const type = fields.tag();
    if ((type !== "rap " && type !== "sync") || version > 2) continue;
    const length = version >= 1 ? fields.u32() : 1;
    if (version === 2) fields.skip(4);
    const entries = fields.u32();
    if (entries > MAX_SAMPLES_PER_MOOF) damaged("table sgpd démesurée");
    for (let i = 0; i < entries; i++) {
      const size = length || fields.u32();
      if (!size) damaged("description sgpd vide");
      fields.skip(size);
    }
    descriptions.set(type, entries);
  }
  for (const box of children) {
    if (box.type !== "sbgp") continue;
    const fields = new Fields(body(bytes, box));
    const { version } = fields.full();
    const type = fields.tag();
    const entries = descriptions.get(type);
    if (!entries || version > 1) continue;
    if (version === 1) fields.skip(4);
    const runs = fields.u32();
    if (runs > MAX_SAMPLES_PER_MOOF || runs * 8 > fields.left) damaged("table sbgp démesurée ou incomplète");
    let at = 0;
    for (let i = 0; i < runs; i++) {
      const end = at + fields.u32();
      const index = fields.u32() - 0x10000;
      if (end > count) damaged("groupe sbgp au-delà des échantillons");
      if (index > 0 && index <= entries) {
        access ??= new Uint8Array(count);
        access.fill(1, at, end);
      }
      at = end;
    }
  }
  return access;
}

function parseFragment(
  bytes: Uint8Array, moof: FragmentBox, tracks: Map<number, Track>, times: Map<number, number>,
  size: number, allowUnknownTime = false
): { samples: Sample[]; clocked: boolean } {
  const samples: Sample[] = [];
  /** Chaque piste lue dit son instant : on peut repartir d'ici sans avoir lu ce qui précède. */
  let clocked = true;
  let previousEnd = moof.start;
  let total = 0;
  let trafCount = 0;
  for (const box of boxes(bytes)) {
    if (box.type !== "traf") continue;
    if (++trafCount > 128) damaged("plus de 128 traf dans un moof");
    const traf = body(bytes, box);
    const children = boxes(traf);
    const find = (type: string) => children.find((child) => child.type === type);
    const tfhd = find("tfhd");
    if (!tfhd) damaged("traf sans tfhd");

    const fields = new Fields(body(traf, tfhd));
    const { version, flags } = fields.full();
    if (version !== 0) damaged("version tfhd inconnue");
    const id = fields.u32();
    // Une piste que la description ne sait pas nommer (code temporel sans entrée) n'empêche pas de lire les autres.
    const track = tracks.get(id) ?? unread(id);
    const base = flags & 1 ? fields.u64() : flags & 0x020000 ? moof.start : previousEnd;
    const entry = flags & 2 ? fields.u32() : track.defaults.entry;
    const defaultDuration = flags & 8 ? fields.u32() : track.defaults.duration;
    const defaultSize = flags & 16 ? fields.u32() : track.defaults.size;
    const defaultFlags = flags & 32 ? fields.u32() : track.defaults.flags;
    const readable = track.track.type !== "other";
    if (readable && entry > 1) {
      throw new Mp4Refusal("MP4 fragmenté : changement de description d'échantillon.", "container-unsupported");
    }

    const tfdt = find("tfdt");
    let ticks = times.get(id);
    if (tfdt) {
      const time = new Fields(body(traf, tfdt));
      const { version } = time.full();
      if (version > 1) damaged("version tfdt inconnue");
      ticks = version === 1 ? time.u64() : time.u32();
    }

    const runs = children.filter((child) => child.type === "trun").map((run) => {
      const fields = new Fields(body(traf, run));
      const { version, flags } = fields.full();
      if (version > 1) damaged("version trun inconnue");
      const count = fields.u32();
      total += count;
      if (total > MAX_SAMPLES_PER_MOOF) damaged(`plus de ${MAX_SAMPLES_PER_MOOF} échantillons dans un moof`);
      return { fields, version, flags, count };
    });
    const count = runs.reduce((n, run) => n + run.count, 0);
    if ((flags & 0x010000) && count) damaged("traf vide contenant des échantillons");
    if (ticks === undefined && readable && count && !allowUnknownTime) {
      throw new Mp4Refusal("MP4 fragmenté : instant de décodage absent au point de reprise (tfdt).", "container-unsupported");
    }
    if (readable && count && !tfdt) clocked = false;
    const access = track.track.type === "video" ? accessGroups(traf, children, count) : null;

    let index = 0;
    let offset = base;
    let endOfData = base;
    for (const run of runs) {
      const { fields, flags, count } = run;
      if (flags & 1) offset = base + fields.i32();
      const firstFlags = flags & 4 ? fields.u32() : defaultFlags;
      if ((flags & 4) && (flags & 0x400)) damaged("deux jeux de drapeaux pour le premier échantillon");
      const frame = track.pcmFrameBytes;
      const piece = track.timescale * PCM_PIECE_S;
      let block: Sample | null = null;
      let blockStart = 0;
      const stride = 4 * [0x100, 0x200, 0x400, 0x800].filter((flag) => flags & flag).length;
      if (count * stride > fields.left) damaged("table trun incomplète");
      for (let i = 0; i < count; i++, index++) {
        const duration = flags & 0x100 ? fields.u32() : defaultDuration;
        const length = flags & 0x200 ? fields.u32() : defaultSize;
        const sampleFlags = flags & 0x400 ? fields.u32() : i === 0 ? firstFlags : defaultFlags;
        // Signé dans les deux versions, comme `ctts` (mp4Demux.ts) : des multiplexeurs l'écrivent ainsi en version 0.
        const composition = flags & 0x800 ? fields.i32() : 0;
        const end = offset + length;
        if (offset < 0 || !Number.isSafeInteger(end)) damaged("adresse d'échantillon invalide");
        if (readable && length > MAX_SAMPLE_BYTES) throw new Mp4Refusal(oversizedMp4SampleMessage(length));
        if (readable && ticks !== undefined && end <= size) {
          if (frame && length % frame) damaged("échantillon PCM qui n'est pas un nombre entier de trames");
          if (frame && block && ticks + duration - blockStart <= piece) {
            block.size += length;
            block.duration = clock(track, ticks + duration) - block.dts;
          } else {
            const dts = clock(track, ticks);
            block = {
              track, offset, size: length, dts,
              pts: clock(track, ticks + composition),
              duration: clock(track, ticks + duration) - dts,
              key: (sampleFlags & 0x1010000) === 0 || access?.[index] === 1,
            };
            blockStart = ticks;
            if (samples.push(block) > MAX_KEPT_PER_MOOF) damaged(`plus de ${MAX_KEPT_PER_MOOF} échantillons à garder dans un moof`);
          }
        }
        if (ticks !== undefined) {
          ticks += duration;
          if (!Number.isSafeInteger(ticks)) damaged("horloge trun hors précision");
        }
        offset = end;
        if (index === 0) endOfData = end;
        else endOfData = Math.max(endOfData, end);
      }
    }
    previousEnd = endOfData;
    if (ticks !== undefined) times.set(id, ticks);
  }
  return { samples: samples.sort((a, b) => a.dts - b.dts || a.offset - b.offset), clocked };
}

class FragmentScan {
  private at: number;
  private readonly meta: FragmentMetadata;
  private readonly times: Map<number, number>;

  constructor(
    source: ByteSource, size: number, windows: FragmentWindows, private readonly tracks: Map<number, Track>,
    offset: number, fromStart: boolean, previous?: ReadonlyMap<number, number>
  ) {
    this.at = offset;
    this.meta = new FragmentMetadata(source, size, windows);
    this.times = fromStart ? new Map([...tracks].map(([id, track]) => [id, track.prefixEnd])) : new Map(previous);
    this.first = !fromStart;
  }
  /** La première boîte d'une reprise : c'est l'index qui la désigne, elle doit en avoir la forme. */
  private first: boolean;

  async next(allowUnknownTime = false, rememberClock = false): Promise<{
    offset: number;
    samples: Sample[];
    clocked: boolean;
    previous?: ReadonlyMap<number, number>;
  } | null> {
    for (let i = 0; i < TOP_LEVEL_GAP; i++) {
      const box = await this.meta.box(this.at);
      // Pris pour la fin du fichier, un index faux arrêterait le film à cet endroit sans un mot.
      if (this.first && box && !FRAGMENT_START.has(box.type)) damaged("l'index désigne autre chose qu'un fragment");
      this.first = false;
      if (!box || box.end > this.meta.size) return null;
      if (box.type === "moof") {
        const bytes = await this.meta.payload(box);
        const previous = rememberClock ? new Map(this.times) : undefined;
        const { samples, clocked } = parseFragment(bytes, box, this.tracks, this.times, this.meta.size, allowUnknownTime);
        this.at = box.end;
        return { offset: box.start, samples, clocked, previous };
      }
      // mdat, styp, emsg et autres boîtes de premier niveau : seul leur en-tête est utile.
      this.at = box.end;
    }
    return damaged(`plus de ${TOP_LEVEL_GAP} boîtes consécutives sans fragment`);
  }
}

function earlier(a: Sample, b: Sample): boolean {
  return a.dts < b.dts || (a.dts === b.dts && a.offset < b.offset);
}

class FragmentReader implements MediaSampleReader {
  private readonly avTracks: number[];
  private state!: {
    prefix: Mp4SampleReader | null;
    scan: FragmentScan;
    /** Le point d'index demandé, tant qu'on n'a pas vérifié qu'une image clé s'y trouve. */
    asked: number | null;
    pending: Fragment[];
    eof: boolean;
    finished: boolean;
  };

  constructor(
    private readonly source: ByteSource, private readonly file: MatroskaFile,
    private readonly tracks: Map<number, Track>, private readonly firstMoof: number,
    /** Les points d'accès vidéo, par adresse croissante. */
    private readonly points: FragmentPoint[], private readonly seekStarts: Map<number, number>, private readonly seekClocks: Map<number, ReadonlyMap<number, number>>,
    private readonly windows: FragmentWindows, offset: number
  ) {
    this.avTracks = [...tracks.values()].filter(({ track }) => track.type === "video" || track.type === "audio")
      .map(({ track }) => track.number);
    this.seekTo(offset);
  }

  seekTo(offset: number): void {
    const prefix = this.file.mp4!.starts.has(offset) && this.file.mp4!.tracks.length > 0;
    this.state = {
      prefix: prefix ? new Mp4SampleReader(this.source, this.file, offset) : null,
      scan: this.scanFrom(prefix ? this.firstMoof : this.seekStarts.get(offset) ?? offset),
      asked: prefix || offset === this.firstMoof ? null : offset,
      pending: [],
      eof: false,
      finished: false,
    };
  }

  get exhausted(): boolean { return this.state.finished; }

  private scanFrom(offset: number): FragmentScan {
    return new FragmentScan(
      this.source, this.file.segmentEnd, this.windows, this.tracks, offset, offset === this.firstMoof, this.seekClocks.get(offset)
    );
  }

  /**
   * FFmpeg écrit dans `mfra` chaque fragment, qu'il commence ou non sur une image clé (`-frag_duration`, 30/12/2026).
   * Le remultiplexeur s'en remet, mais en relisant douze secondes de film : remonter ici de `moof` en `moof`
   * ne lit que des en-têtes.
   */
  private async backToKey(asked: number): Promise<FragmentScan | null> {
    let i = this.points.findIndex((point) => point.offset === asked);
    // Toute image clé jusqu'à l'instant demandé convient ; celle d'un fragment antérieur peut être en son milieu.
    const latest = (this.points[i]?.timeUs ?? 0) + 100_000;
    for (let step = 0; i > 0 && step < BACK_TO_KEY; step++, i--) {
      const pictures = (await this.scanFrom(this.points[i].offset).next(true))?.samples.filter((sample) => sample.track.track.type === "video");
      if (!pictures?.length || pictures.some((sample) => sample.key && sample.pts <= latest)) break;
    }
    const found = this.points[i]?.offset;
    return found === undefined || found === asked ? null : this.scanFrom(this.seekStarts.get(found) ?? found);
  }

  private needsMore(pending: Fragment[]): boolean {
    if (pending.length === 0) return true;
    const seen = new Set<number>();
    let again = false;
    for (const { av } of pending) {
      for (const track of av) {
        again ||= seen.has(track);
        seen.add(track);
      }
    }
    return seen.size < this.avTracks.length && pending.length < (again ? LOOKAHEAD : this.avTracks.length + LOOKAHEAD);
  }

  async next(): Promise<MediaSample | null> {
    const state = this.state;
    if (state.prefix) {
      const prefix = await state.prefix.next();
      if (state !== this.state) return null;
      if (prefix) return prefix;
      state.prefix = null;
    }

    if (state.asked !== null) {
      const scan = await this.backToKey(state.asked);
      if (state !== this.state) return null;
      if (scan) state.scan = scan;
      state.asked = null;
    }

    // Un moof peut ne porter qu'une piste. Lire jusqu'à les avoir toutes, et rendre par DTS, évite de
    // livrer tout un groupe d'images avant son son. Une piste revenue avant que les autres paraissent
    // dit qu'il en manque une pour de bon : quelques fragments d'avance suffisent alors.
    let skipped = 0;
    while (!state.eof && this.needsMore(state.pending)) {
      const fragment = await state.scan.next();
      if (state !== this.state) return null;
      if (!fragment) state.eof = true;
      else if (fragment.samples.length) {
        const present = new Set(fragment.samples.map((sample) => sample.track.track.number));
        state.pending.push({ samples: fragment.samples, cursor: 0, av: new Set(this.avTracks.filter((track) => present.has(track))) });
      } else if (++skipped === TOP_LEVEL_GAP) damaged("trop de fragments sans échantillons lisibles");
    }

    let pick: Fragment | undefined;
    for (const fragment of state.pending) {
      if (!pick || earlier(fragment.samples[fragment.cursor], pick.samples[pick.cursor])) pick = fragment;
    }
    if (!pick) {
      state.finished = true;
      return null;
    }
    const sample = pick.samples[pick.cursor];
    let data = await this.source.read(sample.offset, sample.size);
    if (state !== this.state) return null;
    if (data.length !== sample.size) damaged("source modifiée pendant la lecture");
    pick.cursor++;
    if (pick.cursor === pick.samples.length) state.pending.splice(state.pending.indexOf(pick), 1);
    if (sample.track.track.codecId === "S_TEXT/UTF8") data = timedText(data);
    return {
      trackNumber: sample.track.track.number, timestampUs: sample.pts, durationUs: sample.duration,
      isKey: sample.key, data,
    };
  }
}

function collect(
  samples: Sample[], offset: number, video: number, points?: FragmentPoint[]
): number {
  let end = 0;
  for (const sample of samples) {
    if (sample.key && sample.track.track.number === video) points?.push({ track: video, timeUs: sample.pts, offset });
    end = Math.max(end, sample.pts + sample.duration);
  }
  return end;
}

/**
 * Un index est une aide, pas le fichier : abîmé, il est laissé, et la lecture part du début. Seul un refus du
 * contenu est avalé ; une panne du réseau remonte, elle ne dit rien de l'index.
 */
async function orElse<T>(what: string, read: () => Promise<T>, without: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Mp4Refusal)) throw error;
    trace(`MP4 fragmenté : ${what} laissé de côté (${error.message})`);
    return without;
  }
}

const NO_INDEX: FragmentIndex = { points: [], endUs: null, complete: false };

export async function attachFragmentedMp4(
  source: ByteSource, file: MatroskaFile, description: FragmentDescription
): Promise<void> {
  const { firstMoof } = description;
  const mp4 = file.mp4!;
  const video = file.tracks.find((track) => track.type === "video")?.number ?? 0;
  const { tracks, durationUs } = getTracks(description);
  const windows = new FragmentWindows();
  const meta = new FragmentMetadata(source, file.segmentEnd, windows);

  const start = new FragmentScan(source, file.segmentEnd, windows, tracks, firstMoof, true);
  const local: FragmentPoint[] = [];
  const seekClocks = new Map<number, ReadonlyMap<number, number>>();
  let headEnd = 0;
  let scannedAll = false;
  let clocked = true;
  let firstSamples: Sample[] | undefined;
  const scan = async (count: number) => {
    for (let i = 0; i < count && !scannedAll; i++) {
      const fragment = await start.next(false, true);
      if (!fragment) {
        scannedAll = true;
        break;
      }
      clocked &&= fragment.clocked;
      firstSamples ??= fragment.samples;
      if (fragment.previous) seekClocks.set(fragment.offset, fragment.previous);
      headEnd = Math.max(headEnd, collect(fragment.samples, fragment.offset, video, local));
    }
  };
  await scan(1);
  /** L'instant du premier point d'accès de chaque piste, lu dans les fragments eux-mêmes. */
  const origins = new Map<number, number>();
  for (const { track, pts } of firstSamples ?? []) {
    if (track.track.number !== video) origins.set(track.track.number, Math.min(origins.get(track.track.number) ?? Infinity, pts));
  }
  if (local[0]) origins.set(video, local[0].timeUs);

  // Sans `tfdt`, un fragment ne dit pas quand il se joue : un index y enverrait des sauts qui ne sauraient pas où ils sont.
  let sidx = NO_INDEX;
  let tfra: FragmentPoint[] = [];
  let tailEnd: number | null = null;
  if (clocked && !scannedAll) {
    sidx = await orElse("sidx", () => segmentIndex(meta, description.sidx, video), NO_INDEX);
    if (!sidx.complete) sidx = NO_INDEX;
    tfra = await orElse("mfra", () => randomAccessIndex(meta, (id, ticks) => {
      const track = tracks.get(id);
      return track && track.track.type !== "other" ? clock(track, ticks) : undefined;
    }), []);
    // Un index dit ses instants tantôt avec la liste de montage, tantôt sans : FFmpeg écrit zéro dans un `sidx` dont
    // l'image commence à cent secondes. Son premier point est le premier fragment, dont on vient de lire le vrai instant.
    const aligned = (points: FragmentPoint[]) => {
      const shifts = new Map<number, number>();
      for (const point of points) {
        const real = origins.get(point.track);
        if (!shifts.has(point.track) && point.offset <= firstMoof && real !== undefined) shifts.set(point.track, real - point.timeUs);
      }
      return points.map((point) => ({ ...point, timeUs: point.timeUs + (shifts.get(point.track) ?? 0) }));
    };
    tfra = aligned(tfra);
    const end = sidx.endUs;
    const [before] = sidx.points;
    sidx.points = aligned(sidx.points);
    if (end !== null && before) sidx.endUs = end + sidx.points[0].timeUs - before.timeUs;
    // tfra n'indique que l'instant du point d'accès, pas sa durée. Lire les derniers moof, sans les
    // paquets, donne la fin effective même quand mvhd et mehd sont vides — et dit si l'index est bien
    // celui de ce fichier : la dernière image clé doit être là où il la place, à l'instant qu'il dit.
    const last = tfra.reduce<FragmentPoint | null>((best, p) => p.track === video && (!best || p.offset > best.offset) ? p : best, null);
    if (last && last.offset !== firstMoof) {
      const end = await orElse("mfra", () => tail(last), null);
      if (end === null) tfra = [];
      else tailEnd = end.reached ? end.us : null;
    }
  }
  async function tail(last: FragmentPoint): Promise<{ us: number; reached: boolean }> {
    if (last.offset < firstMoof) damaged("point avant le premier fragment");
    const scan = new FragmentScan(source, file.segmentEnd, windows, tracks, last.offset, false);
    const keys: FragmentPoint[] = [];
    let us = 0;
    for (let i = 0; i < SCAN_AT_END; i++) {
      const fragment = await scan.next(true);
      if (i === 0 && fragment?.offset !== last.offset) damaged("aucun fragment au dernier point");
      if (!fragment) return { us, reached: us > 0 };
      us = Math.max(us, collect(fragment.samples, fragment.offset, video, i === 0 ? keys : undefined));
      if (i === 0 && keys.length && !keys.some((key) => Math.abs(key.timeUs - last.timeUs) <= INDEX_TOLERANCE_US)) {
        damaged("l'image du dernier point n'est pas à l'instant dit");
      }
    }
    return { us, reached: false };
  }

  const firstKey = local[0];
  if (firstKey && firstKey.timeUs < -100_000) {
    throw new Mp4Refusal("MP4 fragmenté : plus de 100 ms d’images avant le début (liste de montage).", "container-unsupported");
  }
  const indexed = [...tfra, ...sidx.points].filter((point) => point.offset < file.segmentEnd);
  const videoPoints = indexed.filter((point) => point.track === video);
  // Pas d'index : un film de quelques fragments se parcourt en entier, et ses images clés en tiennent lieu.
  if (videoPoints.length === 0) await scan(SCAN_AT_OPEN - 1);
  if (headEnd === 0 && !mp4.tracks.length && scannedAll) {
    throw new Mp4Refusal("MP4 fragmenté : aucun échantillon complet.");
  }
  const seekable = scannedAll || videoPoints.length > 0;
  const cues: CuePoint[] = seekable ? file.cues.slice() : [];
  const seen = new Set<string>();
  const seekStarts = new Map<number, number>();

  // Un index vidéo peut désigner un moof distinct de celui du son. Si l'index audio place le
  // paquet voisin devant, reprendre à son adresse tout en gardant l'instant de l'image clé.
  const sound = new Map<number, FragmentPoint[]>();
  for (const point of indexed) {
    if (tracks.get(point.track)?.track.type !== "audio") continue;
    const lane = sound.get(point.track);
    if (lane) lane.push(point);
    else sound.set(point.track, [point]);
  }
  for (const lane of sound.values()) lane.sort((a, b) => a.timeUs - b.timeUs);
  for (const point of seekable ? [...local, ...videoPoints] : []) {
    const key = `${point.offset}/${point.timeUs}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let from = point.offset;
    for (const lane of sound.values()) {
      // Un paquet audio décodé avant la clé peut la recouvrir. Ne remonter que d'un point,
      // pour que des milliers d'entrées de même date ne multiplient pas le travail de l'ouverture.
      let lo = 0;
      let hi = lane.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (lane[mid].timeUs <= point.timeUs + 100_000) lo = mid + 1;
        else hi = mid;
      }
      const before = lane[lo - 1];
      if (before && before.timeUs >= point.timeUs - 1_000_000) from = Math.min(from, before.offset);
    }
    if (from !== point.offset) seekStarts.set(point.offset, Math.min(seekStarts.get(point.offset) ?? from, from));
    cues.push({ track: video, timeUs: point.timeUs, clusterOffset: point.offset });
  }
  file.cues = cues.sort((a, b) => a.timeUs - b.timeUs);
  file.firstClusterOffset = Math.min(file.firstClusterOffset ?? Infinity, firstMoof);

  const indexedEnd = tailEnd ?? sidx.endUs;
  const said = Math.max((file.durationSeconds ?? 0) * 1e6, durationUs ?? 0, indexedEnd ?? 0);
  // Écrit au premier fragment, `mvhd` ne compte que ce que le `moov` décrit : une seconde pour tout un film. Une durée
  // que le début du fichier dépasse déjà n'en est pas une.
  const prefixEnd = Math.max(0, ...[...tracks.values()].map((track) => (track.prefixEnd > 0 ? clock(track, track.prefixEnd) : 0)));
  file.durationSeconds = (scannedAll ? Math.max(headEnd, prefixEnd) : said + INDEX_TOLERANCE_US / 10 < headEnd ? 0 : said) / 1e6 || null;
  const points = new Map<number, FragmentPoint>();
  for (const cue of file.cues) {
    // Triés par instant : le premier vu à une adresse est le plus tôt.
    if (!points.has(cue.clusterOffset)) points.set(cue.clusterOffset, { track: video, timeUs: cue.timeUs, offset: cue.clusterOffset });
  }
  const byOffset = [...points.values()].sort((a, b) => a.offset - b.offset);
  mp4.fragments = (input, offset) => new FragmentReader(input, file, tracks, firstMoof, byOffset, seekStarts, seekClocks, windows, offset);
  trace(`MP4 fragmenté : ${file.cues.length} points d'accès, durée ${file.durationSeconds ?? "inconnue"}`);
}
