// Les relais d'une lecture : ce que l'application apporte quand le fichier ne suffit plus (29/12/2026).
//
// Le moteur lit un fichier par son adresse et ne connaît aucun serveur. Deux choses lui échappent : fabriquer une version plus
// légère quand le lien faiblit, et ouvrir un autre lecteur quand le fichier n'est pas pour lui. Chaque hôte les rebranchait à sa
// façon, sur une douzaine de champs (`FluidHost`) ou en recopiant l'exemple. Ici, deux fonctions suffisent, chacune facultative.
//
// Une couche, pas un mécanisme : les décisions restent à `FluidSwitch` et à `probePlaybackPath`, qui s'emploient toujours seuls.
import { noteCopyWorked, takeCopyRefusal } from "./engine/copyRefusal";
import { errorCode, withCode, type ErrorCode } from "./engine/errorCode";
import { FluidSwitch, LightUnfit, type FluidState } from "./engine/fluidSwitch";
import { lighterAudioBps, lighterMaxWidth } from "./engine/lighter";
import { diagBegin, diagEnd, diagLinkMeasure } from "./engine/playbackDiagnosis";
import type { PlayerTrack } from "./engine/playerTrack";
import { probePlaybackPath, type RemuxPlayback, type RemuxPlaybackOptions } from "./engine/remuxPlayback";
import { networkUnstable } from "./support/networkTrouble";

/** Ce que l'application apporte. Une capacité absente : le moteur se comporte comme sans relais. */
export interface PlaybackRelay {
  /**
   * Le lien ne porte plus le fichier : rendre l'adresse d'une version plus légère. `null` : jamais pour ce film, ne plus demander.
   * Une erreur : pas maintenant, une seconde demande suivra. Le signal dit que la réponse ne sera plus attendue.
   */
  lighter?(request: LighterRequest, signal: AbortSignal): Promise<LighterStream | null>;
  /** Le moteur a fini, et tout est libéré : à l'autre lecteur. Appelée une fois au plus par ouverture. */
  fallback?(failure: PlaybackFailure): void;
}

/** La version demandée. Tout y est pour un encodeur, et rien ne nomme un serveur. */
export interface LighterRequest {
  /** Où commencer à encoder, sur l'horloge du film. La liste, elle, couvre le film entier. */
  startSeconds: number;
  /** Image et son compris. */
  totalBps: number;
  /** Largeur maximale de l'image ; jamais plus que celle du fichier. */
  maxWidth: number;
  /** `null` : le film est muet. */
  audio: LighterAudio | null;
}

export interface LighterAudio {
  /** Le rang de la piste entendue parmi les pistes son du fichier, depuis 0 (`0:a:N` pour FFmpeg). */
  index: number;
  codec: "aac" | "ac3" | "eac3";
  /** Copier la piste telle quelle. Si le serveur ne le peut pas : de l'AAC. */
  copy: boolean;
  /** Un débit et une stéréo imposés sur les liens très faibles ; `null` : au choix du serveur. */
  bps: number | null;
  channels: 2 | null;
}

export interface LighterStream {
  /** Une liste HLS (fMP4, H.264 SDR) qui énumère tout le film dès le départ, sur son horloge. */
  playlistUrl: string;
  /** Arrête l'encodage. Appelée une fois. */
  stop(): void;
}

/** Une piste du fichier : son numéro pour le moteur, son rang parmi celles de son genre pour les autres lecteurs. */
export interface TrackPick {
  number: number;
  /** Depuis 0 ; `null` quand le fichier a été refusé avant que ses pistes soient lues. */
  index: number | null;
}

/** Pourquoi le moteur s'arrête, et où reprendre. */
export interface PlaybackFailure {
  code: ErrorCode;
  /** La phrase du moteur, en français : pour un journal. */
  message: string;
  atSeconds: number;
  audio: TrackPick | null;
  /** Un sous-titre du fichier choisi par `selectSubtitleTrack`. */
  subtitle: TrackPick | null;
  /** Rouvrir au même endroit a des chances d'aboutir. Faux : le refus serait le même. */
  canReopen: boolean;
}

