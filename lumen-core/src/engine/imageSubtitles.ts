/**
 * Les sous-titres en images d'un film, dessinés par-dessus la vidéo : PGS des Blu-ray, VobSub des DVD.
 *
 * Laterna fait ce travail dans un composant React ; ici, un objet que n'importe quelle page branche en une option. Le décodage
 * (`pgs/`) est le même. Il lit l'horloge du film lui-même, et rien de ce qui lui arrive n'atteint la lecture : une image illisible
 * est un sous-titre absent.
 */

import type { ByteSource } from "./byteSource";
import type { MatroskaFile, MediaSample } from "./matroska";
import { PgsBlocks } from "./pgs/blocks";
import type { SubtitleFrame } from "./pgs/decode";
import { groupPictures, placeGroup, type SubtitleGroup } from "./pgs/place";

/** Un bloc est en route : on regarde à nouveau vite, l'horloge d'un film en pause ne battant pas. */
const RETRY_MS = 120;
/** `timeupdate` bat toutes les 250 ms : un changement attendu avant le battement suivant a son propre réveil. */
const WAKE_WITHIN_S = 0.4;
/** Où la ligne repose : la même marge que les lignes de texte de Laterna. */
const REST = "max(12px, 6.5%)";

/** Ce que les commandes affichées occupent, en pixels depuis chaque bord de la vidéo. */
export interface ImageSubtitleMargins {
  top?: number;
  bottom?: number;
}

/** Ce qu'une lecture donne au calque, le temps qu'elle dure. */
export interface ImageSubtitleFilm {
  owner: object;
  file: MatroskaFile;
  source: ByteSource;
  /** Où en est le film, sur l'horloge du fichier. */
  fileSeconds: () => number;
}

/**
 * Un par film. Le donner à chaque ouverture de ce film (`imageSubtitles`), choisir une piste par `select`, et `destroy` à la fin.
 * Le calque se place juste après la vidéo, dans le même parent : c'est ce parent qu'il faut mettre en plein écran, pas la vidéo.
 */
export class ImageSubtitles {
  private readonly blocks = new PgsBlocks();
  private readonly layer: HTMLElement;
  private film: ImageSubtitleFilm | null = null;
  private track: number | null = null;
  private factor = 1;
  private lateBy = 0;
  private edges: ImageSubtitleMargins = {};

  private listening: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private looking = false;
  private again = false;
  /** Change avec la piste et la lecture : une recherche partie avant n'a plus rien à dire. */
  private turn = 0;
  private playheadUs = 0;
  /** L'image à l'écran (`ShownFrame.key`). */
  private key = -1;
  /** Où le calque est posé, et pour quoi : rien n'est réécrit tant que cela ne change pas. */
  private placed = "";
  private shown: { frame: SubtitleFrame; groups: { group: SubtitleGroup; canvas: HTMLCanvasElement }[] } | null = null;

  constructor(private readonly video: HTMLVideoElement) {
    this.layer = video.ownerDocument.createElement("div");
    this.layer.setAttribute("aria-hidden", "true");
    this.layer.dataset.lumenImageSubtitles = "";
    this.layer.style.cssText = "position:absolute;overflow:hidden;pointer-events:none";
  }

  /** La piste affichée : un numéro de `RemuxPlayback.imageSubtitleTracks`, ou `null`. */
  get selected(): number | null {
    return this.track;
  }

  /** Affiche cette piste, ou aucune. Rien n'est relu ni reconstruit ; le choix survit à une réouverture du film. */
  select(trackNumber: number | null): void {
    if (trackNumber === this.track) return;
    this.track = trackNumber;
    this.clear();
    if (trackNumber === null) return this.stopListening();
    this.listen();
    void this.look();
  }

  /** Un facteur : 1, la taille d'une ligne de texte ordinaire. La couleur, elle, est dans l'image. */
  set size(factor: number) {
    this.factor = factor;
    this.place();
  }
  get size(): number {
    return this.factor;
  }

  /** Le décalage réglé par le spectateur, en secondes : positif, les sous-titres viennent plus tard. */
  set delay(seconds: number) {
    this.lateBy = seconds;
    void this.look();
  }
  get delay(): number {
    return this.lateBy;
  }

  /** La place à laisser aux commandes tant qu'elles sont affichées ; `{}` quand elles s'en vont. */
  set margins(margins: ImageSubtitleMargins) {
    this.edges = margins;
    this.place();
  }
  get margins(): ImageSubtitleMargins {
    return this.edges;
  }

  destroy(): void {
    this.film = null;
    this.track = null;
    this.stopListening();
    this.clear();
  }

  // --- ce que le moteur appelle -----------------------------------------------------------------

  /** Un bloc vient de passer sous la lecture. @internal */
  readonly push = (sample: MediaSample): void => {
    // Copié : le bloc est une vue sur un morceau du fichier, qu'il garderait entier en mémoire.
    this.blocks.add({ ...sample, data: sample.data.slice() }, this.playheadUs, this.track);
  };

  /** Une lecture de ce film vient de s'ouvrir. @internal */
  attach(film: ImageSubtitleFilm): void {
    this.film = film;
    this.blocks.attach(film.file, film.source);
    this.clear();
    void this.look();
  }

