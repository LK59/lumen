import {
  HOPELESS_SHARE,
  FluidPolicy,
  STAGE_ABORT_LEAD_S,
  STALLED_LEAD_S,
  STUCK_S,
  STAGE_LIMIT_S,
  STAGE_NEAR,
  STAGE_RATIO,
  STAGE_MAX_BYTES,
  STAGE_SECONDS,
  URGENT_EMPTY_IN_S,
  NEARLY_STOPPED_S,
  REST_WHEN_STOPPED_S,
  SILENT_LEAD_S,
  firstLighter,
  overtaken,
  readLink,
  recentBps,
  starving,
  sustainedBps,
  unseenBps,
  unseenLimitS,
  type FluidAction,
  type LinkReading,
  type Prepared,
  type SegmentFlow,
} from "./fluidPolicy";
import { LIGHTER_FLOOR_BPS, lighterAudioBps, mbps, nextHeavier, nextLighter, stepMbps, type LighterStep, type FluidLog } from "./lighter";
import { MIN_RECEIVED_BYTES, linkBps, type LinkMeasure } from "../support/slowLink";
import { NetworkUnavailable } from "./byteSource";
import { RELOAD_LEAD_S } from "./dualReader";
import { segmentIndexAt } from "./lightSegments";
import { LightSession } from "./lightSession";
import type { RebuildMore, RemuxPlayback } from "./remuxPlayback";

/**
 * La bascule fluide : pendant que le film joue, elle prépare une version allégée quand l'avance fond,
 * y passe au dernier moment dans le même lecteur, puis revient à l'original quand le lien le porte de nouveau.
 *
 * Elle ne remplace pas la bascule d'avant : dès qu'elle ne peut rien — négociation refusée, codec que ce
 * navigateur ne prend pas, raccord impossible —, elle s'efface (`usable` faux) et l'autre reprend la main.
 */

const TICK_MS = 500;
const MEASURE_MS = 15_000;
const RECENT_MS = 4_000;
/** Pour choisir le palier : deux secondes et demie après une chute, quatre mêlaient encore le lien d'avant, et 5,9 Mb/s étaient demandés à 0,5. */
const LATEST_MS = 2_000;
const AWAITED_MS = 2_000;
/** La négociation et le premier segment : au-delà, la préparation est perdue. */
const PREPARE_LIMIT_MS = 45_000;
/** Un lien muet ne dit rien de la demande : elle est refaite, sans compter ce temps ni l'échec. */
const ASK_AGAIN_MS = 1_000;
const ASK_LIMIT_MS = 20_000;
/** Changer de piste pendant une version allégée : ce que la suivante a pour arriver, puis ce qu'un lien muet y ajoute au plus. */
const TRACK_LIMIT_MS = 30_000;
const TRACK_SILENT_LIMIT_MS = 60_000;
/** Deux échecs, et la bascule d'avant reprend la main jusqu'à la fin du film. */
const MAX_FAILURES = 2;
/** Un raccord demandé et jamais posé : le segment n'est pas venu. */
const JOIN_LIMIT_MS = 20_000;
/** Une préparation sans réponse pendant que l'avance fond : l'original tient le lien. */
const CROWDED_MS = 3_000;
/** Plus tôt, un creux de cinq secondes coupait l'original alors que ses huit secondes d'avance y suffisaient. */
const CUT_LEAD_S = 3;

/** Une version allégée ouverte sur le serveur, et de quoi l'y arrêter. */
export interface Negotiated {
  manifestUrl: string;
  stop: () => void;
}

export interface FluidHost {
  /** Demande cette version au serveur. La seule chose que chaque installation fait à sa façon ; lève si elle ne l'a pas. */
  negotiate(step: LighterStep, at: number, sound: { codec: string; copied: boolean } | null, signal: AbortSignal): Promise<Negotiated>;
  playback(): RemuxPlayback | null;
  video(): HTMLVideoElement | null;
  needBps(): number | null;
  measure(windowMs: number): LinkMeasure | null;
  /** « Automatique », et la version allégée permise à ce compte. */
  allowed(): boolean;
  /** Une coupure, une erreur à l'écran, une page cachée : rien à décider. */
  blocked(): boolean;
  /** Des tentatives échouent : rien à préparer, mais ce qui est prêt peut servir. */
  unstable(): boolean;
  log(): FluidLog;
  trace(text: string): void;
  report(fields: Record<string, unknown>): void;
  changed(state: FluidState): void;
}

export type FluidState = "original" | "light";

/**
 * Ce qu'est devenu un changement de piste demandé pendant une version allégée :
 * - `done` : elle joue, sur la nouvelle piste ;
 * - `unchanged` : c'était déjà celle qu'on entend ;
 * - `original` : l'original joue et le restera, à l'hôte de reconstruire comme pour tout changement ;
 * - `replaced` : un autre changement, ou un autre lecteur, a pris la suite ;
 * - `failed` : à la bascule d'avant de porter la piste.
 */
export type TrackChange = "done" | "unchanged" | "original" | "replaced" | "failed";

/** Ce que le panneau technique montre de la bascule, lu à chaque tour : ce qui est à l'écran, ce qui arrive, ce qui suit. */
export interface FluidLive {
  /** La version allégée **à l'écran** ; `null` : l'original. */
  shown: {
    step: LighterStep;
    /** Où elle a commencé (horloge du lecteur). */
    at: number | null;
    videoCodec: string;
    audioCodec: string | null;
    width: number | null;
    height: number | null;
    /** Son débit réel, mesuré sur les segments reçus ; le débit demandé tant qu'aucun n'est là. */
    bps: number;
  } | null;
  /** Ce que le lien porte en ce moment, avant même que cela se voie ; `null` : l'original. */
  loading: { step: LighterStep; bps: number } | null;
  next: FluidNext | null;
  /** Le serveur encode pour cette lecture, à l'écran ou d'avance. */
  encoding: boolean;
}
export type FluidNext =
  | { kind: "preparing" | "ready"; bps: number }
  /** Déjà raccordé : l'image change à cette position. `bps` nul : l'original. */
  | { kind: "coming"; bps: number | null; at: number }
  | { kind: "trying" };

/**
 * Cette version ne conviendra jamais à ce lecteur : inutile de la redemander. La bascule fluide s'efface aussitôt, et l'autre
 * prend la main. Comptée comme un échec ordinaire, elle était redemandée une minute après, le film arrêté.
 */
export class LightUnfit extends Error {}
/** Le son d'origine ne tient pas dans ce palier, et ce lecteur n'en prendrait pas un autre en route (WebKit) : l'AAC, lui, tiendra. */
export class SoundTooHeavy extends LightUnfit {}

interface Opened {
  /** Où l'encodeur est parti. Un segment d'avant l'oblige à repartir, quelques secondes de plus. */
  from: number;
  step: LighterStep;
  session: LightSession;
  stop: () => void;
}

interface Preparation {
  step: LighterStep;
  state: Exclude<Prepared, "none">;
  opened: Opened | null;
  startedAt: number;
  readyMs: number | null;
  cancelled: boolean;
  /** Coupe ses téléchargements : abandonnée sans cela, elle partageait encore le lien avec celle qui la remplaçait, trente secondes durant. */
  abort: AbortController;
  /** Son segment ne passait pas à temps : une plus légère a pris sa place, elle ne la reprend que si celle-ci échoue. */
  overtaken?: boolean;
  /** Dépassée, mais son segment est finalement arrivé : le lien était coupé, pas lent. */
  arrived?: boolean;
  /** Plus lourde que celle qui joue : rien ne presse, et son échec ne coûte rien. */
  raising: boolean;
  /** Demandée pour cette autre piste du fichier (`changeTrack`), à partir de la tête et non du bout de l'avance. */
  track?: number;
  /** Déjà négociée pendant l'ouverture (`adopt`). */
  given?: Negotiated;
}

/** Une version dépassée avant d'avoir servi : le débit lu, et ce qui la remplace. */
interface Overtaken {
  bps: number | null;
  step: LighterStep | null;
}

function giveUp(preparation: Preparation): void {
  preparation.cancelled = true;
  preparation.abort.abort();
  preparation.opened?.stop();
}

/** Un segment de version allégée dure trois secondes chez Jellyfin tel que Laterna le demande ; ailleurs, la liste le dit. */
const SEGMENT_S = 3;
const segmentS = (session: LightSession | null | undefined) => session?.segments[0]?.duration || SEGMENT_S;
/** Une tête qui avance de plus que cela entre deux tours a sauté, même si le saut est déjà fini. */
const JUMP_S = 3;

