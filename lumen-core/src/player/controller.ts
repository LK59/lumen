// Le lecteur sans interface : tout ce qu'un bouton demande, posé sur l'API publique du moteur (30/12/2026).
//
// Partie de `examples/player.ts`, qui reste l'exemple court : celui-ci y ajoute ce qu'un vrai lecteur doit tenir à travers une
// réouverture — la pause, la vitesse, le sous-titre, la voix claire —, la reprise, le plein écran (iPhone compris), l'image dans l'image,
// les sous-titres de toutes sortes et « À l'écran ». Il ne connaît du moteur que `src/index.ts` : un besoin qui n'y est pas se signale
// plutôt qu'il ne se contourne en allant chercher dans `engine/`.
//
// Une règle traverse tout le fichier : **toute réponse peut arriver en retard**. Une ouverture, une piste chargée, une liste « À
// l'écran » sont comparées à la dernière demandée avant d'agir ; sans cela, une piste choisie pendant une réouverture était appliquée à
// la lecture morte, et la nouvelle ouvrait sans elle.
import {
  ExternalSubtitleTrack,
  ImageSubtitles,
  openWithRelay,
  type DialogueMode,
  type ErrorCode,
  type PlaybackFailure,
  type PlaybackRelay,
  type PlayerTrack,
  type PlayerWarning,
  type RelayedOptions,
  type RelayedPlayback,
  type RemuxPlayback,
} from "../index";
import { audioLabels, subtitleLabels, type LabelWords } from "./labels";
import { localResume, readSetting, resumeDecision, writeSetting, type ResumeStore } from "./resume";

// --- les types publics ---------------------------------------------------------------------------

export type PlayerState = "idle" | "opening" | "playing" | "paused" | "waiting" | "switching" | "ended" | "error" | "handed-over";

export interface OnScreenPerson {
  name: string;
  role?: string;
  /** Une photo, carrée de préférence : elle est montrée ronde. */
  image?: string;
  /** Présent : la pastille est un lien. */
  href?: string;
}

export type OnScreenSource = (seconds: number, signal: AbortSignal) => OnScreenPerson[] | Promise<OnScreenPerson[]>;

/** Le contrat du chantier « sous-titres ASS » (entrée `@lk59/lumen-core/ass`) : le lecteur ne connaît pas la bibliothèque. */
export interface StyledSubtitleRenderer {
  readonly element: HTMLElement;
  select(track: number | null): Promise<void>;
  setOffset(seconds: number): void;
  destroy(): void;
}
export type StyledSubtitleFactory = (playback: unknown, video: HTMLVideoElement) => Promise<StyledSubtitleRenderer>;

export interface ExternalSubtitle {
  url: string;
  language?: string | null;
  label?: string | null;
}

export interface PlayerSource {
  src: string;
  /** Absent : la reprise si elle est active, sinon 0. */
  startSeconds?: number;
  title?: string;
  knownSize?: number;
  fileVersion?: string;
  subtitles?: ExternalSubtitle[];
  /** Un `number` de `audioTracks` d'une ouverture précédente du même fichier. */
  audioTrack?: number;
  dialogue?: DialogueMode;
}

export interface AudioTrackInfo {
  number: number;
  label: string;
  language: string | null;
  channels: number | null;
  isDefault: boolean;
  /** Faux : ce navigateur ne la lit pas ; la choisir passe la main à l'autre lecteur. */
  playable: boolean;
  /** La voix claire agit sur cette piste. */
  dialogueCapable: boolean;
}

export type SubtitleKind = "text" | "image" | "external";

export interface SubtitleTrackInfo {
  /** Le numéro de piste du fichier ; négatif pour un fichier externe. */
  id: number;
  kind: SubtitleKind;
  label: string;
  language: string | null;
  forced: boolean;
  hearingImpaired: boolean;
  /** Une piste ASS/SSA que `styledSubtitles` dessinera avec son style. */
  styled: boolean;
}

export interface PlayerError {
  code: ErrorCode;
  /** La phrase du moteur, en français : pour un journal, jamais pour l'écran. */
  message: string;
  /** `retry()` a des chances d'aboutir. */
  retry: boolean;
}

export interface SubtitleLine {
  text: string;
  /** Le fichier demande le haut de l'image (`{\an8}`) : un panneau, le plus souvent. */
  top: boolean;
}

/**
 * `frame` : le plein écran d'élément du navigateur. `window` : le cadre remplit la fenêtre (« pleine fenêtre »), là où le premier
 * n'existe pas — l'iPhone, une iframe sans `allow="fullscreen"`. `video` : le plein écran du système de l'iPhone, sur demande
 * seulement (`nativeVideoFullscreen`) : il ne montre que la vidéo et ses `TextTrack`, ni les commandes ni les sous-titres stylés.
 */
export type FullscreenMode = "frame" | "window" | "video" | "none";

export interface LumenPlayerOptions {
  video: HTMLVideoElement;
  /** Ce qui passe en plein écran. Absent : le parent de la vidéo. */
  frame?: HTMLElement;
  relay?: PlaybackRelay;
  engine?: Partial<RelayedOptions>;
  resume?: false | { key?: string; store?: ResumeStore };
  onScreen?: OnScreenSource | null;
  styledSubtitles?: StyledSubtitleFactory | null;
  /** Réouvertures automatiques après une perte, sur trois minutes, avant l'erreur. */
  maxReopenings?: number;
  /**
   * Sans plein écran d'élément (iPhone), le plein écran du système plutôt que la pleine fenêtre. Faux par défaut : comme dans
   * Laterna, les commandes, les animations et les sous-titres stylés restent, ce que le lecteur d'Apple ne permet pas.
   */
  nativeVideoFullscreen?: boolean;
  /** La langue des libellés de pistes. */
  locale?: string;
  words?: Partial<LabelWords>;
}

