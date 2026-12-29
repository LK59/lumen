// Le son décodé, lu par NOTRE lecteur de conteneur — essai du 19/11/2026 (branche essai/demux-son).
//
// Jusqu'ici, une piste son que le navigateur ne décode pas (AC-3, E-AC3, DTS, FLAC, l'Opus et l'AAC
// qu'il refuse) passait par mediabunny de bout en bout : son propre lecteur Matroska/MP4 relisait
// l'en-tête et l'index que le nôtre venait de lire pour l'image, décidait seul où commencer après un
// saut, et enchaînait les paquets jusqu'au décodeur (`AudioSampleSink.samples`). Deux lecteurs du
// même fichier, deux idées de « l'instant 1 234 s » — et un comportement au saut qu'on ne voyait que
// de l'extérieur : en 1.62.0, un saut au-delà de la dernière trame d'une piste plus courte que le
// film relisait le fichier entier (18,9 Go pour un film, `mediabunny-tail-scan.test.ts`).
//
// Ici, les paquets viennent du lecteur qui sert déjà l'image (`createSampleReader`, Matroska ou MP4)
// et de son index ; on ne garde de mediabunny que ses **décodeurs** (AC-3/E-AC3, DTS) — et pour le
// FLAC le nôtre, pour l'Opus et l'AAC celui du navigateur. Le TrueHD fait déjà ainsi depuis le
// 21/09/2026 (truehd/truehdAudio.ts) : c'est le même modèle, étendu.
//
// Ce que ce module reproduit de mediabunny, exprès, pour que le son livré soit identique :
// - le point de départ : le dernier paquet dont l'instant est ≤ à celui demandé (le premier de la
//   piste si on demande avant lui), comme `getKeyPacket(t) ?? getFirstKeyPacket()` — tout paquet
//   audio de ces codecs est un point d'entrée ;
// - l'étalement des trames d'un bloc « laçé » sur la durée du bloc (`expandLacedBlocks`) ;
// - l'horloge du décodé : cumulée sur les durées rendues, recalée seulement quand l'écart avec
//   l'instant du décodeur atteint une trame, arrondie à l'échantillon (`AudioDecoderWrapper`) ;
// - le tri des trames : la dernière qui commence avant l'instant demandé, puis toutes les
//   suivantes (`mediaSamplesInRange`).
//
// Ce qu'il fait autrement, exprès : **il dit le silence d'une piste au lieu de le traverser sans un
// mot** (24/12/2026). Une piste plus courte que le film, un trou de montage : chercher le paquet
// suivant lisait le fichier jusqu'à sa fin, et le segment vidéo attendait derrière. `SilenceWatch`
// voit l'image avancer sans un paquet de la piste, et le lecteur rend alors un paquet muet
// (`silent`) : « rien jusqu'à cet instant ». La recherche continue ensuite, au rythme de la demande —
// un trou n'abandonne jamais la piste (relecture du 19/11/2026).
import type { ByteSource } from "./byteSource";
import { clusterOffsetForTime, type MatroskaFile, type MatroskaTrack } from "./matroska";
import { createSampleReader } from "./mediaFile";
import { noteLumenDecoderClosed, noteLumenDecoderOpened } from "./lumenFacts";

/** Un paquet audio de la piste, aux instants que mediabunny lui donnerait (en secondes). */
export interface DemuxedAudioPacket {
  data: Uint8Array;
  timestamp: number;
  duration: number;
  /** Pas un paquet : la piste n'a rien jusqu'à `timestamp` — voir `SilenceWatch`. `data` est vide. */
  silent?: true;
}

/**
 * Combien remonter avant l'instant voulu pour être sûr d'avoir le paquet qui le contient. L'index
 * (Cues) pointe sur les images clés de la vidéo, avant l'instant ; une seconde de plus couvre un
 * index qui tomberait pile dessus, et le paquet qui le précède avec.
 */
const MARGIN_US = 1_000_000;

