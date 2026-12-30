// `@lk59/lumen-core/ass` : les sous-titres ASS/SSA dessinés comme leur auteur les a faits — polices, couleurs, positions,
// karaoké, panneaux — par libass (WebAssembly) dans un worker. Une option : rien de ceci n'est chargé tant que l'hôte
// n'importe pas cette entrée, et le module WebAssembly (577 Ko compressés) ne l'est qu'au premier `select` d'une piste
// ASS. Sans elle, le moteur garde le texte seul (`subtitleAt`), comme avant.
//
// Le contrat (`StyledSubtitleRenderer`) est celui que le lecteur graphique accepte en option (`styledSubtitles`). Tout
// refus est une promesse rejetée avec un code (`StyledSubtitleError.code`) : l'hôte garde alors le texte simple.
//
// Aucune adresse tierce : le worker, la glue, le module et la police de repli se servent du dossier de ce fichier
// (`assetBase` pour un autre), et les polices manquantes ne sont cherchées nulle part — la police de repli les remplace.

import type { AttachedFont, AttachedFontLimits } from "../engine/attachedFonts";
import type { StyledBlock, StyledSubtitleFeed } from "../engine/styledSubtitles";
import type { Chunk, FromWorker, ToWorker } from "./protocol";

export type { StyledBlock, StyledSubtitleFeed, StyledEvent } from "../engine/styledSubtitles";
export { parseStyledBlock } from "../engine/styledStore";
export type { AttachedFont, AttachedFontLimits } from "../engine/attachedFonts";

/** Le contrat entre le lecteur graphique et ce module (voir COMMUN.md, « Contrat entre lecteur et sous-titres ASS »). */
export interface StyledSubtitleRenderer {
  /** L'élément à poser par-dessus la vidéo ; il suit sa taille et son cadrage. */
  readonly element: HTMLElement;
  /** Affiche cette piste, ou rien. Rejette si elle ne peut pas être dessinée : l'hôte garde alors le texte simple. */
  select(track: number | null): Promise<void>;
  /** Décalage choisi par le spectateur, en secondes : positif, les sous-titres viennent plus tard. */
  setOffset(seconds: number): void;
  destroy(): void;
}
export type StyledSubtitleFactory = (playback: unknown, video: HTMLVideoElement) => Promise<StyledSubtitleRenderer>;

export type StyledSubtitleErrorCode =
  /** Ce navigateur n'a pas ce qu'il faut : Worker, OffscreenCanvas transférable, WebAssembly. Garder le texte. */
  | "styled-unsupported"
  /** Cette piste n'est pas en ASS/SSA, ou son en-tête est vide ou démesuré. Garder le texte. */
  | "styled-not-ass"
  /** Le worker ou le module n'ont pas pu se charger (réseau, politique de sécurité de la page, fichier absent). */
  | "styled-load-failed"
  /** libass refuse l'en-tête de la piste : elle est abîmée. Garder le texte. */
  | "styled-invalid-track"
  /** La mémoire manque (appareil trop petit, ou tas WebAssembly qui n'a pas pu grandir). Garder le texte. */
  | "styled-out-of-memory"
  /** Le fichier à part n'a pas pu être lu (réseau, taille au-delà de la borne). */
  | "styled-external-failed"
  /** Le dessin a échoué en cours de route : la piste est abandonnée, `onFailure` est appelé. */
  | "styled-render-failed"
  /** Le moteur a été détruit, ou la lecture ne vient pas de ce moteur. */
  | "styled-destroyed";

export class StyledSubtitleError extends Error {
  constructor(
    readonly code: StyledSubtitleErrorCode,
    message: string
  ) {
    super(message);
    this.name = "StyledSubtitleError";
  }
}

/** Le code d'un refus de ce module, ou `null` pour une autre erreur. */
export const styledErrorCode = (error: unknown): StyledSubtitleErrorCode | null => (error instanceof StyledSubtitleError ? error.code : null);