export interface PlayerEvents {
  statechange: { state: PlayerState; previous: PlayerState };
  timeupdate: { position: number; duration: number };
  durationchange: undefined;
  progress: undefined;
  tracks: { audio: AudioTrackInfo[]; subtitles: SubtitleTrackInfo[] };
  audiochange: { number: number | null };
  subtitlechange: { id: number | null };
  cue: { line: SubtitleLine | null };
  volumechange: undefined;
  ratechange: undefined;
  fullscreenchange: { fullscreen: boolean };
  pipchange: { pictureInPicture: boolean };
  dialoguechange: { mode: DialogueMode };
  subtitlestyle: { size: number; offset: number };
  onscreen: { people: OnScreenPerson[] };
  warning: PlayerWarning;
  error: PlayerError;
  fallback: PlaybackFailure;
  /** La lecture s'est arrêtée et se rouvre d'elle-même au même endroit ; sans lui, une réouverture ne se voyait nulle part. */
  recovering: PlaybackFailure;
  preempted: undefined;
}

export type PlayerEventName = keyof PlayerEvents;

// --- les constantes ------------------------------------------------------------------------------

const DEFAULT_WORDS: LabelWords = { unknownLanguage: "Unknown", forced: "Forced", hearingImpaired: "SDH", imageSubtitle: "Image", track: "Track {n}" };
const REOPENING_WINDOW_MS = 180_000;
/** Une position gardée toutes les 5 s : assez pour qu'un onglet tué ne coûte presque rien, assez peu pour ne pas user le stockage. */
const RESUME_EVERY_MS = 5_000;
/** Les codes qu'une nouvelle ouverture au même endroit peut faire passer (voir `ErrorCode`). */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["network", "source-lost", "playback-stuck", "media-refused", "decode-failed", "file-changed", "unknown"]);
const ASS_CODECS = new Set(["S_TEXT/ASS", "S_TEXT/SSA"]);
export const SUBTITLE_SIZE_RANGE = [0.5, 2] as const;
export const SUBTITLE_OFFSET_RANGE = [-10, 10] as const;
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

const clamp = (value: number, [low, high]: readonly [number, number]) => Math.min(high, Math.max(low, value));

/** Une lecture par page (règle du moteur) : celle qui s'ouvre arrête l'autre. */
let active: LumenPlayer | null = null;

interface WebKitVideo extends HTMLVideoElement {
  webkitEnterFullscreen?: () => void;
  webkitExitFullscreen?: () => void;
  webkitDisplayingFullscreen?: boolean;
  webkitSupportsPresentationMode?: (mode: string) => boolean;
  webkitSetPresentationMode?: (mode: string) => void;
  webkitPresentationMode?: string;
}
interface WebKitDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitExitFullscreen?: () => void;
}
interface WebKitElement extends HTMLElement {
  webkitRequestFullscreen?: () => void;
}

// --- le lecteur ----------------------------------------------------------------------------------

export class LumenPlayer extends EventTarget {
  readonly video: HTMLVideoElement;
  readonly frame: HTMLElement;
  private options: LumenPlayerOptions;
  private readonly images: ImageSubtitles;
  private words: LabelWords;
  private labelLocale: string | undefined;

  private source: PlayerSource | null = null;
  private film: RelayedPlayback | null = null;
  private playback: RemuxPlayback | null = null;
  /** Numérote les ouvertures : seule la dernière agit quand sa réponse arrive. */
  private generation = 0;
  private phase: "idle" | "opening" | "ready" | "switching" | "error" | "handed-over" = "idle";
  private waiting = false;
  private lastState: PlayerState = "idle";
  private reopenings: number[] = [];
  /** Ce que le spectateur a demandé, et non `video.paused` : un navigateur qui perd sa source met l'élément en pause de lui-même. */
  private wantPaused = false;
  private listening = new AbortController();
  private readonly lifetime = new AbortController();

  private dialogueMode: DialogueMode;
  private rate = 1;
  private subtitle: number | null = null;
  /** Le choix « aucun » est un choix : il ne doit pas être remplacé par la piste par défaut à la réouverture. */
  private subtitleChosen = false;
  private readonly externals = new Map<number, { info: SubtitleTrackInfo; track: ExternalSubtitleTrack }>();
  private nextExternalId = -1;
  private offset = 0;
  private size = 1;
  private line: SubtitleLine | null = null;
  private lineFrame = 0;
  private styled: StyledSubtitleRenderer | null = null;
  private styledActive = false;
  private nativeTrack: TextTrack | null = null;
  private nativeCue: VTTCue | null = null;

  private currentError: PlayerError | null = null;
  private people: OnScreenPerson[] = [];
  private peopleAsked = -1;
  private peopleAbort: AbortController | null = null;
  private resumeSaved = 0;
  private lastTimeEvent = 0;

  constructor(options: LumenPlayerOptions) {
    super();
    this.options = options;
    this.video = options.video;
    this.frame = options.frame ?? options.video.parentElement ?? options.video;
    this.images = new ImageSubtitles(this.video);
    this.words = { ...DEFAULT_WORDS, ...options.words };
    this.labelLocale = options.locale;
    const dialogue = readSetting("dialogue");
    this.dialogueMode = dialogue === "on" || dialogue === "strong" ? dialogue : "off";
    const volume = Number(readSetting("volume"));
    if (readSetting("volume") !== null && Number.isFinite(volume)) this.video.volume = clamp(volume, [0, 1]);
    if (readSetting("muted") === "1") this.video.muted = true;
    this.listenToElement();
  }