/**
 * Depuis le début du fichier, tant que la piste n'a rendu aucun paquet : combien d'image attendre
 * avant de la dire muette. Large exprès — le silence de tête d'un film (30 s) se mesure d'un
 * coup, sur le premier vrai paquet (§148), et un fichier mal entrelacé a encore son son à venir.
 */
export const GIVE_UP_S = 45;

/**
 * Partout ailleurs : combien d'image sans un paquet de la piste avant de la dire muette, et de
 * combien le silence annoncé reste derrière ce qui a été lu. Cette marge est l'entrelacement qu'on
 * tolère : un paquet rangé jusqu'à cinq secondes après son image n'est jamais recouvert.
 */
export const SILENCE_MARGIN_S = 5;

/** Au plus deux annonces par seconde de film : le silence n'a pas à suivre image par image. */
const SILENCE_STEP_US = 500_000;

/** À la fin du fichier : une piste qui s'arrête à moins de ça de l'image finit comme avant. */
const SILENT_TAIL_US = 2_000_000;

/**
 * La piste se tait-elle ? (24/12/2026)
 *
 * Mesuré sur l'image lue **depuis le dernier paquet de la piste**, et non sur l'écart entre leurs
 * instants : dans un fichier où le son est rangé dix secondes derrière l'image, cet écart est
 * toujours grand et la piste n'est pourtant pas muette. Une seule règle pour les paquets
 * (`audioPacketsFrom`), le TrueHD (truehdAudio.ts) et la piste copiée du remultiplexeur.
 */
export class SilenceWatch {
  private readonly pictures: ReadonlySet<number>;
  /** La plus avancée des images lues, celle d'au dernier paquet, et l'instant de ce paquet (µs). */
  private pictureUs: number | null = null;
  private pictureAtSoundUs: number | null = null;
  private soundUs: number | null = null;
  private saidUs = -Infinity;
  private heardAny = false;

  constructor(
    file: MatroskaFile,
    private readonly fromUs: number,
    private readonly fromFileStart: boolean
  ) {
    this.pictures = new Set(file.tracks.filter((t) => t.type === "video").map((t) => t.number));
  }

  /** Un paquet de la piste. */
  heard(timestampUs: number): void {
    this.heardAny = true;
    this.soundUs = timestampUs;
    this.pictureAtSoundUs = this.pictureUs;
  }

  /** Un échantillon d'une autre piste : jusqu'où (µs) la piste est muette, ou null si rien de neuf à dire. */
  passed(trackNumber: number, timestampUs: number): number | null {
    if (!this.pictures.has(trackNumber)) return null;
    this.pictureUs = Math.max(this.pictureUs ?? timestampUs, timestampUs);
    this.pictureAtSoundUs ??= timestampUs;
    this.soundUs ??= timestampUs;
    const run = this.pictureUs - this.pictureAtSoundUs;
    if (run <= (this.heardAny || !this.fromFileStart ? SILENCE_MARGIN_S : GIVE_UP_S) * 1e6) return null;
    const until = Math.min(this.pictureUs, this.soundUs + run) - SILENCE_MARGIN_S * 1e6;
    // Deux images à plus de cinq secondes l'une de l'autre (un carton fixe) : l'écart saute d'un coup, alors
    // que le son lu entre elles va plus loin que ce qu'on dirait muet.
    if (this.heardAny && until <= this.soundUs) return null;
    if (until <= this.fromUs || until < this.saidUs + SILENCE_STEP_US) return null;
    this.saidUs = until;
    return until;
  }

  /** La fin du fichier : la dernière image, si la piste s'est tue nettement avant elle — sinon null. */
  ended(): number | null {
    if (this.pictureUs === null || this.pictureUs <= this.fromUs) return null;
    if (!this.heardAny) return this.fromFileStart ? null : this.pictureUs;
    return this.pictureUs - this.soundUs! > SILENT_TAIL_US ? this.pictureUs : null;
  }
}

/** Ce que ce lecteur a coûté, pour le banc et, plus tard, pour la ligne `stop`. */
export interface AudioDemuxStats {
  /** Blocs lus (toutes pistes) pour trouver le premier paquet. */
  scanned: number;
  /** Pistes dites muettes en chemin (`SilenceWatch`), une fois par lecture. */
  gaveUp: number;
}