/** Un fichier .ass à côté du film. `id` négatif, comme `ExternalSubtitleSource` : jamais confondu avec une piste du conteneur. */
export interface StyledExternalSource {
  id: number;
  /** Lu entier avec `requestHeaders`. */
  url?: string;
  /** Ou le texte lui-même, déjà en main. */
  text?: string;
  /**
   * Ses polices, en octets ou par adresse (lues avec `requestHeaders`, 24 Mio chacune au plus) : un fichier à part n'a
   * pas de pièces jointes, et sans elles tout s'écrit dans la police de repli. Jellyfin sert celles du film à côté.
   */
  fonts?: (Uint8Array | string)[];
}

export interface StyledSubtitleOptions {
  /** Le dossier qui sert `lumen-ass-worker.js`, `jassub-worker.js`, `jassub-worker.wasm`, `lumen-ass-font.woff2`. Défaut : celui de ce module. */
  assetBase?: string | URL;
  /** Les fichiers .ass à part, sélectionnés par leur `id`. */
  external?: StyledExternalSource[];
  /** Les en-têtes des requêtes des fichiers à part (le jeton, d'ordinaire). */
  requestHeaders?: () => Record<string, string>;
  /** Les bornes des polices jointes au film ; défaut `DEFAULT_FONT_LIMITS` (64 polices, 24 Mio chacune, 80 Mio en tout). */
  fontLimits?: Partial<AttachedFontLimits>;
  /** Hauteur du rendu en pixels de l'appareil, au plus (défaut 2160) : au-delà, le canevas est agrandi par le navigateur. */
  maxRenderHeight?: number;
  /** Dessiner sans WebGL. Défaut : WebGL hors WebKit, canevas 2D sur WebKit (voir `useWebGL`). */
  canvas2d?: boolean;
  /** Le dessin a échoué après un `select` réussi : la piste est retirée, l'hôte repasse au texte. */
  onFailure?: (error: StyledSubtitleError) => void;
}

/** Un fichier .ass à part, au plus : un karaoké d'un film entier pèse quelques mégaoctets. */
const MAX_EXTERNAL_BYTES = 32 << 20;
/** Une police d'un fichier à part, au plus : la borne d'une police jointe (`DEFAULT_FONT_LIMITS.maxFontBytes`). */
const MAX_EXTERNAL_FONT_BYTES = 24 << 20;
/** Événements tenus par libass, au plus, avant de repartir des seuls blocs que la lecture garde autour de la tête. */
const MAX_LIBASS_EVENTS = 50_000;
/** La durée d'un bloc qui n'en dit pas, comme les répliques texte (`SUBTITLE_FALLBACK_SECONDS`, remuxer.ts). */
const FALLBACK_DURATION_MS = 3000;
/** Le nom de famille de la police de repli (Liberation Sans 2, OFL-1.1), celui que libass prend quand une police manque. */
const FALLBACK_FAMILY = "liberation sans";

/**
 * Les fichiers servis à côté de ce module, sous la forme `new URL("./x", import.meta.url)` écrite en toutes lettres : la
 * construction vérifie que chacun existe dans `dist/`, et un bundler qui reprend ce module les reconnaît et les copie.
 */
const ASSETS = {
  "lumen-ass-worker.js": () => new URL("./lumen-ass-worker.js", import.meta.url).href,
  "jassub-worker.js": () => new URL("./jassub-worker.js", import.meta.url).href,
  "jassub-worker.wasm": () => new URL("./jassub-worker.wasm", import.meta.url).href,
  "lumen-ass-font.woff2": () => new URL("./lumen-ass-font.woff2", import.meta.url).href,
};

/** Le module compilé, gardé pour la page : la lecture reconstruite (changement de piste son) ne le recompile pas. */
let compiledModule: WebAssembly.Module | null = null;
/** La police de repli, téléchargée une fois pour la page. */
let fallbackFont: Promise<Uint8Array> | null = null;