/**
 * Les segments de la version qui joue, vus du dehors : ils arrivent un par un, et `silentMs` dit depuis quand celui en route est
 * demandé. Un nouveau départ, c'est que le précédent est arrivé. Ceux qui sont venus entre deux regards se lisent dans `landed` :
 * sans eux, un lien rétabli livrait chaque segment en 40 ms sans que personne ne le voie, les débits de la chute restaient les
 * derniers connus, et le film pouvait finir en 360p sur 60 Mb/s (banc du 28/12/2026).
 */
class SegmentWatch {
  private session: LightSession | null = null;
  private since: number | null = null;
  /** Demandé avant cet instant, un segment a partagé le lien avec un essai, ou attendu l'encodeur : il ne dit rien du lien. */
  private ignoredBefore = 0;
  private arrivals: SegmentFlow["arrivals"] = [];
  private restarting = false;
  private waitS = 0;
  private lookedAt = 0;

  get flow(): SegmentFlow {
    return { arrivals: this.arrivals, waitS: this.waitS, restarting: this.restarting };
  }

  /** Cette version prend la place : `loadMs`, le temps de son premier segment, chargé pour le raccord. */
  begin(opened: Opened | null, loadMs: number | null): void {
    this.session = opened?.session ?? null;
    this.since = null;
    this.lookedAt = Date.now();
    this.waitS = 0;
    this.restarting = false;
    this.arrivals = opened && loadMs !== null ? [arrival(opened, loadMs, loadMs)] : [];
  }

  look(opened: Opened, { moved, shared, measure }: { moved: boolean; shared: boolean; measure: (windowMs: number) => LinkMeasure | null }): void {
    const now = Date.now();
    if (opened.session !== this.session) this.begin(opened, null);
    if (moved) {
      this.arrivals = [];
      this.restarting = true;
      this.since = null;
    }
    if (moved || shared) this.ignoredBefore = now;
    const { silentMs } = opened.session;
    const began = silentMs > 0 ? now - silentMs : null;
    if (this.since !== null && (began === null || began > this.since + 50)) {
      if (this.since >= this.ignoredBefore) {
        const tookMs = Math.max(1, (began ?? now) - this.since);
        this.arrivals = [...this.arrivals, arrival(opened, tookMs, measure(now - this.since)?.receivingMs ?? tookMs)].slice(-6);
      }
      this.restarting = false;
    }
    // Demandés et arrivés depuis le dernier regard : ni attendus alors, ni en route maintenant.
    for (const { from, to } of opened.session.landed ?? []) {
      // Demandé à la milliseconde même du dernier regard, il n'y était pas encore en route.
      if (from < this.lookedAt || from < this.ignoredBefore) continue;
      const tookMs = Math.max(1, to - from);
      this.arrivals = [...this.arrivals, arrival(opened, tookMs, measure(now - from)?.receivingMs ?? tookMs)].slice(-6);
      this.restarting = false;
    }
    this.lookedAt = now;
    this.since = began;
    this.waitS = began === null || shared ? 0 : Math.max(0, (now - Math.max(began, this.ignoredBefore)) / 1000);
  }
}

/** Le poids d'un segment est celui de cette version en moyenne : les octets de la mesure comptent aussi ce qui se prépare à côté. */
function arrival({ session, step }: Opened, tookMs: number, receivingMs: number): SegmentFlow["arrivals"][number] {
  const durationS = segmentS(session);
  const bits = (session.mediaBps ?? step.targetBps) * durationS;
  const tookS = tookMs / 1000;
  const receivingS = receivingMs > 0 ? Math.min(tookMs, Math.max(20, receivingMs)) / 1000 : tookS;
  return { durationS, tookS, bps: bits / Math.max(0.02, tookS), receivingBps: bits / Math.max(0.02, receivingS) };
}

export class FluidSwitch {
  private policy: FluidPolicy | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private preparation: Preparation | null = null;
  private spare: Preparation | null = null;
  private playing: Opened | null = null;
  private busy = false;
  private failures = 0;
  private closed = false;
  private lastHead = 0;
  private watchedHead = 0;
  /** Le segment d'un rechargement se charge : l'original lui laisse le lien jusqu'à la décision suivante. */
  private holding = false;
  /** Descentes, retours à l'original, essais, montées d'un palier, reconstructions — au bilan de la séance. */
  readonly counts = { down: 0, up: 0, tries: 0, cancelled: 0, reloads: 0, raised: 0, rebuilt: 0 };
  private readonly segments = new SegmentWatch();
  /**
   * WebKit : le tampon a été refait pour l'AAC. Les versions suivantes le gardent, plus lourdes comprises : une seule coupure par
   * passage de lien faible, et une seconde pour retrouver l'original et son son.
   */
  private rebuilt = false;
  /** Le palier de chaque version ouverte, et où elle a commencé : l'image d'avant peut encore être à l'écran. */
  private readonly known = new WeakMap<LightSession, { step: LighterStep; at: number | null }>();
  /** Une préparation a déjà été reprise plus bas : une fois par bascule, sinon rien n'aboutirait. */
  private restarted = false;
  /** L'original se lit à côté, pour y revenir. */
  private trying = false;
  /** L'original est suspendu, morceau en route compris — voir `clearTheWay`. */
  private cut = false;
  /** Le changement de piste en cours. Le suivant l'interrompt ; rien d'autre ne se décide pendant ce temps. */
  private change: { track: number; abort: AbortController; done: Promise<TrackChange> } | null = null;
  /** La version demandée pour ce changement. */
  private changing: Preparation | null = null;
  private lightSince: number | null = null;
  private lightMs = 0;
  worstJoinMs = 0;

  constructor(private readonly host: FluidHost) {}

  start(): void {
    this.timer ??= setInterval(() => this.tick(), TICK_MS);
  }

  get state(): FluidState {
    return this.playing ? "light" : "original";
  }
  /** Le palier qui joue, ou `null`. */
  get step(): LighterStep | null {
    return this.playing?.step ?? null;
  }
  /**
   * Le palier sur lequel changer de piste : celui qui joue, ou celui qui se prépare parce que le lien ne porte pas l'original. Refait sur
   * l'original, le lecteur perdait son avance et la version presque prête : dix à dix-neuf secondes figées (29/12/2026).
   */
  get trackStep(): LighterStep | null {
    const coming = this.preparation?.state !== "failed" && !this.recovered() ? this.preparation?.step : null;
    return this.playing?.step ?? this.changing?.step ?? coming ?? null;
  }
  /** Pour le panneau technique. */
  live(): FluidLive {
    const fluid = this.host.playback()?.fluid ?? null;
    const video = this.host.video();
    const { playing, preparation } = this;
    const onScreen = fluid?.onScreen ?? null;
    const known = onScreen ? this.known.get(onScreen) : undefined;
    let next: FluidNext | null = null;
    if (fluid && onScreen !== (playing?.session ?? null)) {
      const at = fluid.lastJoin?.joinAt ?? null;
      // Accepté mais pas encore posé : la position du raccord d'avant ne dirait rien.
      if (at !== null && at > (video?.currentTime ?? 0)) next = { kind: "coming", bps: playing?.step.targetBps ?? null, at };
    } else if (this.trying) next = { kind: "trying" };
    else if (preparation?.state === "running") next = { kind: "preparing", bps: preparation.step.targetBps };
    else if (preparation?.state === "ready") next = { kind: "ready", bps: preparation.step.targetBps };
    return {
      shown:
        onScreen && known
          ? {
              ...known,
              videoCodec: onScreen.video.codec,
              audioCodec: onScreen.audio?.codec ?? null,
              width: video?.videoWidth || null,
              height: video?.videoHeight || null,
              bps: onScreen.mediaBps ?? known.step.targetBps,
            }
          : null,
      loading: playing ? { step: playing.step, bps: playing.session.mediaBps ?? playing.step.targetBps } : null,
      next,
      encoding: playing !== null || preparation?.state === "running" || preparation?.state === "ready",
    };
  }
  /** Sait-elle encore agir ici ? Sinon la bascule d'avant garde ses règles. */
  get usable(): boolean {
    return !this.closed && this.failures < MAX_FAILURES && this.host.allowed() && this.host.playback()?.fluid !== null;
  }