export interface FollowOptions {
  video: HTMLVideoElement;
  lighter: NonNullable<PlaybackRelay["lighter"]>;
  /** Le débit moyen du fichier. Absent : sa taille divisée par sa durée. */
  fileBps?: number | null;
  /** Le réglage « qualité automatique » de l'application, relu à chaque décision. */
  allowed?: () => boolean;
  /** Ce qui joue désormais : « light » ou « original ». */
  onSource?: (source: FluidState) => void;
  /** Ce que la bascule décide, en français : pour un journal. */
  log?: (text: string) => void;
}

let sessions = 0;

const pick = (tracks: readonly PlayerTrack[], number: number | null | undefined): TrackPick | null => {
  if (number === null || number === undefined) return null;
  const index = tracks.findIndex((track) => track.number === number);
  return { number, index: index < 0 ? null : index };
};

const once = (run: () => void) => {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    run();
  };
};

/**
 * Suit le lien d'une lecture ouverte avec `fluid: true`, et passe à la version de `lighter` quand il le faut. Rend de quoi arrêter,
 * encodage compris : à appeler avant `playback.destroy()`. Pour un hôte qui garde sa propre ouverture ; `openWithRelay` le fait seul.
 *
 * À appeler dès que `start` rend la lecture, avant d'attendre `openingHold()` : un film ouvert sur un lien trop faible commence par là.
 */
export function followLighter(playback: RemuxPlayback, { video, lighter, fileBps, allowed, onSource, log }: FollowOptions): () => void {
  // Sans l'option, sans index, ou dans un navigateur dont les tampons ne changent pas de codec : rien à suivre.
  if (!playback.fluid) return () => {};
  let measured: number | null = null;
  const needBps = () => {
    if (fileBps) return fileBps;
    const size = playback.reserveContext()?.source.size;
    return (measured ??= size && Number.isFinite(video.duration) && video.duration > 0 ? (size * 8) / video.duration : null);
  };
  // Sans séance de mesure, le lien n'est jamais mesuré, et rien ne se décide.
  const session = `relay-${++sessions}`;
  diagBegin(session);
  const fluid = new FluidSwitch({
    negotiate: async (step, startSeconds, sound, signal) => {
      const bps = lighterAudioBps(step.targetBps);
      const index = pick(playback.audioTracks, playback.currentAudioTrack)?.index ?? null;
      const answer = await lighter(
        {
          startSeconds,
          totalBps: step.targetBps,
          maxWidth: lighterMaxWidth(step.targetBps),
          audio: index === null ? null : { index, codec: (sound?.codec ?? "aac") as LighterAudio["codec"], copy: bps === null && sound?.copied === true, bps, channels: bps === null ? null : 2 },
        },
        signal
      );
      if (!answer) throw new LightUnfit("pas de version allégée de ce fichier");
      return { manifestUrl: answer.playlistUrl, stop: once(() => answer.stop()) };
    },
    playback: () => playback,
    video: () => video,
    needBps,
    measure: diagLinkMeasure,
    unstable: networkUnstable,
    allowed: allowed ?? (() => true),
    blocked: () => document.visibilityState === "hidden",
    changed: (state) => onSource?.(state),
    log: () => ({ note: (text) => log?.(text) }),
    trace: (text) => log?.(text),
    report: () => {},
  });
  fluid.start();
  return once(() => {
    fluid.close();
    diagEnd(session);
  });
}

export interface RelayedOptions extends Omit<RemuxPlaybackOptions, "fluid" | "onError">, Omit<FollowOptions, "lighter"> {
  relay: PlaybackRelay;
  /**
   * Demandé avant `fallback`, tout étant déjà libéré. `true` : l'application rouvre elle-même (`failure.canReopen` le conseille), et
   * `fallback` n'est pas appelée. Absent : tout échec va à `fallback`. `false` sans `fallback` : une ouverture rejette.
   */
  recover?: (failure: PlaybackFailure) => boolean;
  /** Celui du moteur, appelé comme sans relais, avant `recover` et `fallback`. */
  onError?: RemuxPlaybackOptions["onError"];
}

export interface RelayedPlayback {
  /**
   * La lecture attachée à l'élément, ou `null` : arrêtée en route, reprise par `recover` ou passée à `fallback`. Rejette avec le
   * refus du moteur quand personne ne l'a pris. L'application appelle `video.play()`, après `openingHold()`.
   */
  playback: Promise<RemuxPlayback | null>;
  /** Arrête tout, ouverture et encodage compris. À appeler à la place de `playback.destroy()`. */
  stop(): void;
  /** Passe la main maintenant, sans `recover` : une piste que `canCarryAudio` refuse, par exemple. */
  giveUp(code: ErrorCode, message?: string, audioTrack?: number): void;
}