export function newAudioDemuxStats(): AudioDemuxStats {
  return { scanned: 0, gaveUp: 0 };
}

/** Au-delà, ce n'est plus le retard d'un encodeur MP3 (1 105 échantillons pour LAME, 138 ms à 8 kHz) : ignoré. */
const MAX_ENCODER_DELAY_US = 250_000;

/**
 * Ce que le Matroska demande de retrancher aux instants d'une piste MP3 (`CodecDelay`), en µs.
 *
 * Un encodeur MP3 pose du silence devant le son, et aucun navigateur ne l'enlève : le bip d'une mire
 * sortait 23 ms après son éclair à 48 kHz, 25 ms à 44,1 (Chromium, Firefox et WebKit, 29/12/2026). Un MP4
 * le dit dans sa liste de montage, déjà suivie. Le MP3 seul : les autres codecs gardent leurs instants.
 */
function encoderDelayUs(track: MatroskaTrack): number {
  const us = track.codecId === "A_MPEG/L3" ? (track.codecDelayNs ?? 0) / 1000 : 0;
  return us <= MAX_ENCODER_DELAY_US ? us : 0;
}

/**
 * Les paquets d'une piste à partir de `fromSeconds` : le dernier dont l'instant est ≤, puis tous les
 * suivants jusqu'à la fin de la piste.
 */
export async function* audioPacketsFrom(
  source: ByteSource,
  file: MatroskaFile,
  trackNumber: number,
  fromSeconds: number,
  stats: AudioDemuxStats = newAudioDemuxStats(),
  /** Levé par qui abandonne cette lecture (un saut ailleurs) : on cesse de lire au tour suivant. */
  cancel: { stopped: boolean } = { stopped: false }
): AsyncGenerator<DemuxedAudioPacket> {
  const track = file.tracks.find((t) => t.number === trackNumber);
  if (!track) throw new Error(`piste ${trackNumber} introuvable`);
  const fromUs = Math.max(0, fromSeconds) * 1e6;
  const searchUs = Math.max(0, fromUs - MARGIN_US);
  // Avant le premier point d'index : depuis le tout premier échantillon du fichier, toutes pistes. Dans
  // un MP4, ce point est la première image clé — et le son qui la précède (64 ms sur *Les Poupées
  // russes*, dont l'image commence à 0,064 s) était sauté au démarrage (relecture du 19/11/2026).
  // Pour un Matroska, c'est le même endroit : le premier cluster.
  const beforeIndex = file.cues.length === 0 || searchUs <= file.cues[0].timeUs;
  const start =
    (beforeIndex ? null : clusterOffsetForTime(file, searchUs)) ?? file.firstClusterOffset ?? file.segmentDataStart;
  const reader = createSampleReader(source, file, start);
  const laced = lacedTimeline(track);
  const delayUs = encoderDelayUs(track);

  let pending: DemuxedAudioPacket | null = null;
  let started = false;
  const watch = new SilenceWatch(file, fromUs, start === (file.firstClusterOffset ?? file.segmentDataStart));

  /** Ces paquets-là, dans l'ordre : retenus tant que l'instant voulu n'est pas passé, rendus ensuite. */
  const admitted = (packets: DemuxedAudioPacket[]): DemuxedAudioPacket[] => {
    const out: DemuxedAudioPacket[] = [];
    for (const packet of packets) {
      if (!started) {
        if (packet.timestamp * 1e6 <= fromUs) {
          pending = packet;
          continue;
        }
        started = true;
        if (pending) out.push(pending);
        pending = null;
      }
      out.push(packet);
    }
    return out;
  };
  /**
   * Le silence jusqu'à `untilUs`, derrière tout ce qui restait à rendre. Un dernier paquet fini avant
   * l'instant voulu ne part pas : c'est du son d'ailleurs, que l'encodeur aurait posé là-bas.
   */
  const silence = (untilUs: number): DemuxedAudioPacket[] => {
    const out = admitted(laced.end());
    const last: DemuxedAudioPacket | null = pending;
    pending = null;
    if (!started && last && (last.timestamp + Math.max(last.duration, 0.1)) * 1e6 > fromUs) out.push(last);
    started = true;
    return [...out, { data: new Uint8Array(0), timestamp: untilUs / 1e6, duration: 0, silent: true }];
  };

  let muted = false;
  for (;;) {
    if (cancel.stopped) return;
    const sample = await reader.next();
    if (!sample) break;
    if (!started) stats.scanned += 1;
    if (sample.trackNumber !== trackNumber) {
      const until = watch.passed(sample.trackNumber, sample.timestampUs);
      if (until === null) continue;
      if (!muted) stats.gaveUp += 1;
      muted = true;
      yield* silence(until);
      continue;
    }
    watch.heard(sample.timestampUs);
    yield* admitted(laced.push(sample.timestampUs - delayUs, sample.durationUs, sample.data));
  }
  const until = watch.ended();
  if (until !== null) {
    yield* silence(until);
    return;
  }
  yield* admitted(laced.end());
  // Rien après l'instant voulu : le dernier paquet avant lui, seul — comme mediabunny.
  if (!started && pending) yield pending;
}