/**
 * WebKit : un canevas accéléré posé sur une vidéo faisait lâcher son décodeur sur une machine chargée (Playwright,
 * 29/12/2026, voir imageSubtitles.ts). Le dessin y passe donc par le canevas 2D, que le worker fait aussi bien pour des
 * sous-titres ; ailleurs WebGL, plus rapide sur un karaoké chargé.
 */
const onWebKit = (): boolean => /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium|Edg|Firefox/.test(navigator.userAgent);
const useWebGL = (): boolean => !onWebKit();

/**
 * WebKit : le worker envoie chaque image au lieu de dessiner dans le canevas de la page (voir `frame` dans protocol.ts).
 * Ailleurs aussi quand le canevas ne se transfère pas.
 */
const sendsFrames = (): boolean => onWebKit() || !("transferControlToOffscreen" in HTMLCanvasElement.prototype);

/** Ce dont ce module a besoin du navigateur : demandé, jamais déduit d'un nom (sauf le chemin de WebKit, voir `sendsFrames`). */
function missingSupport(): string | null {
  if (typeof Worker === "undefined") return "Worker";
  if (typeof WebAssembly === "undefined") return "WebAssembly";
  if (typeof OffscreenCanvas === "undefined") return "OffscreenCanvas";
  if (!sendsFrames() && "transferControlToOffscreen" in HTMLCanvasElement.prototype) return null;
  if (!("transferToImageBitmap" in OffscreenCanvas.prototype) || typeof ImageBitmapRenderingContext === "undefined") return "ImageBitmapRenderingContext";
  return null;
}

/** La lecture du moteur, telle que ce module s'en sert : `RemuxPlayback`, lu sans l'importer (cette entrée reste à part). */
interface PlaybackLike {
  styledSubtitles(track: number): Promise<StyledSubtitleFeed | null>;
  readonly presentationDelay: number;
}
const isPlayback = (value: unknown): value is PlaybackLike => typeof (value as PlaybackLike | null)?.styledSubtitles === "function";

/** Une fabrique avec ses réglages. `createStyledSubtitles` est celle des réglages par défaut. */
export function styledSubtitles(options: StyledSubtitleOptions = {}): StyledSubtitleFactory {
  return async (playback, video) => {
    if (!isPlayback(playback)) throw new StyledSubtitleError("styled-destroyed", "cette lecture ne vient pas du moteur Lumen");
    const missing = missingSupport();
    if (missing) throw new StyledSubtitleError("styled-unsupported", `ce navigateur n'a pas ${missing}`);
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (memory !== undefined && memory < 1) throw new StyledSubtitleError("styled-out-of-memory", `appareil à ${memory} Go de mémoire`);
    return new LibassRenderer(playback, video, options);
  };
}
export const createStyledSubtitles: StyledSubtitleFactory = styledSubtitles();

class LibassRenderer implements StyledSubtitleRenderer {
  readonly element: HTMLDivElement;
  private canvas: HTMLCanvasElement;
  /** Le contexte qui pose les images du worker (voir `frame` dans protocol.ts). */
  private output: ImageBitmapRenderingContext | null = null;
  private readonly base: URL | null;
  private worker: Worker | null = null;
  private starting: Promise<void> | null = null;
  private fontsSent: Promise<void> | null = null;
  private readonly waiting = new Map<string, (message: FromWorker) => void>();
  /** Le numéro du dernier `select` : un choix dépassé par un autre ne touche plus à rien. */
  private turn = 0;
  private track: number | null = null;
  private feed: StyledSubtitleFeed | null = null;
  private unlisten: (() => void) | null = null;
  /** Les blocs déjà donnés à libass pour la piste affichée : une relecture du film les redonne. */
  private sent = new Set<string>();
  private offset = 0;
  private destroyed = false;
  private readonly listening = new AbortController();
  private resizeObserver: ResizeObserver | null = null;
  private frameRequest = 0;
  private animationRequest = 0;
  // Le dessin : un seul en cours ; l'instant demandé pendant ce temps remplace le précédent.
  private busy = false;
  private pending: { seconds: number; force: boolean } | null = null;
  private renderId = 0;
  private lastMediaTime = 0;
  private placed = "";
  private renders = 0;
  private renderTotalMs = 0;
  private libassTotalMs = 0;