  /** Elle se ferme. Une autre a pu prendre sa place entre-temps : celle-là reste. @internal */
  detach(owner: object): void {
    if (this.film?.owner !== owner) return;
    this.film = null;
    this.clear();
  }

  // --- l'image de l'instant ---------------------------------------------------------------------

  private listen(): void {
    if (this.listening) return;
    this.listening = new AbortController();
    const { signal } = this.listening;
    for (const event of ["timeupdate", "seeking", "seeked", "playing"]) this.video.addEventListener(event, () => void this.look(), { signal });
    // La définition de l'image décide de la place qu'elle prend.
    this.video.addEventListener("resize", () => this.place(), { signal });
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => this.place());
    observer.observe(this.video);
    signal.addEventListener("abort", () => observer.disconnect());
  }

  private stopListening(): void {
    this.listening?.abort();
    this.listening = null;
  }

  private clear(): void {
    this.turn += 1;
    clearTimeout(this.timer);
    this.show(-1, null);
  }

  private async look(): Promise<void> {
    // Une recherche à la fois ; un battement arrivé pendant qu'elle court en demande une de plus.
    if (this.looking) {
      this.again = true;
      return;
    }
    this.looking = true;
    try {
      do {
        this.again = false;
        await this.lookOnce();
      } while (this.again);
    } finally {
      this.looking = false;
    }
  }

  private async lookOnce(): Promise<void> {
    const { film, track, turn, video } = this;
    if (!film || track === null) return;
    clearTimeout(this.timer);
    try {
      const at = film.fileSeconds() - this.lateBy;
      this.playheadUs = Math.round(at * 1e6);
      const { shown, changesAt } = await this.blocks.at(track, this.playheadUs);
      if (turn !== this.turn) return;
      this.show(shown?.key ?? -1, shown?.frame ?? null);
      if (!shown) this.timer = setTimeout(() => void this.look(), RETRY_MS);
      else if (changesAt !== null && !video.paused) {
        const wait = changesAt / 1e6 - at;
        if (wait > 0 && wait < WAKE_WITHIN_S) this.timer = setTimeout(() => void this.look(), (wait / (video.playbackRate || 1)) * 1000 + 8);
      }
    } catch {
      // Un sous-titre illisible n'est jamais une panne de lecture.
      if (turn === this.turn) this.show(-1, null);
    }
  }

  // --- à l'écran --------------------------------------------------------------------------------

  private show(key: number, frame: SubtitleFrame | null): void {
    if (key === this.key) {
      // La vidéo a pu bouger dans la page sans changer de taille, ce que rien n'annonce.
      if (this.shown) this.place();
      return;
    }
    this.key = key;
    this.placed = "";
    this.shown = frame && frame.pictures.length > 0 ? { frame, groups: groupPictures(frame).map((group) => ({ group, canvas: this.paint(group) })) } : null;
    this.layer.replaceChildren(...(this.shown?.groups.map(({ canvas }) => canvas) ?? []));
    if (this.shown) this.place();
    else this.layer.remove();
  }

  /** Les images d'un bord, dans un seul canevas à leurs pixels d'origine ; le navigateur les met à l'échelle. */
  private paint(group: SubtitleGroup): HTMLCanvasElement {
    const canvas = this.video.ownerDocument.createElement("canvas");
    canvas.width = group.width;
    canvas.height = group.height;
    canvas.dataset.edge = group.edge;
    // Un canevas sans carte graphique : pour une image fixe elle n'apporte rien, et un canevas accéléré posé sur une vidéo faisait
    // lâcher le décodeur de WebKit sur une machine chargée (Playwright, 29/12/2026).
    const context = canvas.getContext("2d", { willReadFrequently: true });
    for (const picture of group.pictures) context?.putImageData(new ImageData(picture.rgba, picture.width, picture.height), picture.x - group.x, picture.y - group.y);
    return canvas;
  }

  private place(): void {
    if (!this.shown) return;
    const { video, layer, edges } = this;
    if (video.nextSibling !== layer) video.after(layer);
    const zone = { width: video.clientWidth, height: video.clientHeight };
    // Demandé quatre fois par seconde : réécrire les mêmes styles ferait recomposer l'image du film pour rien.
    const placed = [video.offsetLeft, video.offsetTop, zone.width, zone.height, video.videoWidth, video.videoHeight, this.factor, edges.top, edges.bottom].join();
    if (placed === this.placed) return;
    this.placed = placed;
    Object.assign(layer.style, {
      left: `${video.offsetLeft + video.clientLeft}px`,
      top: `${video.offsetTop + video.clientTop}px`,
      width: `${zone.width}px`,
      height: `${zone.height}px`,
    });
    for (const { group, canvas } of this.shown.groups) {
      const at = placeGroup(group, this.shown.frame, zone, { width: video.videoWidth, height: video.videoHeight }, this.factor);
      canvas.style.cssText = `position:absolute;display:block;left:${at.left}px;width:${at.width}px;height:${at.height}px;max-width:none`;
      if (at.top !== null) canvas.style.top = `${at.top}px`;
      else {
        const edge = group.edge === "top" ? "top" : "bottom";
        canvas.style[edge] = `max(${edges[edge] ?? 0}px, calc(${REST} + env(safe-area-inset-${edge}, 0px)))`;
      }
    }
  }
}