/**
 * Remet les trames d'un bloc « laçé » à leur place dans le temps. Notre lecteur donne à chaque trame
 * l'instant du bloc ; mediabunny étale la durée du bloc sur ses trames (la durée : celle du bloc
 * s'il la dit, sinon l'écart jusqu'au bloc suivant de la piste, sinon `DefaultDuration` × trames).
 * Il faut donc voir le bloc suivant avant de rendre celui-ci : un bloc de retard.
 */
export function lacedTimeline(track: MatroskaTrack) {
  const defaultUs = track.defaultDurationNs ? track.defaultDurationNs / 1000 : null;
  let group: { ts: number; durationUs: number | null; frames: Uint8Array[] } | null = null;
  /** La durée mesurée d'une trame du bloc d'avant : ce que vaut celle d'un bloc suivi d'un trou. */
  let usualUs: number | null = null;

  const spread = (g: NonNullable<typeof group>, nextTs: number | null): DemuxedAudioPacket[] => {
    const n = g.frames.length;
    let total: number | null = g.durationUs;
    if (total === null && nextTs !== null) total = nextTs - g.ts;
    // Un bloc laçé juste avant un trou : l'écart jusqu'au bloc suivant est celui du trou, et ses trames
    // s'y éparpillaient (24/12/2026). Elles durent ce que durent les autres.
    if (n > 1 && g.durationUs === null && total !== null && usualUs !== null && total > 2 * usualUs * n) total = usualUs * n;
    if (total === null && defaultUs !== null) total = defaultUs * n;
    if (total === null && n > 1 && usualUs !== null) total = usualUs * n;
    const each = total !== null && total > 0 ? total / n : 0;
    if (each > 0) usualUs = each;
    return g.frames.map((data, i) => ({ data, timestamp: (g.ts + i * each) / 1e6, duration: each / 1e6 }));
  };

  return {
    push(ts: number, durationUs: number | null, data: Uint8Array): DemuxedAudioPacket[] {
      // Notre lecteur rend les trames d'un même bloc à la suite, au même instant.
      if (group && group.ts === ts) {
        group.frames.push(data);
        return [];
      }
      const out = group ? spread(group, ts) : [];
      group = { ts, durationUs, frames: [data] };
      return out;
    },
    end(): DemuxedAudioPacket[] {
      const out = group ? spread(group, null) : [];
      group = null;
      return out;
    },
  };
}

/** Une trame décodée, prête pour le transcodeur : plans Float32, instant en secondes. */
export interface DecodedFrame {
  planes: Float32Array[];
  sampleRate: number;
  timestampSeconds: number;
}

/** « Rien sur cette piste jusqu'à cet instant » : un bloc sans une image, que `withLeadSilence` change en silence. */
export function silentUntil(seconds: number, channels: number, sampleRate: number): DecodedFrame {
  return { planes: Array.from({ length: channels }, () => new Float32Array(0)), sampleRate, timestampSeconds: seconds };
}

