import { readInit, segmentIndexAt } from "./lightSegments";
import type { LightSession } from "./lightSession";
import type { SourceEnds, SourceJoin } from "./mseJoin";
import { ReadAbandoned, type NetworkWindow } from "./byteSource";
import { diagArrivedAt } from "./playbackDiagnosis";
import type { Remuxer, RemuxDiagnostics, RemuxPlan, RemuxSegment } from "./remuxer";
import type { SegmentReader } from "./segmentReader";
import { trace } from "./trace";

/**
 * Deux sources pour un seul lecteur : le fichier, et une version allégée de Jellyfin tirée segment
 * par segment. `MseSource` ne voit qu'un lecteur de morceaux ; sauts, coupures, budget et reprises restent les siens.
 *
 * Changer de source se fait en deux temps : préparer sans rien toucher — un segment allégé chargé d'avance, ou
 * quelques secondes de l'original lues à côté (`stage`) — puis tendre le raccord à `MseSource.changeSource`.
 */

/** Le raccord le plus proche de la tête : de quoi envoyer et décoder l'image clé avant qu'elle soit due. */
export const JOIN_MARGIN_S = 1.5;
/** L'avance sous laquelle un raccord devenu impossible devient un rechargement de la position. */
export const RELOAD_LEAD_S = 2;
/** Ce qui doit être déjà chargé devant la tête avant de lui retirer sa source : la suite arrive pendant qu'il se joue. */
export const REOPEN_LEAD_S = 1;
/** À quel rythme on regarde si la tête est arrivée à l'original préparé. */
const HEAD_POLL_MS = 50;
/**
 * Une trame de son au plus (AC-3 : 32 ms). Les deux sons ne découpent pas aux mêmes instants : reprendre à la première
 * trame entière laissait un trou de 15 ms ; la norme, elle, accepte un recouvrement et coupe la trame d'avant.
 */
const SOUND_OVERLAP_S = 0.032;

type Kind = "original" | "light";

interface Staged {
  segment: RemuxSegment;
  startS: number;
}

export class DualReader implements SegmentReader {
  private light: LightSession | null = null;
  private index = 0;
  private lightStartS = 0;
  private lightStopAt: number | null = null;
  private lightStopped = false;
  /** Chaque saut change ce nombre : un segment arrivé après lui n'avance plus la lecture. */
  private moves = 0;
  /** Le son d'avant couvre jusque-là (horloge du lecteur) : la version allégée reprend à cet instant. */
  private soundFrom = -Infinity;
  private staged: Staged[] = [];
  private stageRun = 0;
  private servedStartS: number | null = null;
  /** De quelle source vient ce qui est dans le tampon, à partir de chaque instant (horloge du fichier). */
  private spans: { from: number; kind: Kind; session: LightSession | null }[] = [{ from: -Infinity, kind: "original", session: null }];

  constructor(
    private original: Remuxer,
    private plan: RemuxPlan
  ) {}

  /**
   * L'original relu avec une autre piste audio, pendant qu'une version allégée joue : rien de lui n'est dans l'avance, et ce qui en a
   * été préparé porte l'ancienne piste. Rend l'ancien remultiplexeur, à fermer. `null` : l'original a repris entre-temps.
   */
  replaceOriginal(original: Remuxer, plan: RemuxPlan): Remuxer | null {
    if (!this.light) return null;
    const before = this.original;
    this.stageRun += 1;
    this.staged = [];
    original.sameDelayAs(before);
    this.original = original;
    this.plan = plan;
    return before;
  }

  get active(): Kind {
    return this.light ? "light" : "original";
  }
  get session(): LightSession | null {
    return this.light;
  }
  private get delay(): number {
    return this.original.diagnostics().presentationDelaySeconds;
  }

  // ——— changer de source ———

  /**
   * Le segment allégé où se raccorder : le dernier qui commence dans l'avance déjà là — rien n'est jeté qu'un bout de
   * segment, et l'original se joue jusqu'au bout. `null` : trop peu d'avance pour raccorder sans que cela se voie.
   */
  joinIndex(session: LightSession, ends: SourceEnds): number | null {
    const { delay } = this;
    const end = Math.min(ends.image, ends.sound ?? Infinity);
    const index = session.segments.findLastIndex((s) => s.at + delay <= end);
    return index >= 0 && session.segments[index].at + delay >= ends.head + JOIN_MARGIN_S ? index : null;
  }

  /**
   * Trop peu d'avance pour un raccord : la position sera rechargée au bout de ce qui reste. Ses segments se chargent dès
   * maintenant, au lieu d'attendre que le film soit arrêté.
   */
  warmReload(session: LightSession, ends: SourceEnds): void {
    const end = Math.min(ends.image, ends.sound ?? Infinity) - this.delay;
    const index = segmentIndexAt(session.segments, Math.max(0, Math.max(ends.head - this.delay, end - RELOAD_LEAD_S)));
    session.warm(index);
    session.warm(index + 1);
  }