/** Un `start` à la fois sur un élément : en détruire un en retard viderait l'élément sous son successeur. */
const starting = new WeakMap<HTMLVideoElement, Promise<unknown>>();

/** Ouvre un fichier avec ses relais. Rien n'est demandé au serveur de la version allégée tant que le lien porte le fichier. */
export function openWithRelay(options: RelayedOptions): RelayedPlayback {
  const { relay, video, recover, onError, fileBps, allowed, onSource, log, ...engine } = options;
  let playback: RemuxPlayback | null = null;
  let unfollow = () => {};
  let over = false;
  let pictured = false;
  /**
   * Le refus d'une ouverture que ni `recover` (il a répondu `false`) ni `fallback` (absent) n'a pris. Perdu, `playback` valait
   * `null` : l'application croyait le fichier repris par quelqu'un, devant un écran noir (29/12/2026).
   */
  let untaken: { error: unknown } | null = null;
  const onPlaying = () => {
    pictured = true;
    noteCopyWorked();
  };

  const stop = () => {
    if (over) return;
    over = true;
    video.removeEventListener("playing", onPlaying);
    unfollow();
    playback?.destroy();
  };

  /** Lu avant de libérer : ensuite, plus rien ne sait où en était le film. */
  const describe = (code: ErrorCode, message: string, canReopen: boolean, audioTrack?: number): PlaybackFailure => ({
    code,
    message,
    atSeconds: playback?.position ?? engine.startSeconds,
    audio: pick(playback?.audioTracks ?? [], audioTrack ?? playback?.currentAudioTrack ?? engine.audioTrackNumber),
    subtitle: pick(playback?.subtitleTracks ?? [], playback?.currentSubtitleTrack),
    canReopen,
  });
  /** Rend si quelqu'un a pris la suite. */
  const end = (failure: PlaybackFailure, mayRecover: boolean): boolean => {
    stop();
    if (mayRecover && recover?.(failure)) return true;
    relay.fallback?.(failure);
    return relay.fallback !== undefined;
  };
  /** Arrêtée : `null`, sauf un refus que personne n'a pris. */
  const ended = (): null => {
    if (untaken) throw untaken.error;
    return null;
  };
  const handled = recover !== undefined || relay.fallback !== undefined;

  /** Un son copié que le navigateur refuse avant la première image : le moteur l'a retenu, et le décodera à la réouverture. */
  const refusedCopy = (message: string) => !pictured && takeCopyRefusal(message);

  const open = async (): Promise<RemuxPlayback | null> => {
    try {
      const probe = await probePlaybackPath({
        ...engine,
        ...(relay.lighter ? { fluid: true } : {}),
        onError: (message, kind, facts, code) => {
          if (over) return;
          onError?.(message, kind, facts, code);
          if (over || !handled) return;
          const useless = facts?.unreadableZone === true || facts?.rebuildUseless === true;
          const why = code ?? (kind === "network" ? "network" : "unknown");
          if (!end(describe(why, message, refusedCopy(message) || !useless), true)) untaken = { error: withCode(why, new Error(message)) };
        },
      });
      await starting.get(video);
      if (over) {
        probe.discard();
        return ended();
      }
      video.addEventListener("playing", onPlaying, { once: true });
      const started = probe.start(video);
      starting.set(video, started.catch(() => {}));
      const ready = await started;
      if (over) {
        ready.destroy();
        return ended();
      }
      playback = ready;
      if (relay.lighter) unfollow = followLighter(ready, { video, lighter: (request, signal) => relay.lighter!(request, signal), fileBps, allowed, onSource, log });
      return ready;
    } catch (error) {
      if (over) return ended();
      const message = error instanceof Error ? error.message : String(error);
      if (!handled) {
        stop();
        throw error;
      }
      if (!end(describe(errorCode(error), message, refusedCopy(message)), true)) throw error;
      return null;
    }
  };

  return {
    playback: open(),
    stop,
    giveUp: (code, message = code, audioTrack) => {
      if (!over) end(describe(code, message, false, audioTrack), false);
    },
  };
}