/** Le décodeur, quel qu'il soit : un paquet entre, zéro ou plusieurs trames sortent par `onFrame`. */
export interface PacketDecoder {
  decode(packet: DemuxedAudioPacket): Promise<void>;
  flush(): Promise<void>;
  close(): void;
}

export interface RawFrame {
  planes: Float32Array[];
  sampleRate: number;
  /** L'instant que le décodeur lui donne, en secondes. */
  timestamp: number;
}

/**
 * Le décodé à partir de `fromSeconds`, horloge et tri compris — ce que rendait
 * `AudioSampleSink.samples(fromSeconds)` (voir l'en-tête).
 */
export async function* decodedFrom(
  packets: AsyncIterable<DemuxedAudioPacket>,
  openDecoder: (onFrame: (frame: RawFrame) => void, onError: (error: unknown) => void) => Promise<PacketDecoder>,
  fromSeconds: number,
  configSampleRate: number,
  /** Levé par qui abandonne cette lecture : pas de vidage du décodeur pour rien. */
  cancel: { stopped: boolean } = { stopped: false },
  /** Les canaux de la piste, pour dire un silence avant la première trame décodée. */
  configChannels = 2
): AsyncGenerator<DecodedFrame> {
  const ready: DecodedFrame[] = [];
  let failure: { error: unknown } | null = null;
  // L'horloge du décodé (AudioDecoderWrapper) : cumulée, recalée sur le décodeur dès qu'on s'en
  // écarte d'une trame, arrondie à l'échantillon.
  let current: number | null = null;
  let last: DecodedFrame | null = null;
  let firstQueued = false;
  let shape = { channels: configChannels, sampleRate: configSampleRate };
  let fed = false;

  const onFrame = (frame: RawFrame) => {
    const frames = frame.planes[0]?.length ?? 0;
    const duration = frames / frame.sampleRate;
    if (current === null || Math.abs(frame.timestamp - current) >= duration) current = frame.timestamp;
    const precise: number = current;
    current += duration;
    if (frames === 0) return;
    shape = { channels: frame.planes.length, sampleRate: frame.sampleRate };
    const decoded: DecodedFrame = {
      planes: frame.planes,
      sampleRate: frame.sampleRate,
      timestampSeconds: Math.round(precise * configSampleRate) / configSampleRate,
    };
    // Le tri (mediaSamplesInRange) : la dernière trame qui commence à l'instant voulu ou avant, puis
    // tout ce qui suit.
    if (last && decoded.timestampSeconds > fromSeconds) {
      ready.push(last);
      firstQueued = true;
    }
    if (decoded.timestampSeconds >= fromSeconds) {
      ready.push(decoded);
      firstQueued = true;
    }
    last = firstQueued ? null : decoded;
  };

  const decoder = await openDecoder(onFrame, (error) => {
    failure ??= { error };
  });
  noteLumenDecoderOpened();
  try {
    for await (const packet of packets) {
      if (packet.silent) {
        // Ce que le décodeur tient encore vient avant le silence ; puis un bloc sans une image, que
        // `withLeadSilence` lit comme « rien jusqu'ici ».
        if (fed) await decoder.flush();
        fed = false;
        if (failure) throw (failure as { error: unknown }).error;
        if (!firstQueued && last) ready.push(last);
        firstQueued = true;
        last = null;
        while (ready.length > 0) yield ready.shift()!;
        yield silentUntil(packet.timestamp, shape.channels, shape.sampleRate);
        continue;
      }
      fed = true;
      await decoder.decode(packet);
      if (failure) throw (failure as { error: unknown }).error;
      while (ready.length > 0) yield ready.shift()!;
    }
    if (cancel.stopped) return;
    await decoder.flush();
    if (failure) throw (failure as { error: unknown }).error;
    if (!firstQueued && last) ready.push(last);
    while (ready.length > 0) yield ready.shift()!;
  } finally {
    decoder.close();
    noteLumenDecoderClosed();
  }
}