  constructor(
    private readonly playback: PlaybackLike,
    private readonly video: HTMLVideoElement,
    private readonly options: StyledSubtitleOptions
  ) {
    const document = video.ownerDocument;
    this.base = options.assetBase === undefined ? null : new URL(options.assetBase, location.href);
    if (this.base && !this.base.pathname.endsWith("/")) this.base.pathname += "/";
    this.element = document.createElement("div");
    this.element.setAttribute("aria-hidden", "true");
    this.element.dataset.lumenStyledSubtitles = "";
    this.element.style.cssText = "position:absolute;overflow:hidden;pointer-events:none;display:none";
    this.canvas = document.createElement("canvas");
    this.canvas.style.cssText = "position:absolute;display:block;max-width:none;pointer-events:none";
    this.element.append(this.canvas);
  }

  async select(track: number | null): Promise<void> {
    if (this.destroyed) throw new StyledSubtitleError("styled-destroyed", "moteur de sous-titres détruit");
    const turn = ++this.turn;
    this.leaveTrack();
    if (track === null) return;
    const external = track < 0 ? this.options.external?.find((source) => source.id === track) : undefined;
    const feed = track > 0 ? await this.playback.styledSubtitles(track).catch(() => null) : null;
    if (turn !== this.turn || this.destroyed) return;
    if (!external && !feed) throw new StyledSubtitleError("styled-not-ass", `la piste ${track} n'est pas en ASS/SSA`);
    // Le fichier à part se lit avant tout : introuvable, il est refusé sans que le module WebAssembly soit téléchargé.
    const text = feed ? feed.header : await this.externalText(external!);
    if (turn !== this.turn || this.destroyed) return;
    await this.start();
    await (feed ? this.sendFontsOf(feed) : this.sendFonts(await this.externalFonts(external?.fonts ?? [])));
    if (turn !== this.turn || this.destroyed) return;
    const answer = await this.ask("track", { type: "track", content: text });
    if (turn !== this.turn || this.destroyed) return;
    if (answer.type !== "track" || !answer.ok) {
      this.send({ type: "drop" });
      throw new StyledSubtitleError("styled-invalid-track", `libass refuse l'en-tête de la piste ${track}`);
    }
    this.track = track;
    this.feed = feed;
    this.sent.clear();
    // Le canevas prend sa taille avant le premier rendu : rendu à la taille par défaut (300×150), il était perdu.
    this.show();
    if (feed) {
      this.unlisten = feed.listen((blocks) => this.give(blocks));
      this.give(feed.blocks());
    }
  }

  setOffset(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.offset = seconds;
    this.paint(true);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.turn++;
    this.leaveTrack();
    this.listening.abort();
    this.worker?.terminate();
    this.worker = null;
    for (const resolve of this.waiting.values()) resolve({ type: "failed", code: "load", message: "détruit" });
    this.waiting.clear();
    this.element.remove();
  }

  // --- le worker ------------------------------------------------------------------------------

  private start(): Promise<void> {
    this.starting ??= this.boot().catch((error) => {
      this.starting = null;
      this.worker?.terminate();
      this.worker = null;
      throw error;
    });
    return this.starting;
  }