  /** Passe à cette version allégée. `hard` : la position va être rechargée, il n'y a pas d'avance à raccorder. */
  toLight(session: LightSession, ends: SourceEnds, hard = false): SourceJoin | null {
    this.original.settleDelay();
    const index = hard ? segmentIndexAt(session.segments, Math.max(0, ends.head - this.delay)) : this.joinIndex(session, ends);
    if (index === null) return null;
    this.cancelStage();
    this.light = session;
    // Les restes d'un retour à l'original pas encore consommés : ils passeraient pour une préparation du prochain.
    this.staged = [];
    this.index = index;
    this.moves += 1;
    this.lightStopAt = null;
    this.lightStopped = false;
    this.soundFrom = hard ? -Infinity : (ends.sound ?? -Infinity);
    const at = session.segments[index].at;
    this.mark(at, "light");
    session.warm(index);
    return {
      at,
      video: { mime: session.video.mime, init: session.init(session.video), lane: session.video },
      audio: session.audio && this.plan.audioInit ? { mime: session.audio.mime, init: session.init(session.audio) } : null,
    };
  }

  /**
   * Lit l'original à côté, à partir de l'image clé qui suit `from`, sans rien envoyer : à la fois la préparation du
   * retour et la preuve que le lien le porte. S'arrête quand `enough` le dit ; faux si un saut ou un abandon l'interrompt.
   */
  async stage(from: number, enough: (seconds: number, bytes: number) => boolean): Promise<boolean> {
    this.cancelStage();
    const key = this.original.keyframeAfter(from);
    if (key === null || !this.light) return false;
    return this.readAside(key, enough);
  }

  private async readAside(key: number, enough: (seconds: number, bytes: number) => boolean): Promise<boolean> {
    const run = this.stageRun;
    this.original.seekTo(key);
    let bytes = 0;
    for (;;) {
      const segment = await this.original.nextSegment();
      if (run !== this.stageRun) return false;
      if (!segment) return this.staged.length > 0;
      this.staged.push({ segment, startS: this.original.diagnostics().segmentStartSeconds });
      bytes += segment.video.reduce((n, f) => n + f.byteLength, 0) + (segment.audio?.byteLength ?? 0);
      if (enough(segment.endSeconds - this.staged[0].startS, bytes)) return true;
    }
  }

  cancelStage(): void {
    this.stageRun += 1;
    if (this.staged.length > 0 && this.light) this.staged = [];
    if (this.light) this.original.abandonReads();
  }

  /** Où l'original préparé commence (horloge du fichier), ou `null`. */
  get stagedAt(): number | null {
    return this.light && this.staged.length > 0 ? this.staged[0].startS : null;
  }

  /** L'original préparé tombe-t-il dans ce que la version allégée a déjà envoyé ? */
  originalFits(ends: SourceEnds): boolean {
    const at = this.stagedAt;
    if (at === null) return false;
    const joinAt = at + this.delay;
    return joinAt >= ends.head + JOIN_MARGIN_S / 2 && joinAt <= Math.min(ends.image, ends.sound ?? Infinity) + 0.01;
  }

  /** Revient à l'original préparé par `stage`. `null` : la version allégée n'est pas encore arrivée jusque-là. */
  toOriginal(ends: SourceEnds): SourceJoin | null {
    const at = this.stagedAt;
    if (at === null || !this.light || !this.originalFits(ends)) return null;
    this.leaveLight(at);
    const lane = readInit(this.plan.videoInit).video;
    if (!lane) throw new Error("en-tête de l'original sans image");
    return {
      at,
      video: { mime: this.plan.videoMimeType, init: this.plan.videoInit, lane },
      audio: this.plan.audioInit && this.plan.audioMimeType ? { mime: this.plan.audioMimeType, init: this.plan.audioInit } : null,
    };
  }

  // ——— refaire la source (`MseSource.reopen`) ———

  /**
   * Charge ce que la source refaite posera en premier, pendant que celle-ci joue encore : le segment sous la tête, et le
   * suivant si elle en est au bout. La tête avance pendant ce temps : on regarde de nouveau à l'arrivée.
   */
  async loadLight(session: LightSession, head: () => number, stopped: () => boolean): Promise<boolean> {
    const { segments } = session;
    const at = () => Math.max(0, head() - this.delay);
    while (!stopped()) {
      let index = segmentIndexAt(segments, at());
      const end = () => (index >= segments.length - 1 ? Infinity : segments[index].at + segments[index].duration);
      await session.bytes(index);
      if (at() + REOPEN_LEAD_S > end()) await session.bytes((index += 1));
      if (!stopped() && at() + REOPEN_LEAD_S <= end()) return true;
    }
    return false;
  }