  /**
   * Change ce que l'hôte apporte, après coup : un élément reçoit ses propriétés (`relay`, `onScreen`…) une fois créé. Pris en compte
   * à la prochaine ouverture pour `relay`, `engine` et `styledSubtitles`, aussitôt pour `onScreen`.
   */
  configure(options: Partial<Pick<LumenPlayerOptions, "relay" | "engine" | "onScreen" | "styledSubtitles" | "resume" | "maxReopenings" | "nativeVideoFullscreen">>): void {
    this.options = { ...this.options, ...options };
    if ("onScreen" in options) this.askPeople(this.position, true);
  }

  // --- état -------------------------------------------------------------------------------------

  get state(): PlayerState {
    if (this.phase !== "ready") return this.phase;
    if (this.video.ended) return "ended";
    if (this.video.paused) return "paused";
    return this.waiting ? "waiting" : "playing";
  }

  get error(): PlayerError | null {
    return this.currentError;
  }

  get title(): string | null {
    return this.source?.title ?? null;
  }

  get position(): number {
    // Une source neuve lit 0 jusqu'à sa première image au point de départ : rendre ce point d'ici là. Sans quoi une
    // réouverture en pause (perte du décodeur sous WebKit) affichait 0:00 et une barre vide pendant plus d'une seconde.
    if (this.pendingStart !== null) {
      if (!this.playback || this.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || this.video.seeking) return this.pendingStart;
      this.pendingStart = null;
    }
    return this.playback?.position ?? 0;
  }

  get duration(): number {
    const d = this.video.duration;
    if (Number.isFinite(d) && d > 0) return d;
    // Le même film rouvert n'a plus de durée le temps de sa nouvelle source : garder l'ancienne, la barre ne se vide pas.
    return this.phase === "switching" || this.pendingStart !== null ? this.knownDuration : 0;
  }

  get buffered(): { start: number; end: number }[] {
    const ranges = this.video.buffered;
    const out: { start: number; end: number }[] = [];
    for (let i = 0; i < ranges.length; i++) out.push({ start: ranges.start(i), end: ranges.end(i) });
    return out;
  }

  get paused(): boolean {
    return this.phase === "ready" ? this.video.paused : this.wantPaused;
  }

  // --- ouvrir -----------------------------------------------------------------------------------

  /** Ouvre un fichier. Ne rejette jamais : un échec se lit dans `state` et `error`. */
  async load(source: PlayerSource): Promise<void> {
    if (active && active !== this) active.preempt();
    active = this;
    this.closeFilm();
    this.externals.clear();
    this.nextExternalId = -1;
    this.source = source;
    this.knownDuration = 0;
    this.subtitle = null;
    this.subtitleChosen = false;
    this.reopenings = [];
    this.people = [];
    this.peopleAsked = -1;
    this.emit("onscreen", { people: [] });
    if (source.dialogue) this.dialogueMode = source.dialogue;
    const start = source.startSeconds ?? this.resumeStore()?.get(this.resumeKey()) ?? 0;
    // Les fichiers externes se chargent pendant l'ouverture, sans la retarder.
    for (const external of source.subtitles ?? []) void this.addSubtitles(external);
    await this.open(start, source.audioTrack, false, "opening");
  }

  /** Rouvre à la dernière position connue, après une erreur. */
  retry(): Promise<void> {
    if (!this.source) return Promise.resolve();
    this.reopenings = [];
    return this.open(this.position, this.currentAudioTrack ?? undefined, this.wantPaused, "opening");
  }

  private pendingStart: number | null = null;
  private timeTimer: ReturnType<typeof setTimeout> | undefined;
  private knownDuration = 0;

  private async open(startSeconds: number, audioTrack: number | undefined, paused: boolean, phase: "opening" | "switching"): Promise<void> {
    const source = this.source;
    if (!source) return;
    this.closeFilm();
    const generation = ++this.generation;
    this.listening = new AbortController();
    this.wantPaused = paused;
    this.pendingStart = startSeconds;
    this.currentError = null;
    this.setPhase(phase);
    const { relay = {}, engine = {} } = this.options;
    const film = openWithRelay({
      ...engine,
      video: this.video,
      streamUrl: source.src,
      startSeconds,
      startPaused: paused,
      dialogue: this.dialogueMode,
      imageSubtitles: this.images,
      ...(source.knownSize === undefined ? {} : { knownSize: source.knownSize }),
      ...(source.fileVersion === undefined ? {} : { fileVersion: source.fileVersion }),
      ...(audioTrack === undefined ? {} : { audioTrackNumber: audioTrack }),
      relay: {
        ...(relay.lighter ? { lighter: relay.lighter } : {}),
        ...(relay.fallback ? { fallback: (failure: PlaybackFailure) => this.handOver(failure, generation) } : {}),
      },
      recover: (failure) => this.recover(failure, generation),
      onWarning: (warning) => {
        engine.onWarning?.(warning);
        this.emit("warning", warning);
      },
    });
    this.film = film;
    let playback: RemuxPlayback | null;
    try {
      playback = await film.playback;
    } catch (refusal) {
      // Sans `fallback` ni `recover` qui le prenne : ne devrait pas arriver, `recover` prend tout ; gardé pour ne jamais rejeter.
      if (generation === this.generation) this.fail({ code: "unknown", message: String(refusal), retry: true });
      return;
    }
    if (!playback || generation !== this.generation) return;
    this.playback = playback;
    this.video.playbackRate = this.rate;
    this.restoreSubtitle(playback);
    this.emitTracks();
    this.emit("audiochange", { number: playback.currentAudioTrack });
    void this.attachStyled(playback, generation);
    // Attendre la première image d'une ouverture depuis le début, avant `play()` (règle 6 de docs/OPTIONS.md).
    await (playback.openingHold() ?? Promise.resolve());
    if (generation !== this.generation) return;
    this.setPhase("ready");
    // `play()` rejette quand le navigateur bloque la lecture automatique : c'est pour le bouton, pas un refus du fichier.
    // La dernière demande, pas celle de l'ouverture : une pause faite pendant l'ouverture était annulée par ce `play()`.
    if (!this.wantPaused) await this.video.play().catch(() => this.emitState());
  }