  private linkBps(): number | null {
    return readLink(this.host.measure(MEASURE_MS), null).bps;
  }
  private link(): LinkReading {
    const reading = readLink(this.host.measure(MEASURE_MS), this.host.measure(RECENT_MS));
    // Tampon plein, l'original ne demande rien : ce n'est pas le lien qui se tait. Pris pour lui, chaque retour à l'original
    // en préparait une autre cinq secondes après (28/12/2026).
    const awaitedMs = this.playing ? this.playing.session.silentMs : (this.host.playback()?.fluid?.awaitedMs ?? 0);
    return { ...reading, quiet: reading.quiet && awaitedMs >= AWAITED_MS };
  }
  /**
   * L'original se tait tout à fait, morceau en route compris, quand il ne peut plus servir : le film presque arrêté, un lien qui n'en
   * porte pas le quart, et une version allégée en route. Avec de l'avance il continue : tout couper dès la préparation l'arrêtait
   * plus tôt. Rendu si le lien se remet, si la préparation s'arrête, ou pendant une pause, où l'original a le temps d'arriver.
   */
  private clearTheWay(): void {
    const fluid = this.host.playback()?.fluid;
    const video = this.host.video();
    const needBps = this.host.needBps();
    if (!fluid || !video || !needBps) return;
    const state = this.preparation?.state;
    const waiting = !this.playing && !this.paused(video) && (state === "running" || state === "ready");
    let wanted = waiting && this.cut && (this.cutLinkBps() ?? 0) < needBps;
    // Rien n'est encore arrivé : un départ lent n'est pas un lien lent. Coupé, l'original ne pouvait plus montrer que le lien était bon, et
    // cinq secondes à 3 Mb/s devant cent finissaient en 1,5 (29/12/2026).
    // Reprise avant le premier tour, la règle n'existe pas encore : c'est aussi le tout début.
    const early = !this.policy || (!this.policy.led && !this.policy.openingStalled(performance.now() / 1000));
    if (waiting && !this.cut && !early && fluid.leadS <= CUT_LEAD_S) {
      const { bps, quiet } = this.link();
      // La moyenne garde le début lent d'un lien qui vient de se remettre : les deux dernières secondes suffisent à le montrer.
      wanted = quiet || bps === null || Math.max(bps, this.latestBps() ?? 0) < HOPELESS_SHARE * needBps;
    }
    if (wanted !== this.cut) this.cut = fluid.suspendOriginal(wanted);
  }
  /** L'original suspendu, seules les demandes de la préparation mesurent le lien : la moyenne, elle, garde celui d'avant la chute. */
  private cutLinkBps(): number | null {
    const recent = this.host.measure(RECENT_MS);
    return readLink(recent, recent).bps;
  }
  /** Le film presque arrêté sur un lien qui ne porte pas 1,5 Mbit/s : le bon palier tout de suite, le plancher attendra. */
  private starved(bps: number | null): boolean {
    return starving(this.host.playback()?.fluid?.leadS ?? Infinity, bps);
  }
  /** Le débit sur lequel choisir une version : rien d'arrivé, rien de promis, donc la plus légère. */
  private stepBps(): number | null {
    const { bps, quiet } = this.link();
    const latest = this.latestBps();
    // Huit secondes d'ouverture et moins de 64 Ko en quatre : c'est une mesure, sous tous les paliers. À 1,5, il fallait redemander.
    if (quiet && this.policy?.led === false) return 1;
    return quiet || bps === null ? null : Math.min(bps, latest ?? bps);
  }

  /**
   * Sur quoi descendre d'une version à une autre. Un segment en route ne dit rien de ce qui en est déjà arrivé : pris pour un silence, il
   * faisait demander 1,5 sur un lien de 8 (film de 80, 28/12/2026). Tant que des octets viennent, ce sont eux qui comptent.
   */
  private lateBps(playing: Opened, flow: SegmentFlow, quiet: boolean): number | null {
    return (quiet ? null : this.latestBps()) ?? recentBps(flow, playing.session.mediaBps ?? playing.step.targetBps, segmentS(playing.session));
  }

  /** Tout ce que le lien a livré, à qui que ce soit, ces dernières secondes. */
  private wireBytes(seconds: number): number {
    return this.host.measure(seconds * 1000)?.bytes ?? 0;
  }

  /**
   * Le lien a travaillé ces deux dernières secondes, ou se tait. Une liste de deux cents kilooctets, seule sur une 4G de 3 Mb/s, finit
   * avant que la connexion ait pris sa vitesse : lue à 0,9, elle faisait jeter une version à 1,7 presque prête (iPhone, 28/12/2026).
   */
  private receiving(): boolean {
    return (this.host.measure(LATEST_MS)?.receivingMs ?? 0) >= LATEST_MS / 2 || this.link().quiet;
  }

  private latestBps(): number | null {
    const latest = this.host.measure(LATEST_MS);
    return latest && latest.receivingMs >= 200 && latest.bytes >= MIN_RECEIVED_BYTES / 8 ? linkBps(latest) : null;
  }
  /**
   * Une lecture se réessaie, et rien n'arrive. Une demande reprise reste « en reprise » jusqu'à son dernier octet : à 0,5 Mb/s, la
   * version prête attendait dix secondes de plus, et le film s'arrêtait (28/12/2026).
   */
  private unstable(): boolean {
    return this.host.unstable() && this.latestBps() === null;
  }
  /** Le lien porte de nouveau l'original, largement : le creux est passé. */
  private recovered(): boolean {
    return (this.latestBps() ?? 0) >= STAGE_RATIO * Math.max(this.host.needBps() ?? Infinity, this.host.playback()?.fluid?.sceneBps ?? 0);
  }

  /** Mesuré, et sous le quart du film. */
  private hopeless(): boolean {
    const bps = this.latestBps() ?? this.linkBps();
    return bps !== null && bps < HOPELESS_SHARE * (this.host.needBps() ?? 0);
  }

  /** Pendant une version allégée : ce que ses segments ont montré, s'ils ont montré mieux. */
  private lightLinkBps(): number | null {
    const [measured, best] = [this.linkBps(), this.playing?.session.bestBps ?? null];
    return measured === null || best === null ? (measured ?? best) : Math.max(measured, best);
  }

  /** Une ouverture retient son départ jusqu'à l'image, quinze secondes au plus : prise pour une pause, elle les perdait (28/12/2026). */
  private paused(video: HTMLVideoElement): boolean {
    return video.paused && !this.host.playback()?.openingHold();
  }

  /** Le départ est encore retenu par l'ouverture. */
  private heldStart = false;