  private async boot(): Promise<void> {
    const url = (name: keyof typeof ASSETS) => (this.base ? new URL(name, this.base).href : ASSETS[name]());
    fallbackFont ??= fetch(url("lumen-ass-font.woff2"))
      .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(`police de repli : HTTP ${response.status}`))))
      .then((buffer) => new Uint8Array(buffer));
    fallbackFont.catch(() => (fallbackFont = null));
    let worker: Worker;
    try {
      worker = new Worker(url("lumen-ass-worker.js"), { type: "module", name: "lumen-ass" });
    } catch (error) {
      throw new StyledSubtitleError("styled-load-failed", `worker refusé : ${String(error)}`);
    }
    this.worker = worker;
    worker.onmessage = (event: MessageEvent<FromWorker>) => this.receive(event.data);
    worker.onerror = (event) => {
      event.preventDefault();
      this.receive({ type: "failed", code: "load", message: event.message || "le worker n'a pas démarré" });
    };
    let font: Uint8Array;
    try {
      font = await fallbackFont;
    } catch (error) {
      throw new StyledSubtitleError("styled-load-failed", String(error));
    }
    if (this.destroyed) throw new StyledSubtitleError("styled-destroyed", "moteur de sous-titres détruit");
    // Un canevas qui a donné un contexte ne se transfère plus, et inversement : l'un ou l'autre, une fois par worker.
    const offscreen = sendsFrames() ? undefined : this.canvas.transferControlToOffscreen();
    if (!offscreen) this.output = this.canvas.getContext("bitmaprenderer");
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? Infinity;
    const init: ToWorker = {
      type: "init",
      glueUrl: url("jassub-worker.js"),
      wasmUrl: url("jassub-worker.wasm"),
      module: compiledModule,
      canvas: offscreen,
      fallbackFont: { family: FALLBACK_FAMILY, data: font.slice() },
      // Les plafonds de JASSUB pour un appareil à 2 Go ou moins, et au-delà.
      glyphLimit: memory <= 2 ? 1000 : 3000,
      bitmapLimitMiB: memory <= 2 ? 32 : 128,
      canvas2d: this.options.canvas2d ?? !useWebGL(),
    };
    const ready = this.wait("ready");
    try {
      worker.postMessage(init, offscreen ? [offscreen] : []);
    } catch {
      // Un navigateur qui ne transmet pas un module compilé : le worker le recompile lui-même.
      worker.postMessage({ ...init, module: null }, offscreen ? [offscreen] : []);
    }
    const answer = await ready;
    if (answer.type !== "ready") {
      throw new StyledSubtitleError(answer.type === "failed" && answer.code === "memory" ? "styled-out-of-memory" : "styled-load-failed", answer.type === "failed" ? answer.message : "worker muet");
    }
    if (answer.module) compiledModule = answer.module;
    this.element.dataset.renderer = answer.renderer;
    this.follow();
  }

  private send(message: ToWorker, transfer: Transferable[] = []): void {
    this.worker?.postMessage(message, transfer);
  }

  private wait(type: FromWorker["type"]): Promise<FromWorker> {
    return new Promise((resolve) => this.waiting.set(type, resolve));
  }

  private ask(type: FromWorker["type"], message: ToWorker): Promise<FromWorker> {
    const answer = this.wait(type);
    this.send(message);
    return answer;
  }

  private receive(message: FromWorker): void {
    if (message.type === "frame") return this.output?.transferFromImageBitmap(message.bitmap);
    if (message.type === "rendered") return this.rendered(message);
    if (message.type === "failed") {
      // Une attente en cours (démarrage, piste) reçoit l'échec ; sinon c'est le dessin qui a lâché.
      const pending = [...this.waiting.values()];
      this.waiting.clear();
      if (pending.length > 0) return pending.forEach((resolve) => resolve(message));
      return this.fail(new StyledSubtitleError(message.code === "memory" ? "styled-out-of-memory" : "styled-render-failed", message.message));
    }
    const resolve = this.waiting.get(message.type);
    this.waiting.delete(message.type);
    resolve?.(message);
  }

  /** L'échec en cours de route : la piste est retirée, le worker aussi (son état n'est plus sûr), l'hôte est prévenu. */
  private fail(error: StyledSubtitleError): void {
    if (this.destroyed) return;
    this.turn++;
    this.leaveTrack();
    this.worker?.terminate();
    this.worker = null;
    this.starting = null;
    this.fontsSent = null;
    // Le canevas a été transféré au worker disparu, ou a donné son contexte : un neuf pour un prochain `select`.
    this.busy = false;
    this.pending = null;
    this.output = null;
    const canvas = this.canvas.cloneNode() as HTMLCanvasElement;
    this.canvas.replaceWith(canvas);
    this.canvas = canvas;
    this.options.onFailure?.(error);
  }

  // --- les polices et les blocs ---------------------------------------------------------------

  /** Les polices jointes au film, lues une fois par lecture et données à libass, qui les garde pour toutes les pistes. */
  private sendFontsOf(feed: StyledSubtitleFeed): Promise<void> {
    this.fontsSent ??= feed.fonts(this.options.fontLimits).then(
      (fonts) => this.sendFonts(fonts),
      // Une police illisible ou un réseau coupé : la police de repli dessine, rien ne casse.
      () => undefined
    );
    return this.fontsSent;
  }

  private async sendFonts(fonts: readonly (AttachedFont | Uint8Array)[]): Promise<void> {
    if (fonts.length === 0) return;
    const list = fonts.map((font, i) => (font instanceof Uint8Array ? { name: `font-${i}`, data: font.slice() } : { name: font.name || `font-${i}`, data: font.data }));
    await this.ask("fonts", { type: "fonts", fonts: list });
  }

  /** Les polices d'un fichier à part ; une adresse qui ne répond pas est sautée (la police de repli dessine). */
  private async externalFonts(fonts: readonly (Uint8Array | string)[]): Promise<Uint8Array[]> {
    const loaded = await Promise.all(
      fonts.map(async (font) => {
        if (typeof font !== "string") return font;
        const response = await fetch(font, { headers: this.options.requestHeaders?.() ?? {}, credentials: "same-origin" }).catch(() => null);
        if (!response?.ok || Number(response.headers.get("content-length") ?? 0) > MAX_EXTERNAL_FONT_BYTES) return null;
        const bytes = new Uint8Array(await response.arrayBuffer());
        return bytes.length <= MAX_EXTERNAL_FONT_BYTES ? bytes : null;
      })
    );
    return loaded.filter((font): font is Uint8Array => font !== null);
  }

  private async externalText(source: StyledExternalSource): Promise<string> {
    if (source.text !== undefined) {
      if (source.text.length > MAX_EXTERNAL_BYTES) throw new StyledSubtitleError("styled-external-failed", "fichier ASS trop gros");
      return source.text;
    }
    if (!source.url) throw new StyledSubtitleError("styled-external-failed", "fichier ASS sans adresse ni texte");
    const response = await fetch(source.url, { headers: this.options.requestHeaders?.() ?? {}, credentials: "same-origin" }).catch((error) => {
      throw new StyledSubtitleError("styled-external-failed", String(error));
    });
    if (!response.ok) throw new StyledSubtitleError("styled-external-failed", `HTTP ${response.status}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_EXTERNAL_BYTES) throw new StyledSubtitleError("styled-external-failed", "fichier ASS trop gros");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > MAX_EXTERNAL_BYTES) throw new StyledSubtitleError("styled-external-failed", "fichier ASS trop gros");
    return new TextDecoder().decode(bytes);
  }

  private give(blocks: readonly StyledBlock[]): void {
    if (this.track === null || !this.worker) return;
    const chunks: Chunk[] = [];
    for (const block of blocks) {
      const key = `${block.startMs}:${block.data.slice(0, block.data.indexOf(","))}`;
      if (this.sent.has(key)) continue;
      this.sent.add(key);
      chunks.push([block.data, block.startMs, block.durationMs ?? FALLBACK_DURATION_MS]);
    }
    if (chunks.length === 0) return;
    // Une piste qui a fini par tout accumuler (un très long karaoké, des sauts partout) : libass repart des seuls blocs que
    // la lecture garde autour de la tête de lecture, que la suite du film complétera.
    if (this.sent.size > MAX_LIBASS_EVENTS && this.feed) {
      this.sent.clear();
      const header = this.feed.header;
      this.send({ type: "track", content: header });
      return this.give(this.feed.blocks());
    }
    this.send({ type: "chunks", chunks });
    // Un bloc qui commence à l'instant affiché, film en pause : il doit paraître sans attendre l'image suivante.
    if (this.video.paused) this.paint(true);
  }

  private leaveTrack(): void {
    this.unlisten?.();
    this.unlisten = null;
    if (this.track !== null) this.send({ type: "drop" });
    this.track = null;
    this.feed = null;
    this.sent.clear();
    this.element.style.display = "none";
  }

  // --- l'horloge et la place ------------------------------------------------------------------

  /** Suivre les images de la vidéo (`requestVideoFrameCallback`), sa taille, sa place et son espace colorimétrique. */
  private follow(): void {
    const { signal } = this.listening;
    const video = this.video;
    // Déclarés facultatifs par les types du moteur (src/types) : Firefox ne les a que depuis la version 132.
    const frames = video as HTMLVideoElement & { requestVideoFrameCallback(callback: VideoFrameRequestCallback): number; cancelVideoFrameCallback(handle: number): void };
    if (typeof video.requestVideoFrameCallback === "function") {
      const onFrame = (_now: number, frame: VideoFrameCallbackMetadata) => {
        if (signal.aborted) return;
        this.frameRequest = frames.requestVideoFrameCallback(onFrame);
        this.lastMediaTime = frame.mediaTime;
        this.paint(false, frame.mediaTime);
      };
      this.frameRequest = frames.requestVideoFrameCallback(onFrame);
      signal.addEventListener("abort", () => frames.cancelVideoFrameCallback(this.frameRequest));
    } else {
      // Sans rappel par image, l'horloge de l'élément à chaque rafraîchissement de l'écran, tant que le film avance.
      const tick = () => {
        if (signal.aborted) return;
        this.animationRequest = requestAnimationFrame(tick);
        if (!video.paused) this.paint(false);
      };
      this.animationRequest = requestAnimationFrame(tick);
      signal.addEventListener("abort", () => cancelAnimationFrame(this.animationRequest));
    }
    // Une image posée sans être jouée (saut film en pause) ne passe pas toujours par le rappel : Firefox ne le fait qu'à la lecture.
    for (const type of ["seeked", "pause", "loadeddata"]) video.addEventListener(type, () => this.paint(true), { signal });
    video.addEventListener("resize", () => this.place(), { signal });
    video.addEventListener("loadedmetadata", () => this.readColorSpace(), { signal });
    video.ownerDocument.addEventListener("fullscreenchange", () => this.place(), { signal });
    video.ownerDocument.defaultView?.addEventListener("resize", () => this.place(), { signal });
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => this.place());
      this.resizeObserver.observe(video);
      signal.addEventListener("abort", () => this.resizeObserver?.disconnect());
    }
    this.readColorSpace();
  }

  /** La matrice de la vidéo, pour corriger une piste écrite pour une autre (voir `applyColorConversion` du worker). */
  private readColorSpace(): void {
    if (typeof VideoFrame === "undefined" || this.video.readyState < 2) return;
    try {
      const frame = new VideoFrame(this.video);
      const { matrix, fullRange } = frame.colorSpace;
      frame.close();
      this.send({ type: "colorspace", matrix: matrix ?? null, fullRange: fullRange ?? null });
    } catch {
      // Une source que le navigateur ne laisse pas lire : pas de correction, les couleurs de la piste telles quelles.
    }
  }

  private show(): void {
    if (!this.element.isConnected) this.video.after(this.element);
    this.element.style.display = "";
    this.placed = "";
    this.place();
    this.paint(true);
  }

  /**
   * L'élément couvre la boîte de la vidéo ; le canevas, l'image elle-même selon `object-fit` (bandes noires comprises
   * hors du canevas, image recadrée par `cover` débordant de l'élément qui la coupe). Sa définition est celle de l'écran
   * (pixels de l'appareil), bornée en hauteur ; la taille de stockage donnée à libass est celle de la vidéo, ce qui met
   * les bords et le flou à la même échelle que ffmpeg.
   */
  private place(): void {
    if (this.track === null || !this.worker) return;
    const { video, element, canvas } = this;
    const width = video.clientWidth;
    const height = video.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    const fit = getComputedStyle(video).objectFit;
    const key = [video.offsetLeft, video.offsetTop, width, height, video.videoWidth, video.videoHeight, ratio, fit].join();
    if (key === this.placed) return;
    this.placed = key;
    Object.assign(element.style, { left: `${video.offsetLeft + video.clientLeft}px`, top: `${video.offsetTop + video.clientTop}px`, width: `${width}px`, height: `${height}px` });
    const box = pictureBox(fit, width, height, video.videoWidth, video.videoHeight);
    Object.assign(canvas.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
    let renderHeight = box.height * ratio;
    const cap = this.options.maxRenderHeight ?? 2160;
    if (cap > 0 && renderHeight > cap) renderHeight = cap;
    const renderWidth = box.height > 0 ? (box.width * renderHeight) / box.height : 0;
    this.send({ type: "resize", width: Math.max(1, Math.round(renderWidth)), height: Math.max(1, Math.round(renderHeight)), videoWidth: video.videoWidth, videoHeight: video.videoHeight });
    this.paint(true);
  }

  /** L'instant ASS de l'image affichée : l'horloge de l'élément moins le décalage de présentation, moins celui du spectateur. */
  private assSeconds(mediaTime: number): number {
    return mediaTime - this.playback.presentationDelay - this.offset;
  }

  private paint(force: boolean, mediaTime?: number): void {
    if (this.track === null || !this.worker) return;
    // Hors rappel par image, l'élément en pause ou au saut donne son horloge exacte.
    const time = mediaTime ?? (this.video.paused || this.lastMediaTime === 0 ? this.video.currentTime : this.lastMediaTime);
    const seconds = this.assSeconds(time);
    if (this.busy) {
      this.pending = { seconds, force: force || (this.pending?.force ?? false) };
      return;
    }
    this.busy = true;
    this.send({ type: "render", id: ++this.renderId, seconds, force });
  }

  private rendered(message: Extract<FromWorker, { type: "rendered" }>): void {
    this.busy = false;
    // Lu par les bancs : l'instant dessiné et ce qu'il a coûté.
    this.element.dataset.renderedAt = message.seconds.toFixed(3);
    this.element.dataset.renderMs = message.ms.toFixed(2);
    this.element.dataset.heapBytes = String(message.heapBytes);
    this.renders++;
    this.renderTotalMs += message.ms;
    this.libassTotalMs += message.libassMs;
    this.element.dataset.libassTotalMs = this.libassTotalMs.toFixed(1);
    this.element.dataset.renders = String(this.renders);
    this.element.dataset.renderTotalMs = this.renderTotalMs.toFixed(1);
    this.element.dataset.events = String(message.events);
    if (message.changed) this.element.dataset.images = String(message.images);
    const next = this.pending;
    this.pending = null;
    if (next && this.worker && this.track !== null) {
      this.busy = true;
      this.send({ type: "render", id: ++this.renderId, seconds: next.seconds, force: next.force });
    }
  }
}

/** Où l'image tombe dans la boîte de l'élément, selon `object-fit` (le défaut d'une vidéo est `contain`). */
export function pictureBox(fit: string, width: number, height: number, videoWidth: number, videoHeight: number): { x: number; y: number; width: number; height: number } {
  if (!videoWidth || !videoHeight || !width || !height || fit === "fill") return { x: 0, y: 0, width, height };
  const scaleContain = Math.min(width / videoWidth, height / videoHeight);
  let scale = fit === "cover" ? Math.max(width / videoWidth, height / videoHeight) : fit === "none" ? 1 : fit === "scale-down" ? Math.min(1, scaleContain) : scaleContain;
  if (!Number.isFinite(scale) || scale <= 0) scale = scaleContain;
  const w = videoWidth * scale;
  const h = videoHeight * scale;
  return { x: (width - w) / 2, y: (height - h) / 2, width: w, height: h };
}