  /** La lecture s'est arrêtée. Rouvrir au même endroit suffit d'ordinaire ; sinon, l'erreur ou l'autre lecteur. */
  private recover(failure: PlaybackFailure, generation: number): boolean {
    if (generation !== this.generation) return true;
    const now = Date.now();
    this.reopenings = this.reopenings.filter((past) => now - past < REOPENING_WINDOW_MS);
    const budget = this.options.maxReopenings ?? 3;
    if (failure.canReopen && this.reopenings.length < budget) {
      this.reopenings.push(now);
      this.emit("recovering", failure);
      const again = () => {
        if (generation === this.generation) void this.open(failure.atSeconds, failure.audio?.number, this.wantPaused, "switching");
      };
      // Un téléphone reprend la source d'une page cachée, et reprendrait la suivante : attendre le retour du spectateur.
      if (failure.code !== "network" && document.visibilityState === "hidden") document.addEventListener("visibilitychange", again, { once: true, signal: this.listening.signal });
      else again();
      return true;
    }
    // Un autre lecteur pour les refus du fichier, s'il y en a un ; le réseau et une fin de session restent à l'écran, réessayables.
    if (this.options.relay?.fallback && failure.code !== "network" && failure.code !== "session-ended") return false;
    this.pendingStart = failure.atSeconds;
    this.fail({ code: failure.code, message: failure.message, retry: RETRYABLE.has(failure.code) });
    return true;
  }

  private handOver(failure: PlaybackFailure, generation: number): void {
    if (generation !== this.generation) return;
    this.film = this.playback = null;
    this.saveResume(failure.atSeconds);
    this.setPhase("handed-over");
    this.emit("fallback", failure);
    this.options.relay?.fallback?.(failure);
  }

  private fail(error: PlayerError): void {
    this.film?.stop();
    this.film = this.playback = null;
    this.currentError = error;
    this.setPhase("error");
    this.emit("error", error);
  }

  private preempt(): void {
    this.closeFilm();
    this.setPhase("idle");
    this.emit("preempted", undefined);
  }

  private closeFilm(): void {
    if (this.playback) this.saveResume(this.playback.position);
    this.generation++;
    this.listening.abort();
    this.film?.stop();
    this.film = this.playback = null;
    this.styled?.destroy();
    this.styled?.element.remove();
    this.styled = null;
    this.styledActive = false;
    this.setLine(null);
  }

  destroy(): void {
    // La page rendue telle qu'elle était : défilement, style et couche du cadre.
    this.leaveWindow();
    this.closeFilm();
    this.images.destroy();
    this.removeNativeTrack();
    this.peopleAbort?.abort();
    this.lifetime.abort();
    cancelAnimationFrame(this.lineFrame);
    clearTimeout(this.timeTimer);
    if (active === this) active = null;
    this.phase = "idle";
  }

  // --- lecture ----------------------------------------------------------------------------------

  async play(): Promise<void> {
    this.wantPaused = false;
    if (this.phase === "error") return this.retry();
    if (this.phase !== "ready") return;
    if (this.video.ended) await this.seek(0);
    await this.video.play().catch(() => this.emitState());
  }

  pause(): void {
    this.wantPaused = true;
    this.video.pause();
    this.emitState();
  }

  togglePlay(): Promise<void> {
    if (this.paused || this.state === "ended") return this.play();
    this.pause();
    return Promise.resolve();
  }

  /** À la seconde demandée, par le moteur : jamais `video.currentTime`. */
  async seek(seconds: number): Promise<void> {
    const target = Math.max(0, Math.min(seconds, this.duration || seconds));
    if (!this.playback) {
      this.pendingStart = target;
      return;
    }
    this.askPeople(target, true);
    await this.playback.seek(target);
  }

  seekBy(delta: number): Promise<void> {
    return this.seek(this.position + delta);
  }

  get volume(): number {
    return this.video.volume;
  }
  set volume(value: number) {
    this.video.volume = clamp(value, [0, 1]);
    if (value > 0 && this.video.muted) this.video.muted = false;
  }

  get muted(): boolean {
    return this.video.muted;
  }
  set muted(value: boolean) {
    this.video.muted = value;
  }

  get playbackRate(): number {
    return this.rate;
  }
  set playbackRate(value: number) {
    this.rate = clamp(value, [0.25, 4]);
    this.video.playbackRate = this.rate;
  }

  // --- plein écran et image dans l'image --------------------------------------------------------

  get fullscreenMode(): FullscreenMode {
    const frame = this.frame as WebKitElement;
    if (document.fullscreenEnabled !== false && (frame.requestFullscreen || frame.webkitRequestFullscreen)) {
      if (typeof frame.requestFullscreen === "function" && document.fullscreenEnabled) return "frame";
      if (typeof frame.webkitRequestFullscreen === "function") return "frame";
    }
    if (this.options.nativeVideoFullscreen && typeof (this.video as WebKitVideo).webkitEnterFullscreen === "function") return "video";
    return "window";
  }

  get fullscreen(): boolean {
    if (this.windowed) return true;
    const doc = document as WebKitDocument;
    const element = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    return (element !== null && (element === this.frame || this.frame.contains(element) || element.contains(this.frame))) || (this.video as WebKitVideo).webkitDisplayingFullscreen === true;
  }

  async toggleFullscreen(): Promise<void> {
    const doc = document as WebKitDocument;
    const video = this.video as WebKitVideo;
    if (this.fullscreen) {
      if (this.windowed) this.leaveWindow();
      else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen?.();
      else if (doc.exitFullscreen) await doc.exitFullscreen().catch(() => {});
      else doc.webkitExitFullscreen?.();
      return;
    }
    const mode = this.fullscreenMode;
    if (mode === "frame") {
      const frame = this.frame as WebKitElement;
      if (frame.requestFullscreen) await frame.requestFullscreen({ navigationUI: "hide" }).catch(() => {});
      else frame.webkitRequestFullscreen?.();
    } else if (mode === "video") {
      video.webkitEnterFullscreen?.();
    } else if (mode === "window") {
      this.enterWindow();
    }
  }