  private tick(): void {
    try {
      const { host } = this;
      const fluid = host.playback()?.fluid;
      const video = host.video();
      const needBps = host.needBps();
      // Même pendant un passage ou un essai : un segment arrivé entre deux regards serait pris pour un très lent.
      const moved = !!video && (video.seeking || Math.abs(video.currentTime - this.watchedHead) > JUMP_S);
      this.watchedHead = video?.currentTime ?? 0;
      if (this.playing && !this.closed) {
        this.segments.look(this.playing, { moved, shared: this.trying, measure: (ms) => host.measure(ms) });
      }
      if (!this.closed) this.clearTheWay();
      if (this.closed || this.busy || this.change || !fluid || !video || !needBps || host.blocked()) return;
      this.policy ??= new FluidPolicy(needBps);
      const { playing } = this;
      if (!host.allowed()) {
        this.cancel("qualité Originale");
        if (this.playing && video.currentTime > 0) void this.goBack("qualité Originale");
        return;
      }
      // Un saut ne remet rien à zéro : le lien, lui, n'a pas changé de place.
      this.lastHead = video.currentTime;
      if (video.paused) this.heldStart = !this.paused(video);
      else if (this.heldStart) {
        this.heldStart = false;
        this.policy.started();
      }
      // Une version allégée joue : ses échecs à en trouver une plus légère n'interdisent pas le retour à l'original.
      if (this.paused(video) || (!this.playing && this.failures >= MAX_FAILURES)) return;
      const { preparation } = this;
      const unstable = this.unstable();
      if (unstable && preparation?.raising) return this.dropRaise("le lien se coupe");
      if (unstable && preparation?.state === "ready") {
        if (fluid.leadS <= STALLED_LEAD_S) void this.goLight(true);
        return;
      }
      if (preparation?.state === "failed") {
        this.preparation = null;
        this.backToSpare();
      }
      const link = this.link();
      // La liste de la version en préparation est souvent la première chose à arriver, donc à mesurer, après une chute. Trop lente,
      // le film presque arrêté : mieux vaut repartir plus bas que d'attendre un encodage qui ne passera pas.
      if (preparation?.state === "running" && !preparation.raising && !this.restarted && this.receiving() && this.starved(this.stepBps())) {
        const bps = this.stepBps();
        const lower = this.lighter(bps, needBps, preparation.step);
        if (lower && lower.targetBps < preparation.step.targetBps) {
          this.restarted = true;
          this.cancel("trop lourde pour ce lien");
          return this.prepare(bps, needBps, lower);
        }
      }
      // L'original est chargé jusqu'au bout : l'avance fond parce que le film finit.
      if (!this.playing && video.duration - video.currentTime - fluid.leadS < 1) return;
      const tick = {
        now: performance.now() / 1000,
        leadS: fluid.leadS,
        fullLeadS: fluid.fullLeadS,
        sceneBps: fluid.sceneBps,
        linkBps: this.playing ? this.lightLinkBps() : this.cut ? this.cutLinkBps() : this.linkBps(),
        lowBps: link.bps,
        quiet: link.quiet,
        idle: fluid.awaitedMs === 0,
        prepared: this.preparation?.state ?? ("none" as const),
        spare: this.spare !== null && (!this.spare.overtaken || this.spare.arrived === true),
        lightBps: (playing?.step ?? this.preparation?.step)?.targetBps ?? null,
        flow: playing ? this.segments.flow : undefined,
        raising: this.preparation?.raising ?? false,
      };
      const action: FluidAction = playing ? this.policy.light(tick) : this.policy.original(tick);
      if (this.holding && action !== "switch" && action !== "reload") {
        this.holding = false;
        if (!playing) fluid.yieldLink(false);
      }
      // Pendant une coupure, une seule chose a un sens : demander tout de suite ce qui repartira le premier.
      if (unstable && (action !== "prepare" || this.playing)) return;
      if (video.seeking && action !== "prepare" && action !== "reload") return;
      switch (action) {
        case "prepare":
          return this.prepare(this.stepBps(), needBps);
        case "lower":
          // Deux échecs à en trouver une plus légère : la bascule d'avant a la main (`usable`).
          if (playing && this.failures >= MAX_FAILURES) return;
          return this.prepare(playing ? this.lateBps(playing, tick.flow!, link.quiet) : this.stepBps(), needBps);
        case "raise": {
          const bps = sustainedBps(tick.flow!);
          const step = nextHeavier(bps, needBps, playing?.step);
          return step ? this.prepare(bps, needBps, step) : undefined;
        }
        case "spare":
          this.backToSpare();
          return void this.goLight(false);
        case "cancel":
          this.counts.cancelled += 1;
          return this.cancel(preparation?.raising ? "le lien est retombé" : "le lien s'est remis");
        case "switch":
          return void this.goLight(false);
        case "reload":
          return void this.goLight(true);
        case "stage":
          return void this.goBack(`lien à ${mbps(tick.linkBps)} pour ${mbps(needBps)}`);
      }
    } catch (error) {
      this.host.trace(`bascule fluide : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ——— préparer ———

  /** `chosen` : déjà décidé — une montée, ou ce qui remplace une version dépassée. Sinon, le palier d'en dessous. */
  private prepare(linkBps: number | null, needBps: number, chosen: LighterStep | null = null, given?: Negotiated): void {
    const ready = this.preparation?.state === "ready" ? this.preparation : null;
    if (this.preparation && !ready) return;
    const { playing } = this;
    const step = chosen ?? this.lighter(linkBps, needBps, ready?.step ?? null);
    if (!step) return;
    const raising = playing !== null && step.targetBps > playing.step.targetBps;
    this.spare = ready;
    const fluid = this.host.playback()?.fluid;
    // La lecture en avance se tait le temps de la négociation : elle tenait les six connexions d'un serveur en HTTP/1.1,
    // et la demande n'est jamais partie (mesuré le 28/12/2026). L'original continue, un morceau à la fois.
    // Pendant une coupure, elle est même coupée : au retour, ses six morceaux prenaient le lien à chaque étape de la demande.
    // Avance courte sur un lien tombé : de même, elle serait vide avant que ces morceaux servent.
    const short = (fluid?.leadS ?? Infinity) <= URGENT_EMPTY_IN_S;
    const fell = this.policy?.settled === true && (linkBps === null || (short && linkBps < needBps));
    const alone = playing !== null || given !== undefined || fell || this.silent() || this.starved(linkBps);
    if (!playing) fluid?.yieldLink(true, alone);
    const preparation: Preparation = { step, state: "running", opened: null, startedAt: performance.now(), readyMs: null, cancelled: false, abort: new AbortController(), raising, ...(given ? { given } : {}) };
    this.preparation = preparation;
    this.clearTheWay();
    this.host.log().note(`${raising ? "montée" : "allégée"} préparée d'avance à ${Math.round(this.lastHead)} s : ${mbps(step.targetBps)} Mb/s (${mbps(linkBps)}/${mbps(needBps)})`);
    let waitedMs = 0;
    let lead = fluid?.leadS ?? 0;
    const limit = setInterval(() => {
      if (!this.silent()) waitedMs += ASK_AGAIN_MS;
      if (waitedMs >= PREPARE_LIMIT_MS) this.failed(preparation, "trop long");
      // Six morceaux déjà partis tenaient un lien tombé à 0,5 : la demande n'a pas eu de réponse en 48 s (28/12/2026). Une avance
      // qui monte dit au contraire que le lien suffit, et qu'il ne faut rien couper.
      const melting = !!fluid && fluid.leadS < lead && fluid.leadS <= SILENT_LEAD_S;
      lead = fluid?.leadS ?? 0;
      if (preparation.cancelled || preparation.state !== "running") return;
      if (melting && !this.playing && performance.now() - preparation.startedAt >= CROWDED_MS) {
        fluid.yieldLink(true, true);
      }
    }, ASK_AGAIN_MS);
    void this.insist(preparation)
      .then((opened) => {
        if (preparation.cancelled || this.closed || preparation.state === "failed") return opened.stop();
        preparation.opened = opened;
        preparation.state = "ready";
        this.dropSpare();
        preparation.readyMs = Math.round(performance.now() - preparation.startedAt);
        this.host.trace(`version allégée prête en ${preparation.readyMs} ms (${opened.session.video.mime}, ${opened.session.audio?.mime ?? "sans son"})`);
      })
      .catch((error: unknown) => {
        this.failed(preparation, error instanceof Error ? error.message : String(error), networkError(error));
        // Une version déjà prête, elle, convient toujours.
        if (error instanceof LightUnfit && !preparation.cancelled && !preparation.raising && !this.spare) this.failures = MAX_FAILURES;
      })
      .finally(() => {
        clearInterval(limit);
        // Remplacée en route : c'est à la suivante de rendre le lien.
        if (!this.playing && (this.preparation === preparation || !this.preparation)) fluid?.yieldLink(false);
        // Reprise de l'ouverture : rien ne joue, et le lien est toujours aussi lent. Sinon la règle décide, sur ce qu'il montre.
        if (given && preparation.state === "ready" && this.preparation === preparation && fluid && fluid.leadS <= STALLED_LEAD_S && this.hopeless()) void this.goLight(true);
        // L'avance courte n'attend pas le tour suivant.
        if (preparation.state === "ready") this.tick();
      });
  }

  private backToSpare(): void {
    if (!this.spare) return;
    if (this.preparation) giveUp(this.preparation);
    this.preparation = this.spare;
    this.spare = null;
  }
  private dropSpare(): void {
    this.spare?.opened?.stop();
    this.spare = null;
  }

  /** Le palier d'en dessous : de ce qui joue, sinon de ce qui est prêt, avec le plancher d'une première version. */
  private lighter(bps: number | null, needBps: number | null, prepared: LighterStep | null, proven = false): LighterStep | null {
    const { playing } = this;
    // Rien ne se mesure, et une version plus légère vient de se perdre sur ce lien : 1,5 n'y passerait pas mieux.
    if (!playing && !prepared && bps === null && this.lost) return this.lost;
    return playing ? nextLighter(bps, needBps, prepared ?? playing.step) : firstLighter(bps, needBps, prepared, { proven, starved: this.starved(bps) });
  }

  /** Le palier d'une première version perdue sur une panne du lien. */
  private lost: LighterStep | null = null;

  private failed(preparation: Preparation, why: string, network = false): void {
    if (preparation.cancelled || preparation.state !== "running") return;
    preparation.state = "failed";
    preparation.abort.abort();
    const now = performance.now() / 1000;
    // Une montée manquée ne dit rien de ce que cette bascule sait faire : elle attend, sans prendre le tour d'une descente.
    if (preparation.raising) this.policy?.raiseFailed(now);
    else if (network && (this.host.playback()?.fluid?.leadS ?? Infinity) <= NEARLY_STOPPED_S) {
      this.restarted = false;
      this.lost = preparation.step;
      this.policy?.prepareFailed(now, REST_WHEN_STOPPED_S);
    } else {
      this.failures += 1;
      this.policy?.prepareFailed(now);
    }
    this.host.log().note(`préparation ${preparation.raising ? "d'une montée" : "allégée"} en échec (${why.slice(0, 80)})`);
  }

  /** La montée est abandonnée, la version qui joue continue. */
  private dropRaise(why: string): void {
    this.policy?.raiseFailed(performance.now() / 1000);
    this.cancel(why);
  }

  /** Rien n'arrive : tentatives en échec, ou trop peu reçu pour mesurer quoi que ce soit. */
  private silent(): boolean {
    return this.unstable() || this.linkBps() === null || this.link().quiet;
  }

  private async insist(preparation: Preparation): Promise<Opened> {
    for (;;) {
      try {
        return await this.open(preparation);
      } catch (error) {
        // Celle de l'ouverture ne convient plus : sa séance est rendue, et on demande la nôtre, sans compter d'échec.
        if (preparation.given && !preparation.cancelled && preparation.state === "running" && !this.closed) {
          preparation.given = undefined;
          continue;
        }
        if (!networkError(error) || !this.silent() || preparation.cancelled || preparation.state !== "running" || this.closed) throw error;
        await new Promise((resolve) => setTimeout(resolve, ASK_AGAIN_MS));
      }
    }
  }

  private async open({ step, raising, abort, track, given }: Preparation): Promise<Opened> {
    const { host } = this;
    const fluid = host.playback()?.fluid;
    if (!fluid) throw new Error("lecteur parti");
    // Là où la version allégée commencera : au bout de ce qui est déjà là. L'encodeur part de cet endroit.
    const at = track === undefined ? fluid.joinTargetS : fluid.headS;
    const own = soundAsked((track === undefined ? null : fluid.soundOf(track)) ?? fluid.sound);
    const aac = own && { codec: "aac", copied: false };
    const ask = (sound: typeof own) => host.negotiate(step, at, sound, AbortSignal.timeout(this.silent() ? ASK_LIMIT_MS : PREPARE_LIMIT_MS));
    const { manifestUrl, stop } = given ?? (await ask((this.rebuilt && track === undefined) || lighterAudioBps(step.targetBps) !== null ? aac : own).catch((error: unknown) => {
      // Une descente vaut une coupure courte ; une montée, jamais.
      if (error instanceof SoundTooHeavy && !raising) return ask(aac);
      throw error;
    }));
    if (abort.signal.aborted) {
      stop();
      throw new Error("préparation rendue");
    }
    // Le lien répond : le segment dépassé n'est pas coupé, il est trop lourd, et prendrait la place de celui-ci.
    if (this.spare?.overtaken && !this.spare.arrived) this.spare.opened?.session.abandon();
    let session: LightSession;
    try {
      // L'original suspendu, la position sera rechargée au bout de ce qui reste : ce segment-là servira, autant le garder.
      const from = this.cut ? fluid.joinTargetS + Math.max(0, Math.min(fluid.leadS, SEGMENT_S) - STALLED_LEAD_S) : at;
      session = await LightSession.open(manifestUrl, from, { peek: !this.cut, signal: abort.signal });
    } catch (error) {
      stop();
      throw error;
    }
    this.known.set(session, { step, at: null });
    const opened: Opened = {
      from: at,
      step,
      session,
      stop: () => {
        session.close();
        stop();
      },
    };
    const refusal = refusalOf(session, fluid.sound);
    if (refusal) {
      opened.stop();
      throw new LightUnfit(refusal);
    }
    return opened;
  }

  private cancel(why: string): void {
    this.dropSpare();
    if (this.holding && !this.playing) this.host.playback()?.fluid?.yieldLink(false);
    this.holding = false;
    const { preparation } = this;
    if (!preparation) return;
    giveUp(preparation);
    this.preparation = null;
    this.host.log().note(`préparation allégée rendue (${why})`);
  }

  // ——— basculer ———

  /**
   * L'ouverture a été si lente qu'une version allégée se prépare déjà, et le lecteur vient de s'ouvrir : elle est lue ici. Jetée,
   * il fallait attendre huit secondes, puis tout redemander : première image à 42 s sur une 4G de 3 Mb/s, pour une version prête à 15
   * (iPhone, 28/12/2026). Seulement sur un lien qui ne porte pas le quart du film : au-dessus, l'original a peut-être de quoi partir.
   */
  adopt(step: LighterStep, given: Negotiated): boolean {
    const fluid = this.host.playback()?.fluid;
    const needBps = this.host.needBps();
    if (!this.usable || !fluid || !needBps || this.busy || this.change || this.playing || this.preparation || fluid.leadS > STALLED_LEAD_S) return false;
    this.prepare(null, needBps, step, given);
    return true;
  }

  /** Un blocage visible, ou un saut sans image : si une version allégée est prête, elle est prise tout de suite. */
  urgent(): boolean {
    if (!this.usable) return false;
    // Plus lourde que celle qui se bloque : la prendre maintenant serait le contraire de ce qu'il faut.
    if (!this.busy && this.preparation?.raising) this.dropRaise("le film se bloque");
    if (this.busy || this.change || this.preparation?.state === "running") return true;
    if (this.preparation?.state === "ready") {
      void this.goLight(true);
      return true;
    }
    if (this.playing) return true;
    const needBps = this.host.needBps();
    if (!needBps) return false;
    // Rien de prêt : la préparation part maintenant, et le tour qui la trouve prête sans avance recharge la position.
    this.prepare(this.stepBps(), needBps);
    return this.preparation !== null;
  }

  private async goLight(reload: boolean): Promise<void> {
    const preparation = this.preparation;
    const opened = preparation?.opened;
    const fluid = this.host.playback()?.fluid;
    if (this.busy || !preparation || !opened || !fluid) return;
    this.busy = true;
    this.holding = false;
    const before = this.playing;
    const from = fluid.leadS;
    let loadMs: number | null = null;
    /** Ce qui la remplace, son segment ne passant pas. */
    let instead: Overtaken | null = null;
    const { raising } = preparation;
    const rebuild = fluid.needsRebuild(opened.session);
    if (!before) fluid.yieldLink(true, true);
    try {
      if (rebuild && raising) return this.dropRaise("le son changerait de codec");
      // Une source refaite se voit : pas tant qu'il reste de quoi jouer. Ses segments, eux, se chargent dès maintenant.
      if (rebuild && !reload && from > RELOAD_LEAD_S) {
        fluid.warmReload(opened.session);
        this.holding = true;
        return;
      }
      // Le segment du raccord d'abord : tant qu'il n'est pas là, l'original continue de jouer et de se charger.
      if (!reload && !rebuild) {
        const index = fluid.joinIndex(opened.session);
        // Une image clé allégée trop loin ou trop près : le tour suivant regardera de nouveau, l'avance fond.
        if (index === null) {
          if (raising) return;
          if (from > RELOAD_LEAD_S) {
            fluid.warmReload(opened.session);
            this.holding = true;
            return;
          }
          reload = true;
        } else {
          const askedAt = performance.now();
          // Sans limite : le segment a ses propres essais. Une coupure de vingt-cinq secondes faisait jeter ici une version
          // prête, au moment où elle seule pouvait repartir (28/12/2026).
          instead = await this.overtakenBy(preparation, opened, index);
          if (instead && raising) this.dropRaise("le lien est retombé");
          if (instead) return;
          loadMs = Math.round(performance.now() - askedAt);
          this.host.log().note(`segment allégé de ${Math.round(opened.session.segments[index].at)} s en ${(loadMs / 1000).toFixed(1)} s (encodé depuis ${Math.round(opened.from)} s)`);
        }
      }
      if (this.closed || preparation.cancelled || this.host.playback()?.fluid !== fluid) return;
      // L'avance s'est vidée pendant l'attente : plus rien à raccorder, la position est rechargée.
      reload ||= fluid.leadS <= STALLED_LEAD_S;
      if (raising && reload) return this.dropRaise("l'avance s'est vidée");
      if (reload || rebuild) {
        instead = this.tooHeavyNow(preparation);
        if (instead) return;
      }
      // Le lien est revenu pendant que ce segment se chargeait : la version reste prête, l'original continue.
      if (!before && !reload && this.recovered()) return;
      // Arrêté, il n'y a rien à perdre à attendre ici le segment de la tête, et tout à gagner à pouvoir y renoncer : une fois la
      // position rechargée, une version trop lourde ne cédait sa place qu'après son premier segment (28/12/2026).
      // Sous 1,5, plus grand-chose à quoi renoncer : autant couper tout de suite l'original, qui prend encore la moitié du lien.
      // Une coupure, elle, est l'affaire du lecteur : il la tient, et repart au retour du lien.
      if (reload && !rebuild && preparation.step.targetBps >= LIGHTER_FLOOR_BPS && !this.unstable()) {
        const index = segmentIndexAt(opened.session.segments, this.host.video()?.currentTime ?? 0);
        instead = await this.overtakenBy(preparation, opened, index).catch((error: unknown) => {
          if (networkError(error)) return null;
          throw error;
        });
        if (instead) return;
        if (this.closed || preparation.cancelled || this.host.playback()?.fluid !== fluid) return;
      }
      // Le lien est revenu pendant l'attente de ce segment : rien n'a encore joué, l'original part plus vite que ce rechargement.
      if (!before && this.policy?.led === false && this.recovered()) return;
      // Rendue pendant que la lecture en cours s'arrête (la piste change) : sa séance est déjà fermée, elle ne doit plus prendre la place.
      const cancelled = () => preparation.cancelled;
      const change = rebuild ? () => rebuildOn(fluid, opened.session, { cancelled }) : () => fluid.toLight(opened.session, reload, cancelled);
      const joined = await this.joined(fluid, change, () => {
        this.playing = opened;
        this.cut = false;
        this.segments.begin(opened, loadMs);
        this.rebuilt ||= rebuild;
        this.preparation = null;
        before?.stop();
        // Fermé pendant l'attente : personne d'autre n'arrêterait cet encodage.
        if (this.closed) opened.stop();
      });
      if (!joined) {
        // Refusée au moment de passer (un saut, une coupure) : la préparation reste, elle resservira. L'original se tait jusque-là :
        // rendu puis repris à chaque tour, il redemandait six morceaux toutes les demi-secondes.
        this.holding = this.playing === null;
        return;
      }
      this.known.set(opened.session, { step: opened.step, at: fluid.lastJoin?.joinAt ?? null });
      this.policy?.switchedToLight(performance.now() / 1000, raising);
      if (raising) this.counts.raised += 1;
      else this.counts.down += 1;
      if (rebuild) this.counts.rebuilt += 1;
      else if (reload) this.counts.reloads += 1;
      this.lightSince ??= performance.now();
      this.failures = 0;
      this.restarted = false;
      this.lost = null;
      this.host.changed("light");
      this.note(rebuild ? "reconstruite" : reload ? "rechargée" : raising ? "montée" : "allégée", opened.step, from, preparation.readyMs, before?.step);
    } catch (error) {
      if (raising) this.policy?.raiseFailed(performance.now() / 1000);
      // Rendue en route (un changement de piste) : ses téléchargements coupés ne disent rien d'elle.
      else if (!preparation.cancelled) this.failures = error instanceof LightUnfit ? MAX_FAILURES : this.failures + 1;
      if (!preparation.cancelled) this.host.log().note(`bascule fluide impossible (${(error instanceof Error ? error.message : String(error)).slice(0, 80)})`);
      if (this.preparation === preparation && this.playing !== opened) this.cancel("raccord impossible");
    } finally {
      if (!this.playing && !this.holding) fluid.yieldLink(false);
      this.busy = false;
      const needBps = this.host.needBps();
      if (instead && needBps && !this.closed && this.preparation === preparation) this.prepare(instead.bps, needBps, instead.step);
    }
  }

  /**
   * Attend le segment du raccord. Rend de quoi le remplacer s'il ne passera pas à temps et qu'une version plus légère arriverait avant : le
   * lien a continué de tomber, et l'attente n'avait pas de fin (28/12/2026). `null` : le segment est là. Une montée cède aussi dès
   * que la version qui joue y perd son avance.
   */
  private async overtakenBy(preparation: Preparation, opened: Opened, index: number): Promise<Overtaken | null> {
    const { session, step } = opened;
    const began = performance.now();
    const arrived = session.bytes(index).then(() => true);
    arrived.catch(() => {});
    const head = this.host.video()?.currentTime ?? 0;
    for (;;) {
      if (await Promise.race([arrived, new Promise<false>((resolve) => setTimeout(() => resolve(false), TICK_MS))])) return null;
      // Un saut : ce segment n'est plus celui qu'il faut, le changement le verra.
      if (Math.abs((this.host.video()?.currentTime ?? head) - head) > JUMP_S + (performance.now() - began) / 500) return null;
      const drained = preparation.raising && ((this.host.playback()?.fluid?.leadS ?? 0) < STAGE_ABORT_LEAD_S || this.unstable());
      if (preparation.overtaken || preparation.cancelled || this.closed || (this.unstable() && !drained)) continue;
      const { bps: lowest, quiet } = this.link();
      const waitedS = (performance.now() - began) / 1000;
      // Une montée suit un creux, que la moyenne de quinze secondes porte encore : 14 Mb/s refusés « pour 3,1 » sur un lien revenu à 60, et
      // l'attente doublée (28/12/2026). Elle se juge sur ce qui est venu depuis sa demande, une fois ces deux secondes passées.
      const seen = !preparation.raising ? lowest : waitedS * 1000 >= LATEST_MS ? this.latestBps() : null;
      const { duration } = session.segments[index];
      const bits = (session.mediaBps ?? step.targetBps) * duration;
      // Rien n'arrive, de personne : lien coupé, ou si lent qu'aucun morceau n'aboutit. Attendre une mesure figeait le film
      // trente secondes sur 2,3 Mb/s demandés à un lien de 0,8 (28/12/2026).
      const unseen = quiet && waitedS >= unseenLimitS(bits);
      const bps = unseen ? unseenBps(bits, waitedS) : seen;
      const lower = preparation.raising ? (this.playing?.step ?? null) : this.lighter(bps, this.host.needBps(), step, true);
      // La version qui joue n'a rien à préparer : une montée que le lien ne porte déjà plus est rendue tout de suite. Comparée à une version
      // à refaire, une montée à 14 Mb/s était gardée sur un lien retombé à 7.
      // Rien n'en vient non plus au bout de `STUCK_S` : l'avance pleine, la version qui joue n'attend rien et le lien ne paraît pas muet.
      const tooMuch = preparation.raising && (bps === null ? waitedS >= STUCK_S : !quiet && bps < bits / duration);
      if (!drained && !tooMuch && !(unseen && lower) && (quiet || !overtaken(bps, duration, step.targetBps, lower?.targetBps ?? null, waitedS))) continue;
      preparation.overtaken = true;
      arrived.then(
        () => (preparation.arrived = true),
        () => {}
      );
      // Il prendrait le lien à celle qui le remplace. Sauf si plus rien n'arrive : après une coupure, il peut passer le premier.
      if (!unseen || preparation.raising) session.abandon();
      this.host.log().note(`segment allégé trop lourd (${mbps(step.targetBps)} Mb/s pour ${unseen ? "moins de " : ""}${mbps(bps)})`);
      return { bps, step: lower };
    }
  }

  /**
   * Avant de recharger la position, donc sans rien à perdre : la version prête passerait-elle encore ? Choisie juste avant la
   * chute, elle pesait 12 Mb/s sur un lien de 0,5 : 75 s par segment, le film arrêté. Une fois seulement (`overtaken`).
   */
  private tooHeavyNow(preparation: Preparation): Overtaken | null {
    if (preparation.overtaken || this.unstable()) return null;
    const { bps, quiet } = this.link();
    const lower = this.lighter(bps, this.host.needBps(), preparation.step);
    if (quiet || !overtaken(bps, segmentS(preparation.opened?.session), preparation.step.targetBps, lower?.targetBps ?? null, 0)) return null;
    preparation.overtaken = true;
    this.host.log().note(`version prête trop lourde (${mbps(preparation.step.targetBps)} Mb/s pour ${mbps(bps)})`);
    return { bps, step: lower };
  }

  /** Lit l'original à côté ; s'il arrive nettement plus vite qu'il ne se joue, y revient. */
  private async goBack(why: string): Promise<void> {
    const fluid = this.host.playback()?.fluid;
    const video = this.host.video();
    if (this.busy || !fluid || !video || !this.playing) return;
    this.busy = true;
    const was = this.playing.step;
    const forced = !this.host.allowed();
    this.trying = true;
    this.counts.tries += 1;
    const began = performance.now();
    const tookS = () => (performance.now() - began) / 1000;
    let read = 0;
    let readBytes = 0;
    /** Ce que le premier morceau avait coûté au lien. */
    const first: { wire: number; tookS: number }[] = [];
    /** L'essai a réussi : l'original préparé attend son tour, plus rien ne l'arrête qu'un saut. */
    let proven = false;
    const watch = setInterval(() => {
      // Tombé sous le besoin, le lien ne prouvera plus rien : un essai commencé juste avant une chute mangeait vingt secondes d'avance.
      const fell = tookS() * 1000 > LATEST_MS && (this.latestBps() ?? Infinity) < (this.host.needBps() ?? 0);
      if (this.closed || this.change || video.seeking || (!forced && !proven && (fell || fluid.leadS < STAGE_ABORT_LEAD_S || tookS() > STAGE_LIMIT_S))) fluid.cancelStage();
    }, 250);
    try {
      const enough = await fluid
        .stage((seconds, bytes) => {
          read = seconds;
          readBytes = bytes;
          if (first.length === 0) first.push({ wire: this.wireBytes(tookS()), tookS: tookS() });
          return seconds >= STAGE_SECONDS || bytes >= STAGE_MAX_BYTES;
        })
        .catch(() => false);
      const stageS = tookS();
      // Le lien se juge sur tout ce qui y est passé, au poids moyen du film ou de la scène lue si elle pèse plus. La version allégée se
      // charge à côté : à 13 Mb/s sur un lien de 30, sa part ignorée faisait échouer chaque essai d'un film de 20. Et une scène calme à
      // 6 Mb/s se lisait assez vite sur un lien de 14, d'où le film repartait pour s'arrêter plus loin (28/12/2026).
      const sceneBps = Math.max(this.host.needBps() ?? Infinity, read > 0 ? (readBytes * 8) / read : 0);
      const wire = this.wireBytes(stageS);
      const wireS = (wire * 8) / sceneBps;
      const carried = FluidPolicy.carries(wireS, stageS, first.map((f) => ({ seconds: (f.wire * 8) / sceneBps, tookS: f.tookS }))[0]);
      if (!enough || this.closed || (!forced && !carried)) {
        fluid.cancelStage();
        // Lu surtout en mémoire, l'essai n'a rien montré du lien, ni en bien ni en mal.
        this.policy?.stageFailed(performance.now() / 1000, this.change !== null || wireS >= STAGE_NEAR * stageS || wire < readBytes / 2 || this.silent());
        this.host.log().note(`retour à l'original remis (${read.toFixed(1)} s lues en ${stageS.toFixed(1)} s, ${why})`);
        return;
      }
      const from = fluid.leadS;
      // Le son d'origine revient avec l'original : là où un tampon ne change pas de codec, la source est refaite, et attend elle-même
      // que la tête arrive à ce qui est préparé.
      const rebuild = fluid.needsRebuild(null);
      proven = rebuild;
      // L'image clé préparée est devant : la version allégée joue jusqu'à elle.
      const until = performance.now() + JOIN_LIMIT_MS;
      let joined = false;
      while (!joined && !this.closed && !this.change && performance.now() < until && fluid.stageAhead) {
        joined = await this.joined(fluid, () => (rebuild ? rebuildOn(fluid, null) : fluid.toOriginal()), () => {
          this.playing?.stop();
          this.playing = null;
          this.segments.begin(null, null);
          this.rebuilt = false;
        });
        if (!joined) await new Promise((resolve) => setTimeout(resolve, 200));
      }
      if (!joined) {
        fluid.cancelStage();
        this.policy?.stageFailed(performance.now() / 1000, this.change !== null);
        this.host.log().note("retour à l'original manqué");
        return;
      }
      this.policy?.switchedToOriginal(performance.now() / 1000);
      this.counts.up += 1;
      if (rebuild) this.counts.rebuilt += 1;
      if (this.lightSince !== null) this.lightMs += performance.now() - this.lightSince;
      this.lightSince = null;
      this.host.changed("original");
      this.note(rebuild ? "originale (reconstruite)" : "originale", null, from, Math.round(stageS * 1000), was);
    } catch (error) {
      if (error instanceof LightUnfit) this.failures = MAX_FAILURES;
      this.host.log().note(`retour à l'original impossible (${(error instanceof Error ? error.message : String(error)).slice(0, 80)})`);
      this.policy?.stageFailed(performance.now() / 1000);
    } finally {
      clearInterval(watch);
      this.trying = false;
      this.busy = false;
    }
  }

  // ——— changer de piste ———

  /**
   * Le spectateur change de piste pendant une version allégée : la même version est demandée au serveur avec l'autre son, puis la source
   * est refaite dessus. L'image reste jusque-là, sur ce qui est déjà chargé. Avant, le film passait au lecteur serveur : sur iPhone, la
   * page se rechargeait, vingt secondes sans image (28/12/2026). L'original, lui, prendra cette piste à l'essai du retour.
   */
  changeTrack(track: number): Promise<TrackChange> {
    // La piste déjà cochée, ou déjà demandée : rien à défaire de ce qui se prépare.
    if (this.change?.track === track) return this.change.done;
    if (!this.change && this.host.playback()?.fluid?.track === track) return Promise.resolve("unchanged");
    this.change?.abort.abort();
    const own = { track, abort: new AbortController(), done: Promise.resolve<TrackChange>("replaced") };
    this.change = own;
    return (own.done = this.runChange(track, own.abort.signal, () => this.closed || this.change !== own));
  }

  private async runChange(track: number, asked: AbortSignal, replaced: () => boolean): Promise<TrackChange> {
    /** Le lien est tombé et une plus légère se préparait : autant demander celle-là. */
    const lower = (this.preparation?.raising ? null : this.preparation?.step) ?? (this.playing ? null : this.changing?.step) ?? null;
    this.cancel("la piste change");
    let mine = false;
    let accepted = false;
    let late = false;
    try {
      // Un passage ou un essai en cours se retire de lui-même, coupé dans ce qu'il attend.
      while (this.busy && !replaced()) {
        if (this.trying) this.host.playback()?.fluid?.cancelStage();
        await pause(50);
      }
      if (replaced()) return "replaced";
      const fluid = this.host.playback()?.fluid;
      const before = this.playing;
      const step = lower ?? before?.step;
      if (!fluid || !step) return "original";
      if (fluid.track === track) return "unchanged";
      this.busy = mine = true;
      const from = fluid.leadS;
      const began = performance.now();
      const preparation: Preparation = { step, state: "running", opened: null, startedAt: began, readyMs: null, cancelled: false, abort: new AbortController(), raising: false, track };
      const { signal } = preparation.abort;
      // Acceptée, elle joue : la demande suivante ne la coupe plus, elle la remplacera comme n'importe quelle version.
      const abandon = () => {
        if (accepted) return;
        preparation.cancelled = true;
        preparation.abort.abort();
      };
      asked.addEventListener("abort", abandon, { once: true });
      this.changing = preparation;
      this.cut = false;
      const hush = () => (before ? fluid.suspendLight(true) : fluid.suspendOriginal(true));
      const hushed = hush();
      this.host.log().note(`piste ${track} demandée à ${Math.round(fluid.headS)} s : ${mbps(preparation.step.targetBps)} Mb/s, ${from.toFixed(1)} s d'avance`);
      const limit = this.trackLimit(preparation, hushed ? null : hush);
      try {
        const opened = await unlessAborted(this.insist(preparation), signal, (late) => late.stop());
        preparation.opened = opened;
        preparation.readyMs = Math.round(performance.now() - began);
        while (!accepted && !signal.aborted && !replaced()) {
          const change = () => rebuildOn(fluid, opened.session, { track, cancelled: () => signal.aborted });
          await this.joined(fluid, change, () => {
            accepted = true;
            clearInterval(limit);
            this.playing = opened;
            this.segments.begin(opened, null);
            // Le tampon a désormais le son de celle-ci : c'est lui que les suivantes garderont (`soundAsked`).
            this.rebuilt = false;
            before?.stop();
            if (this.closed) opened.stop();
          });
          if (!accepted) await pause(200);
        }
        if (replaced()) return "replaced";
        if (!accepted) throw new Error("trop long");
        this.known.set(opened.session, { step: opened.step, at: fluid.lastJoin?.joinAt ?? null });
        if (before) this.policy?.trackChanged(performance.now() / 1000);
        else {
          this.policy?.switchedToLight(performance.now() / 1000);
          this.counts.down += 1;
          this.lightSince ??= performance.now();
        }
        this.counts.rebuilt += 1;
        this.host.changed("light");
        this.note(`reconstruite sur la piste ${track}`, opened.step, from, preparation.readyMs, before?.step);
        return "done";
      } finally {
        clearInterval(limit);
        late = preparation.state === "failed" && !asked.aborted;
        if (!accepted) preparation.opened?.stop();
      }
    } catch (error) {
      if (replaced()) return "replaced";
      this.host.log().note(`piste ${track} impossible ici (${(error instanceof Error ? error.message : String(error)).slice(0, 80)})`);
      // Le délai est passé sans réponse : l'original, reconstruit sur ce lien-là, ne partirait pas non plus.
      return this.playing || (late && !this.recovered()) ? "failed" : "original";
    } finally {
      if (mine) this.busy = false;
      if (!replaced()) {
        this.change = null;
        // Renoncé, ou revenu à la piste qui joue : elle reprend où elle en était.
        this.changing = null;
        const fluid = this.host.playback()?.fluid;
        if (!accepted && this.playing) fluid?.suspendLight(false);
        else if (!accepted) fluid?.suspendOriginal(false);
      }
    }
  }

  /** Au bout de ce temps, le lecteur serveur portera la piste. Ni une page cachée ni une coupure ne comptent comme de la lenteur. */
  private trackLimit(preparation: Preparation, hush: (() => boolean) | null): ReturnType<typeof setInterval> {
    let [waitedMs, silentMs] = [0, 0];
    return setInterval(() => {
      // Un passage tout juste accepté, pas encore posé, refuse la suspension : ce qui joue gardait la moitié du lien, et la nouvelle piste
      // courait derrière la tête, vingt-cinq secondes à 3 Mb/s (Chromium, 29/12/2026).
      if (hush?.()) hush = null;
      if (this.host.blocked()) return;
      if (this.silent()) silentMs += TICK_MS;
      else waitedMs += TICK_MS;
      if (waitedMs < TRACK_LIMIT_MS && silentMs < TRACK_SILENT_LIMIT_MS) return;
      preparation.state = "failed";
      preparation.abort.abort();
    }, TICK_MS);
  }

  /**
   * Le changement est accepté, puis posé par le segment suivant. Dès qu'il est accepté, le lecteur lit la nouvelle source :
   * il n'y a plus de retour en arrière, même si ce segment tarde. L'avoir cru fermait la version allégée sous le lecteur, et
   * le film partait au lecteur serveur (3 Mb/s après une coupure, 28/12/2026). Un segment qui ne vient jamais est l'affaire
   * de `MseSource`, comme pour l'original.
   */
  private async joined(fluid: NonNullable<RemuxPlayback["fluid"]>, change: () => Promise<boolean>, accepted: () => void): Promise<boolean> {
    const { joins } = fluid;
    const asked = this.change;
    if (!(await change())) return false;
    accepted();
    const until = performance.now() + JOIN_LIMIT_MS;
    while (fluid.joins === joins && !this.closed && this.change === asked && !fluid.gone && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 50));
    this.worstJoinMs = Math.max(this.worstJoinMs, fluid.lastJoin?.tookMs ?? 0);
    return true;
  }

  private note(to: string, step: LighterStep | null, leadS: number, readyMs: number | null, was?: LighterStep): void {
    const { host } = this;
    const join = host.playback()?.fluid?.lastJoin ?? null;
    host.log().note(`source ${to}${step ? ` ${mbps(step.targetBps)} Mb/s` : ""}${was ? ` après ${mbps(was.targetBps)}` : ""} à ${Math.round(join?.joinAt ?? this.lastHead)} s, ${leadS.toFixed(1)} s d'avance`);
    host.report({
      to: step ? "light" : "original",
      ...(step ? { lighterMbps: stepMbps(step.targetBps), lighterTier: step.tier } : {}),
      ...(was ? { fromMbps: stepMbps(was.targetBps) } : {}),
      reloaded: to === "rechargée",
      ...(to.includes("reconstruite") ? { rebuilt: true } : {}),
      leadS: Math.round(leadS * 10) / 10,
      readyMs,
      ...(join ? { at: Math.round(join.joinAt * 10) / 10, holeMs: join.holeMs, gapMs: join.gapMs, joinMs: join.tookMs } : {}),
      recvMbps: Math.round((this.linkBps() ?? 0) / 1e5) / 10,
      needMbps: Math.round((host.needBps() ?? 0) / 1e5) / 10,
    });
  }

  /** Pour le bilan de la séance ; rien quand rien n'a changé de source. */
  fields(): Record<string, string> {
    const { down, up, tries, cancelled, reloads, raised, rebuilt } = this.counts;
    if (down + tries + cancelled === 0) return {};
    const lightS = Math.round((this.lightMs + (this.lightSince !== null ? performance.now() - this.lightSince : 0)) / 1000);
    return { fluid: `b${down} r${up} e${tries} a${cancelled} c${reloads} p${raised} k${rebuilt} s${lightS} m${Math.round(this.worstJoinMs)}` };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.change?.abort.abort();
    this.change = null;
    if (this.cut) this.host.playback()?.fluid?.suspendOriginal(false);
    this.cut = false;
    if (this.preparation) giveUp(this.preparation);
    this.playing?.stop();
    this.dropSpare();
    this.preparation = null;
    this.playing = null;
  }
}

/** Le son que le tampon reçoit aujourd'hui : son type, et s'il vient du fichier tel quel. */
export interface SoundNow {
  mime: string | null;
  copied: boolean;
}

/**
 * Le codec à demander pour le son : celui qui est déjà dans le tampon, pour que rien ne change à l'oreille ni pour le
 * décodeur. Copié par le lecteur, il l'est aussi par Jellyfin — les mêmes octets (écart mesuré : 0,00 dB). Ré-encodé
 * par le lecteur (DTS, TrueHD), Jellyfin en fait de l'AAC lui aussi (0,02 dB en 5.1).
 */
export function soundAsked({ mime, copied }: SoundNow): { codec: string; copied: boolean } | null {
  if (!mime) return null;
  const codec = /codecs="([^"]+)"/.exec(mime)?.[1].toLowerCase() ?? "";
  if (copied && codec === "ec-3") return { codec: "eac3", copied };
  if (copied && codec === "ac-3") return { codec: "ac3", copied };
  return { codec: "aac", copied: copied && codec.startsWith("mp4a") };
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Rend la main dès l'abandon, sans attendre une réponse en route ; ce qui arrive après passe par `late`. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal, late: (value: T) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const abandon = () => reject(new Error("abandonné"));
    if (signal.aborted) abandon();
    signal.addEventListener("abort", abandon, { once: true });
    work.then((value) => (signal.aborted ? late(value) : resolve(value)), reject);
  });
}

const networkError = (error: unknown) => error instanceof NetworkUnavailable || error instanceof TypeError || (error instanceof DOMException && error.name === "TimeoutError");

/** Une source qui n'a pas pu être refaite ne le sera pas mieux dans une minute : l'autre bascule a la main. */
async function rebuildOn(fluid: NonNullable<RemuxPlayback["fluid"]>, session: LightSession | null, more?: RebuildMore): Promise<boolean> {
  try {
    return await fluid.rebuild(session, more);
  } catch (error) {
    throw new LightUnfit(`reconstruction : ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Ce navigateur prend-il ces morceaux ? Un son d'un autre codec n'est plus un refus : `needsRebuild` le dit au moment de passer. */
function refusalOf(session: LightSession, sound: SoundNow): string | null {
  const Source = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource ?? MediaSource;
  if (!Source.isTypeSupported(session.video.mime)) return `image refusée ici (${session.video.mime})`;
  if (sound.mime && !session.audio) return "version allégée sans son";
  if (session.audio && !Source.isTypeSupported(session.audio.mime)) return `son refusé ici (${session.audio.mime})`;
  return null;
}