  /**
   * De même pour l'original. Préparé par `stage`, il commence devant la tête : on attend qu'elle y arrive, et ce qui a été
   * lu sert. Sinon, son groupe d'images sous la tête est lu à côté.
   */
  async loadOriginal(head: () => number, stopped: () => boolean): Promise<boolean> {
    if (!this.light) return false;
    const at = () => Math.max(0, head() - this.delay);
    if (this.stagedAt !== null) {
      // Effacé en chemin (un saut, un abandon) : la préparation est perdue, à l'appelant de recommencer.
      while (!stopped() && this.stagedAt !== null && at() < this.stagedAt) await new Promise((resolve) => setTimeout(resolve, HEAD_POLL_MS));
      return !stopped() && this.stagedIndex(at()) !== null;
    }
    this.cancelStage();
    const key = this.original.keyframeAtOrBefore(at());
    if (key === null || !(await this.readAside(key, (seconds) => stopped() || this.staged[0].startS + seconds >= at() + REOPEN_LEAD_S))) return false;
    return !stopped() && this.stagedIndex(at()) !== null;
  }

  /**
   * Où reprendre l'original préparé pour montrer cet instant : le premier morceau de son groupe d'images. Un groupe en fait
   * plusieurs, qui disent tous le même début ; partir de celui qui porte l'instant donnait des images sans leur image clé.
   */
  private stagedIndex(seconds: number): number | null {
    const group = this.staged.findLast((s) => s.startS <= seconds);
    if (!group || seconds >= this.staged[this.staged.length - 1].segment.endSeconds) return null;
    return this.staged.findIndex((s) => s.startS === group.startS);
  }

  /**
   * Place la lecture à cet instant (horloge du lecteur) sur cette version, ou sur l'original préparé (`null`), et rend le
   * plan de la source à ouvrir. `null` : ce qui était chargé ne porte plus cet instant, rien n'a changé.
   */
  reopenAt(session: LightSession | null, head: number): RemuxPlan | null {
    if (!session) {
      const index = this.light ? this.stagedIndex(Math.max(0, head - this.delay)) : null;
      if (index === null) return null;
      this.staged.splice(0, index);
      this.leaveLight(this.staged[0].startS);
      return this.plan;
    }
    const join = this.toLight(session, { head, image: head, sound: null }, true);
    if (!join) return null;
    const { video, audio } = join;
    return { ...this.plan, videoMimeType: video.mime, videoInit: video.init, audioMimeType: audio?.mime ?? null, audioInit: audio?.init ?? null };
  }

  private leaveLight(at: number): void {
    this.light?.abandon();
    this.light = null;
    this.moves += 1;
    // La lecture préparée est finie : ses morceaux deviennent les prochains, et l'original continue derrière eux.
    this.stageRun += 1;
    this.mark(at, "original");
  }

  /** Tout ce qui suit cet instant vient désormais de cette source : le reste est retiré, ou va être relu. */
  private mark(from: number, kind: Kind): void {
    this.spans = this.spans.filter((s) => s.from < from);
    const session = kind === "light" ? this.light : null;
    const last = this.spans.at(-1);
    if (last?.kind !== kind || last.session !== session) this.spans.push({ from, kind, session });
    if (this.spans.length > 32) this.spans.splice(1, 1);
  }

  /**
   * La version allégée d'où vient l'image de cet instant, ou `null` : l'original. Pas `session` : la source change dès que
   * le raccord est accepté, jusqu'à dix secondes avant que la tête n'y arrive — le panneau technique dit ce qui se voit.
   */
  sessionAt(seconds: number): LightSession | null {
    return this.spans.findLast((s) => s.from <= seconds)?.session ?? null;
  }

  // ——— ce que MseSource demande ———