  /** Ce que la pleine fenêtre a changé, pour le rendre tel quel en sortant. */
  private windowed: { frame: [string, string, string][]; popover: string | null; root: string; body: string; scroll: [number, number]; escape: AbortController } | null = null;

  /**
   * La pleine fenêtre : le cadre passe dans la couche supérieure (`popover`), sans bouger dans le DOM — la vidéo ne se recharge pas
   * et l'hôte garde ses références. La couche supérieure se place par rapport à la fenêtre, quels que soient les `transform`,
   * `filter` ou `contain` des ancêtres, qui piègent une simple `position: fixed`. Sans `popover` (iOS avant 17) : `position:
   * fixed` seule, et cette limite reste (docs). Dans une iframe, la fenêtre est l'iframe. Les zones sûres sont celles des
   * commandes (`env(safe-area-inset-*)`, qui demandent `viewport-fit=cover` à la page).
   */
  private enterWindow(): void {
    if (this.windowed) return;
    const frame = this.frame;
    const root = document.documentElement;
    const escape = new AbortController();
    const set: [string, string][] = [
      ["position", "fixed"], ["inset", "0"], ["width", "auto"], ["height", "auto"], ["max-width", "none"], ["max-height", "none"],
      ["aspect-ratio", "auto"], ["margin", "0"], ["padding", "0"], ["border", "0"], ["border-radius", "0"], ["z-index", "2147483647"],
      ["background", "#000"], ["overflow", "hidden"],
    ];
    // Seules les propriétés posées ici, avec leur valeur et leur priorité d'avant : l'élément écrit ses propres variables dans le
    // même attribut `style` pendant la pleine fenêtre, et rendre l'attribut entier remettait des valeurs périmées.
    this.windowed = {
      frame: set.map(([name]) => [name, frame.style.getPropertyValue(name), frame.style.getPropertyPriority(name)]),
      popover: frame.getAttribute("popover"),
      root: root.style.overflow,
      body: document.body?.style.overflow ?? "",
      scroll: [window.scrollX, window.scrollY],
      escape,
    };
    for (const [name, value] of set) frame.style.setProperty(name, value, "important");
    // La page dessous ne défile plus : un balayage sur le lecteur la faisait glisser sous lui. Sa position est rendue en sortant
    // (la couche supérieure et `overflow: hidden` la ramenaient en haut sous Chromium, Firefox et WebKit).
    root.style.overflow = "hidden";
    if (document.body) document.body.style.overflow = "hidden";
    const layer = frame as HTMLElement & { showPopover?: () => void };
    if (typeof layer.showPopover === "function") {
      frame.setAttribute("popover", "manual");
      try {
        layer.showPopover();
      } catch {
        // Déjà dans la couche supérieure par ailleurs (un `dialog` ouvert de l'hôte) : la position fixe suffit.
      }
    }
    document.addEventListener(
      "keydown",
      (event) => {
        // Un Échap déjà pris (un menu qui se ferme) ne fait pas sortir : il marque `preventDefault`.
        if (event.key === "Escape" && !event.defaultPrevented) this.leaveWindow();
      },
      { signal: escape.signal }
    );
    this.emit("fullscreenchange", { fullscreen: true });
  }

  private leaveWindow(): void {
    const saved = this.windowed;
    if (!saved) return;
    this.windowed = null;
    saved.escape.abort();
    const frame = this.frame as HTMLElement & { hidePopover?: () => void };
    if (frame.matches?.(":popover-open")) frame.hidePopover?.();
    if (saved.popover === null) frame.removeAttribute("popover");
    else frame.setAttribute("popover", saved.popover);
    for (const [name, value, priority] of saved.frame) {
      if (value) frame.style.setProperty(name, value, priority);
      else frame.style.removeProperty(name);
    }
    if (frame.getAttribute("style") === "") frame.removeAttribute("style");
    document.documentElement.style.overflow = saved.root;
    if (document.body) document.body.style.overflow = saved.body;
    window.scrollTo(saved.scroll[0], saved.scroll[1]);
    this.emit("fullscreenchange", { fullscreen: false });
  }

  get canPictureInPicture(): boolean {
    const video = this.video as WebKitVideo;
    if (document.pictureInPictureEnabled && !video.disablePictureInPicture) return true;
    return typeof video.webkitSupportsPresentationMode === "function" && video.webkitSupportsPresentationMode("picture-in-picture");
  }

  get pictureInPicture(): boolean {
    return document.pictureInPictureElement === this.video || (this.video as WebKitVideo).webkitPresentationMode === "picture-in-picture";
  }

  async togglePictureInPicture(): Promise<void> {
    const video = this.video as WebKitVideo;
    if (document.pictureInPictureEnabled && !video.disablePictureInPicture) {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture().catch(() => {});
      else await video.requestPictureInPicture().catch(() => {});
      return;
    }
    if (video.webkitSetPresentationMode) video.webkitSetPresentationMode(this.pictureInPicture ? "inline" : "picture-in-picture");
  }

  // --- pistes audio -----------------------------------------------------------------------------

  get audioTracks(): AudioTrackInfo[] {
    const playback = this.playback;
    if (!playback) return [];
    const tracks = playback.audioTracks;
    const labels = audioLabels(tracks, this.locale, this.words);
    return tracks.map((track, i) => ({
      number: track.number,
      label: labels[i],
      language: track.language,
      channels: track.channels ?? null,
      isDefault: track.isDefault,
      playable: playback.canCarryAudio(track.number),
      dialogueCapable: playback.canShapeDialogue(track.number),
    }));
  }

  get currentAudioTrack(): number | null {
    return this.playback?.currentAudioTrack ?? null;
  }

  /** Une autre piste son : le moteur ne change jamais de piste dans un tampon vivant, il rouvre dessus à la même seconde. */
  async selectAudioTrack(number: number): Promise<void> {
    const { film, playback } = this;
    if (!film || !playback || number === playback.currentAudioTrack) return;
    if (!playback.canCarryAudio(number)) {
      if (this.options.relay?.fallback) film.giveUp("audio-unsupported", "piste son illisible ici", number);
      else this.emit("warning", { code: "audioTrackRefused" });
      return;
    }
    // « refused » a été expliqué par `onWarning` ; `null` : rien à faire.
    if (playback.requestAudioTrack(number) !== "rebuild") return;
    await this.open(playback.position, number, this.paused, "switching");
  }

  // --- voix claire ------------------------------------------------------------------------------

  get dialogue(): DialogueMode {
    return this.dialogueMode;
  }

  get dialogueCapable(): boolean {
    const { playback } = this;
    const track = playback?.currentAudioTrack;
    return !!playback && track !== null && track !== undefined && playback.canShapeDialogue(track);
  }

  /** Le moteur fixe ce réglage à l'ouverture : le changer rouvre à la même seconde. */
  async setDialogue(mode: DialogueMode): Promise<void> {
    if (mode === this.dialogueMode) return;
    this.dialogueMode = mode;
    writeSetting("dialogue", mode);
    this.emit("dialoguechange", { mode });
    const { playback } = this;
    if (!playback || !this.dialogueCapable) return;
    await this.open(playback.position, playback.currentAudioTrack ?? undefined, this.paused, "switching");
  }

  // --- sous-titres ------------------------------------------------------------------------------

  get subtitleTracks(): SubtitleTrackInfo[] {
    const playback = this.playback;
    const out: SubtitleTrackInfo[] = [];
    if (playback) {
      const text = playback.subtitleTracks;
      const image = playback.imageSubtitleTracks;
      const all: PlayerTrack[] = [...text, ...image];
      const imageNumbers = new Set(image.map((track) => track.number));
      const labels = subtitleLabels(all, this.locale, this.words, imageNumbers);
      all.forEach((track, i) => {
        out.push({
          id: track.number,
          kind: imageNumbers.has(track.number) ? "image" : "text",
          label: labels[i],
          language: track.language,
          forced: track.isForced,
          hearingImpaired: track.isHearingImpaired ?? false,
          styled: !!this.options.styledSubtitles && ASS_CODECS.has(track.codecId),
        });
      });
    }
    for (const external of this.externals.values()) out.push(external.info);
    return out;
  }

  get currentSubtitle(): number | null {
    return this.subtitle;
  }

  get subtitleLine(): SubtitleLine | null {
    return this.line;
  }

  selectSubtitle(id: number | null): void {
    this.subtitleChosen = true;
    this.subtitle = id;
    if (this.playback) this.applySubtitle(this.playback);
    this.emit("subtitlechange", { id });
  }

  /** Un fichier SRT ou WebVTT à côté du film. Rend son `id`, négatif. */
  async addSubtitles(external: ExternalSubtitle): Promise<number> {
    const id = this.nextExternalId--;
    const source = this.source;
    const track = await ExternalSubtitleTrack.load({ id, language: external.language ?? null, title: external.label ?? null, url: external.url }, this.lifetime.signal);
    if (source !== this.source) return id;
    const label = external.label ?? audioLabelFor(external.language ?? null, this.locale, this.words);
    this.externals.set(id, { track, info: { id, kind: "external", label, language: external.language ?? null, forced: false, hearingImpaired: false, styled: false } });
    this.emitTracks();
    return id;
  }

  get subtitleOffset(): number {
    return this.offset;
  }
  /** En secondes ; positif : plus tard. */
  set subtitleOffset(seconds: number) {
    this.offset = Math.round(clamp(seconds, SUBTITLE_OFFSET_RANGE) * 10) / 10;
    this.images.delay = this.offset;
    this.styled?.setOffset(this.offset);
    this.updateLine();
    this.emit("subtitlestyle", { size: this.size, offset: this.offset });
  }

  get subtitleSize(): number {
    return this.size;
  }
  set subtitleSize(factor: number) {
    this.size = clamp(factor, SUBTITLE_SIZE_RANGE);
    this.images.size = this.size;
    this.emit("subtitlestyle", { size: this.size, offset: this.offset });
  }

  /** La place prise en bas par l'interface : les sous-titres images remontent comme le texte. */
  setSubtitleMargin(bottomPx: number): void {
    this.images.margins = bottomPx > 0 ? { bottom: bottomPx } : {};
  }

  private restoreSubtitle(playback: RemuxPlayback): void {
    // À une réouverture, le choix du spectateur. À la première, la piste forcée de la langue entendue s'il y en a une : sans elle, un
    // panneau ou une réplique dans une autre langue passe sans traduction.
    if (!this.subtitleChosen) {
      const audio = playback.audioTracks.find((track) => track.number === playback.currentAudioTrack);
      const forced = playback.subtitleTracks.find((track) => track.isForced && (!audio?.language || track.language === audio.language));
      this.subtitle = forced?.number ?? null;
    }
    this.applySubtitle(playback);
  }