  async nextSegment(): Promise<RemuxSegment | null> {
    const session = this.light;
    if (!session) {
      const next = this.staged.shift();
      this.servedStartS = next ? next.startS : null;
      return next ? next.segment : this.original.nextSegment();
    }
    if (this.lightStopAt !== null && (session.segments[this.index]?.at ?? Infinity) >= this.lightStopAt) this.lightStopped = true;
    if (this.lightStopped || this.index >= session.segments.length) return null;
    const { index, moves, delay } = this;
    const { at, duration } = session.segments[index];
    const video = await session.chunk(index, session.video, delay);
    // Le son garde sa piste jusqu'au bout de ce qui est déjà là ; ensuite, à la trame près.
    const audio = session.audio && this.plan.audioInit ? await session.chunk(index, session.audio, delay, this.soundFrom - SOUND_OVERLAP_S) : null;
    // Jamais `null` ici : ce serait la fin du film.
    if (this.moves !== moves) throw new ReadAbandoned();
    this.index = index + 1;
    session.warm(index + 1);
    this.lightStartS = video ? video.start - delay : at;
    if (this.lightStopAt !== null && (session.segments[index + 1]?.at ?? Infinity) >= this.lightStopAt) this.lightStopped = true;
    return { video: video ? [video.bytes] : [], audio: audio?.bytes ?? null, subtitles: [], endSeconds: video ? video.end - delay : at + duration };
  }

  seekTo(seconds: number, stopAt: number | null = null): void {
    this.cancelStage();
    this.staged = [];
    this.servedStartS = null;
    this.moves += 1;
    if (!this.light) {
      this.original.seekTo(seconds, stopAt);
      this.mark(this.original.keyframeAtOrBefore(seconds) ?? seconds, "original");
      return;
    }
    const { segments } = this.light;
    this.index = segmentIndexAt(segments, seconds);
    this.lightStopAt = stopAt;
    this.lightStopped = false;
    this.soundFrom = -Infinity;
    this.light.abandon(this.index);
    this.light.warm(this.index);
    this.mark(segments[this.index]?.at ?? seconds, "light");
  }

  prepareSeek(seconds: number): void {
    if (!this.light) return this.original.prepareSeek(seconds);
    this.cancelStage();
    const index = segmentIndexAt(this.light.segments, seconds);
    this.light.abandon(index);
    this.light.warm(index);
  }

  abandonReads(): void {
    if (this.light) this.light.abandon();
    else this.original.abandonReads();
  }

  get seekable(): boolean {
    return this.original.seekable;
  }

  /** L'image clé qui porte cet instant dans ce qui est réellement au tampon : c'est elle qu'un élagage doit épargner. */
  keyframeAtOrBefore(seconds: number): number | null {
    for (let i = this.spans.length - 1; i >= 0; i--) {
      const span = this.spans[i];
      if (span.from > seconds) continue;
      const key = span.kind === "original" ? this.original.keyframeAtOrBefore(seconds) : this.lightKeyframe(seconds);
      return key === null || key >= span.from ? key : span.from;
    }
    return this.original.keyframeAtOrBefore(seconds);
  }

  private lightSegments: LightSession["segments"] = [];
  private lightKeyframe(seconds: number): number | null {
    // Gardés après le retour à l'original : ce qui est derrière la tête vient encore d'eux.
    if (this.light) this.lightSegments = this.light.segments;
    return this.lightSegments.findLast((s) => s.at <= seconds)?.at ?? null;
  }

  keyframeAfter(seconds: number): number | null {
    return this.light ? (this.light.segments.find((s) => s.at > seconds)?.at ?? null) : this.original.keyframeAfter(seconds);
  }
  resumeAfterByte(byteOffset: number): number | null {
    return this.original.resumeAfterByte(byteOffset);
  }

  get stopAhead(): boolean {
    return this.light ? this.lightStopAt !== null && !this.lightStopped : this.staged.length === 0 && this.original.stopAhead;
  }
  get stoppedShort(): boolean {
    return this.light ? this.lightStopped : this.staged.length === 0 && this.original.stoppedShort;
  }

  diagnostics(): RemuxDiagnostics {
    const own = this.original.diagnostics();
    if (this.light) return { ...own, segmentStartSeconds: this.lightStartS };
    return this.servedStartS === null ? own : { ...own, segmentStartSeconds: this.servedStartS };
  }

  get copiedSoundMissing(): boolean {
    return !this.light && this.original.copiedSoundMissing;
  }
  get missingSoundFillable(): boolean {
    return this.original.missingSoundFillable;
  }
  rememberMissingSound(): void {
    this.original.rememberMissingSound();
  }
  openingSettled(): void {
    this.original.openingSettled();
  }
  seekSettled(): void {
    if (!this.light) this.original.seekSettled();
  }
  networkSinceSeek(): NetworkWindow | null {
    return this.light ? null : this.original.networkSinceSeek();
  }
  networkSilentMs(): number {
    // Un segment lourd sur un lien lent met plus longtemps à finir qu'une coupure à se déclarer : ce sont ses octets qui comptent.
    return this.light ? Math.min(this.light.silentMs, Math.max(0, Date.now() - diagArrivedAt())) : this.original.networkSilentMs();
  }

  close(): void {
    this.stageRun += 1;
    this.staged = [];
    if (this.light) trace("version allégée : lecteur fermé");
    this.light = null;
  }
}