  private applySubtitle(playback: RemuxPlayback): void {
    const id = this.subtitle;
    const isImage = id !== null && playback.imageSubtitleTracks.some((track) => track.number === id);
    const isText = id !== null && playback.subtitleTracks.some((track) => track.number === id);
    playback.selectSubtitleTrack(isText ? id : null);
    this.images.select(isImage ? id : null);
    this.styledActive = false;
    if (this.styled) {
      const track = isText ? playback.subtitleTracks.find((t) => t.number === id) : undefined;
      const wanted = track && ASS_CODECS.has(track.codecId) ? track.number : null;
      const styled = this.styled;
      styled.select(wanted).then(
        () => {
          if (this.styled === styled && this.subtitle === id) {
            this.styledActive = wanted !== null;
            this.updateLine();
          }
        },
        () => {
          /* refusé : le texte simple reste */
        }
      );
    }
    this.updateLine();
  }

  private async attachStyled(playback: RemuxPlayback, generation: number): Promise<void> {
    const factory = this.options.styledSubtitles;
    if (!factory || !playback.subtitleTracks.some((track) => ASS_CODECS.has(track.codecId))) return;
    try {
      const renderer = await factory(playback, this.video);
      if (generation !== this.generation) return renderer.destroy();
      this.styled = renderer;
      renderer.setOffset(this.offset);
      // À côté de la vidéo, comme les sous-titres en images : le moteur ASS se place d'après `video.offsetLeft`/`offsetTop`, donc
      // dans le même parent positionné. Ajoutée au cadre, la couche tombait dans le DOM clair de <lumen-player>, qu'aucun
      // `<slot>` ne montre : canevas de 0 × 0, et le texte simple retiré quand même. Sous les commandes et les menus.
      this.video.after(renderer.element);
      this.applySubtitle(playback);
    } catch {
      /* pas de moteur stylé : le texte simple suffit */
    }
  }

  /** Lue à chaque image pendant la lecture : `timeupdate` ne vient que quatre fois par seconde, un quart de seconde de retard se voit. */
  private updateLine = (): void => {
    const playback = this.playback;
    const id = this.subtitle;
    let raw: string | null = null;
    // Le plein écran du système de l'iPhone ne montre que la vidéo : la piste stylée y passe en texte simple, par la piste
    // native (`mirrorNative`), le calque dessiné ne s'y voyant pas.
    const native = (this.video as WebKitVideo).webkitDisplayingFullscreen === true;
    if (playback && id !== null && (!this.styledActive || native)) {
      const now = this.video.currentTime - this.offset;
      const external = this.externals.get(id);
      raw = external ? external.track.textAt(now - playback.presentationDelay) : playback.subtitleAt(now);
    }
    if (!raw?.trim()) return this.setLine(null);
    const top = raw.startsWith("{\\an8}") || /^\{\\an[789]\}/.test(raw);
    this.setLine({ text: raw.replace(/^\{\\an\d\}/, "").replace(/\r\n?/g, "\n"), top });
  };

  private setLine(line: SubtitleLine | null): void {
    if (line?.text === this.line?.text && line?.top === this.line?.top) return;
    this.line = line;
    this.mirrorNative();
    this.emit("cue", { line });
  }

  private loopLine = (): void => {
    cancelAnimationFrame(this.lineFrame);
    this.updateLine();
    if (!this.video.paused && this.phase === "ready") this.lineFrame = requestAnimationFrame(this.loopLine);
  };

  /** Le plein écran de l'iPhone ne montre que la vidéo et ses `TextTrack` : la ligne y est recopiée, le temps de ce plein écran. */
  private mirrorNative(): void {
    const video = this.video as WebKitVideo;
    if (!video.webkitDisplayingFullscreen || typeof VTTCue === "undefined") return;
    this.nativeTrack ??= this.video.addTextTrack("subtitles", "Lumen", this.locale);
    this.nativeTrack.mode = "showing";
    if (this.nativeCue) this.nativeTrack.removeCue(this.nativeCue);
    this.nativeCue = null;
    if (!this.line) return;
    const now = this.video.currentTime;
    this.nativeCue = new VTTCue(now, now + 3600, this.line.text);
    if (this.line.top) this.nativeCue.line = 0;
    this.nativeTrack.addCue(this.nativeCue);
  }

  private removeNativeTrack(): void {
    if (this.nativeTrack) {
      if (this.nativeCue) this.nativeTrack.removeCue(this.nativeCue);
      this.nativeTrack.mode = "disabled";
    }
    this.nativeCue = null;
  }

  // --- « À l'écran » ----------------------------------------------------------------------------

  get onScreenPeople(): OnScreenPerson[] {
    return this.people;
  }

  get hasOnScreen(): boolean {
    return typeof this.options.onScreen === "function";
  }

  private askPeople(seconds: number, force = false): void {
    const source = this.options.onScreen;
    if (!source) return;
    const second = Math.floor(seconds);
    if (!force && second === this.peopleAsked) return;
    this.peopleAsked = second;
    this.peopleAbort?.abort();
    const abort = (this.peopleAbort = new AbortController());
    Promise.resolve()
      .then(() => source(seconds, abort.signal))
      .then(
        (people) => {
          if (abort.signal.aborted) return;
          const list = Array.isArray(people) ? people.filter((p) => p && typeof p.name === "string") : [];
          const same = list.length === this.people.length && list.every((p, i) => p.name === this.people[i].name && p.role === this.people[i].role);
          if (same) return;
          this.people = list;
          this.emit("onscreen", { people: list });
        },
        () => {
          /* la source de l'hôte a échoué : rien de neuf à montrer */
        }
      );
  }

  // --- reprise ----------------------------------------------------------------------------------

  private resumeStore(): ResumeStore | null {
    const resume = this.options.resume;
    return resume ? (resume.store ?? localResume) : null;
  }

  private resumeKey(): string {
    const resume = this.options.resume;
    return (resume && resume.key) || this.source?.src || "";
  }

  private saveResume(seconds: number): void {
    const store = this.resumeStore();
    if (!store || !this.source) return;
    if (resumeDecision(seconds, this.duration) === "keep") store.set(this.resumeKey(), seconds);
    else store.delete(this.resumeKey());
    this.resumeSaved = Date.now();
  }

  // --- événements -------------------------------------------------------------------------------

  private get locale(): string {
    return this.labelLocale ?? (typeof navigator === "undefined" ? "en" : navigator.language) ?? "en";
  }

  /** La langue et les mots des libellés de pistes ; les listes sont réémises (`tracks`). */
  setLabels(locale: string, words?: Partial<LabelWords>): void {
    this.labelLocale = locale;
    this.words = { ...DEFAULT_WORDS, ...words };
    if (this.playback) this.emitTracks();
  }

  /** Le contrôleur et l'élément s'écoutent ainsi ; `detail` porte ce que dit `PlayerEvents`. */
  on<K extends PlayerEventName>(name: K, listener: (detail: PlayerEvents[K]) => void, options?: AddEventListenerOptions): () => void {
    const handler = (event: Event) => listener((event as CustomEvent<PlayerEvents[K]>).detail);
    this.addEventListener(name, handler, options);
    return () => this.removeEventListener(name, handler, options);
  }

  private emit<K extends PlayerEventName>(name: K, detail: PlayerEvents[K]): void {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  private setPhase(phase: LumenPlayer["phase"]): void {
    this.phase = phase;
    if (phase !== "ready") this.waiting = false;
    this.emitState();
  }

  private emitState(): void {
    const state = this.state;
    if (state === this.lastState) return;
    const previous = this.lastState;
    this.lastState = state;
    this.emit("statechange", { state, previous });
  }

  private emitTracks(): void {
    this.emit("tracks", { audio: this.audioTracks, subtitles: this.subtitleTracks });
  }

  private listenToElement(): void {
    const { signal } = this.lifetime;
    const video = this.video;
    const on = (type: string, run: () => void, target: EventTarget = video) => target.addEventListener(type, run, { signal });
    on("play", () => {
      this.wantPaused = false;
      this.emitState();
      this.loopLine();
    });
    on("pause", () => {
      // Une pause que le spectateur n'a pas demandée (source perdue, erreur) ne doit pas rouvrir le film en pause.
      if (this.phase === "ready" && !video.error && !this.playback?.lost) this.wantPaused = true;
      this.emitState();
      if (this.playback) this.saveResume(this.playback.position);
    });
    on("playing", () => {
      this.waiting = false;
      this.emitState();
    });
    on("waiting", () => {
      this.waiting = true;
      this.emitState();
    });
    on("ended", () => {
      this.resumeStore()?.delete(this.resumeKey());
      this.emitState();
    });
    on("seeked", () => {
      this.updateLine();
      this.emitTime(true);
    });
    on("timeupdate", () => this.emitTime(false));
    // Une source rouverte en pause se pose à son point de départ sans `seeked` ni `timeupdate` sous WebKit : le temps
    // affiché restait à 0:00 jusqu'au geste suivant.
    on("loadeddata", () => this.emitTime(true));
    on("canplay", () => this.emitTime(true));
    on("durationchange", () => {
      if (Number.isFinite(video.duration) && video.duration > 0) this.knownDuration = video.duration;
      this.emit("durationchange", undefined);
    });
    on("progress", () => this.emit("progress", undefined));
    on("volumechange", () => {
      writeSetting("volume", String(video.volume));
      writeSetting("muted", video.muted ? "1" : "0");
      this.emit("volumechange", undefined);
    });
    on("ratechange", () => {
      // Le moteur remet la vitesse après une reconstruction de la source ; la nôtre reste celle que le spectateur a choisie.
      if (this.phase === "ready" && video.playbackRate !== this.rate && video.playbackRate > 0) this.rate = video.playbackRate;
      this.emit("ratechange", undefined);
    });
    on("enterpictureinpicture", () => this.emit("pipchange", { pictureInPicture: true }));
    on("leavepictureinpicture", () => this.emit("pipchange", { pictureInPicture: false }));
    on("webkitpresentationmodechanged", () => this.emit("pipchange", { pictureInPicture: this.pictureInPicture }));
    const fullscreen = () => this.emit("fullscreenchange", { fullscreen: this.fullscreen });
    on("fullscreenchange", fullscreen, document);
    on("webkitfullscreenchange", fullscreen, document);
    on("webkitbeginfullscreen", () => {
      this.updateLine();
      this.mirrorNative();
      fullscreen();
    });
    on("webkitendfullscreen", () => {
      this.removeNativeTrack();
      this.updateLine();
      fullscreen();
    });
    on(
      "pagehide",
      () => {
        if (this.playback) this.saveResume(this.playback.position);
      },
      window
    );
  }

  private emitTime(force: boolean): void {
    const now = performance.now();
    const position = this.position;
    if (this.playback && Date.now() - this.resumeSaved > RESUME_EVERY_MS && !this.video.paused) this.saveResume(position);
    this.askPeople(position);
    if (!force && now - this.lastTimeEvent < 200) {
      // Une dernière émission à la fin de la fenêtre : sans elle, la valeur finale d'une rafale se perdait (0:00 restait
      // affiché après une réouverture qui s'était posée à 9 s, la vidéo en pause n'émettant plus rien ensuite).
      this.timeTimer ??= setTimeout(() => {
        this.timeTimer = undefined;
        this.emitTime(true);
      }, 200 - (now - this.lastTimeEvent));
      return;
    }
    clearTimeout(this.timeTimer);
    this.timeTimer = undefined;
    this.lastTimeEvent = now;
    this.emit("timeupdate", { position, duration: this.duration });
    if (this.video.paused) this.updateLine();
  }
}

/** Le libellé d'un fichier externe sans titre : sa langue, comme une piste du fichier. */
function audioLabelFor(language: string | null, locale: string, words: LabelWords): string {
  return subtitleLabels([{ number: 0, codecId: "S_TEXT/UTF8", language, name: null, isDefault: false, isForced: false }], locale, words, new Set())[0];
}
