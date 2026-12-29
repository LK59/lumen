/**
 * Quand passer en version allégée sans que le film s'arrête, et quand en revenir : préparer tôt,
 * basculer tard, annuler si le lien se remet. Pure et sans horloge : `FluidSwitch` mesure, demande, exécute.
 *
 * La règle des blocages attend qu'un arrêt se voie. Celle-ci regarde l'avance fondre.
 */

import { MIN_RECEIVED_BYTES, type LinkMeasure } from "../support/slowLink";
import { LIGHTER_FLOOR_BPS, LOW_STEP_SHARE, nextHeavier, nextLighter, type LighterStep } from "./lighter";

/** Trois secondes de suite sous le besoin : une seule mesure basse est un creux, pas une lenteur. */
export const SLOW_FOR_S = 3;
/** L'avance sera vide dans moins de ceci : c'est le temps de préparer (négociation et encodage : 3 à 13 s mesurées). */
export const PREPARE_WHEN_EMPTY_IN_S = 45;
/**
 * L'avance sous laquelle on bascule. Le raccord se fait au bout de ce qui est déjà là, donc partir plus tôt ne se voit pas
 * et n'enlève rien à l'original ; partir trop tard arrête le film. Le segment du raccord a mis 9,4 s à venir sur un lien
 * de 5 Mb/s dont la file était pleine, là où le calcul disait 1,5 (28/12/2026) : d'où douze secondes au moins.
 */
export const SWITCH_LEAD_S = 12;
export const SWITCH_LEAD_MAX_S = 18;
/** Une avance qui reste pleine dit que le lien suffit, quoi qu'en dise la mesure : elle ne voit que de petits morceaux. */
export const FULL_LEAD_S = 26;
/** Un film très lourd ne garde que huit secondes : pleine, elle l'est à cette part de ce que le tampon vise. */
const FULL_SHARE = 0.85;
/** Retombée sous cette part, elle fond pour de bon : une préparation rendue n'interdit plus d'en refaire une. */
const MELTED_SHARE = 0.75;
/** La plus légère n'est toujours pas prête : mieux vaut la première que rien. */
export const SPARE_LEAD_S = 8;
/** L'avance à l'arrêt : plus rien à raccorder, la position est rechargée. */
export const STALLED_LEAD_S = 0.6;
/**
 * Plus rien n'arrive et l'avance fond : la version allégée se demande sans attendre de mesurer. Au retour du lien, elle est la
 * première à passer ; sans elle, 25 s de coupure puis 3 Mb/s laissaient le film figé 26 s, le temps de mesurer (28/12/2026).
 */
export const SILENT_LEAD_S = 15;
/**
 * Avec plus d'avance, un silence ne presse qu'une fois plus long que ce que six morceaux d'un Mio mettent à venir au débit du film :
 * un film léger en reçoit six d'un coup, puis rien pendant dix secondes. Attendre quinze secondes d'avance laissait passer
 * vingt-cinq secondes après une chute à 0,8, et l'arrêtait avec un tampon plein au départ (28/12/2026).
 */
const READAHEAD_BITS = 6 * 1024 * 1024 * 8;
const SILENCE_SHARE = 1.3;
/**
 * Un film très lourd ne garde que 7 à 8 s d'avance sur iPhone (le tampon est plein) : trois secondes d'attente en mangent la
 * moitié. Quand tout sera vide dans moins de `URGENT_EMPTY_IN_S`, une seconde suffit (64 Mb/s sur un lien tombé à 5, 28/12/2026).
 */
export const URGENT_EMPTY_IN_S = 10;
export const URGENT_FOR_S = 1;
/**
 * Ces règles rapides attendent que l'avance se soit installée : à l'ouverture et après un saut elle est courte par nature, et
 * le lien se mesure trop bas (40 Mb/s lus 5) — un lien suffisant passait en allégée dès les premières secondes.
 */
export const SETTLED_LEAD_S = 4;
export const SETTLED_FOR_S = 5;
/** Le lien s'est remis : la préparation ne sert plus. */
export const CANCEL_AFTER_S = 30;
/** Préparation ratée : l'original continue, et on ne redemande pas tout de suite. */
export const REST_AFTER_FAILURE_S = 60;
/** Perdue sur une panne du lien, le film arrêté : la demande n'y est pour rien, et rien d'autre ne le fera repartir. */
export const REST_WHEN_STOPPED_S = 3;

/** Avant de penser au retour : le temps qu'un lien instable montre ce qu'il vaut. */
export const MIN_STAY_S = 40;
export const MAX_STAY_S = 600;
/** L'avance allégée qu'il faut pour que l'essai du retour ne coûte rien à la lecture. */
export const STAGE_LEAD_S = 12;
/** L'essai s'arrête si l'avance allégée fond jusque-là. */
export const STAGE_ABORT_LEAD_S = 7;
/** Un lien qui porte à peine l'original ne le ferait pas longtemps : il faut le lire nettement plus vite qu'il ne se joue. */
export const STAGE_RATIO = 1.3;
/** Ce que l'essai lit : assez pour juger, et l'avance avec laquelle l'original repart. */
export const STAGE_SECONDS = 8;
/** Ce qu'il faut lire après le premier morceau pour juger sans lui. */
const STAGE_STEADY_S = 3;
/** Un essai qui allait presque assez vite ne dit pas que le lien est mauvais : le suivant n'attend pas plus longtemps. */
export const STAGE_NEAR = 0.8;
export const STAGE_MAX_BYTES = 48e6;
export const STAGE_LIMIT_S = 25;
/** Sous cette part du besoin, inutile d'essayer : le lien se mesure déjà sur les segments allégés. */
const TRY_SHARE = 0.7;
/** Quand il ne reste que l'original au-dessus, un débit lu sur de courts segments suffit à l'essayer : il est lu deux fois trop bas. */
const LONE_SHARE = 0.4;
/** Le premier essai, quand la version allégée a aussitôt refait toute l'avance : le lien ne faiblissait que le temps d'un creux. */
export const EARLY_TRY_S = 15;
const REFILLED_LEAD_S = 24;
/** Un retour suivi d'une bascule en moins de ce temps était une erreur : l'attente suivante double. */
const FAILED_RETURN_S = 180;
/**
 * Une ouverture qui n'a rien donné en ce temps : l'avance ne peut pas fondre, et rien ne demandait la version allégée. Une réouverture
 * restait figée jusqu'au retour du lien (28/12/2026). Un bon lien, même mal mesuré, a de l'avance bien avant.
 */
export const OPENING_STALLED_S = 8;
/** Et sur un lien qui ne porte pas le quart du film : on prépare plus tôt, sans rien ôter à l'original (`clearTheWay`) : le lien peut encore se révéler bon. */
export const OPENING_HOPELESS_S = 4;
/** À condition de porter nettement 1,5 Mbit/s : à 1,3 mesurés, cette version-là passait mal, et il fallait redescendre, l'image figée. */
const SURE_LIGHT_BPS = 1.9e6;
/** Sous cette part du besoin, un morceau de l'original prend plus de quatre fois le temps qu'il fait jouer. */
export const HOPELESS_SHARE = 0.25;

/**
 * D'une version allégée à l'autre, ce sont les segments qui jugent : deux de suite plus lents que leur durée, ou un seul qui n'en
 * finit pas. Le débit comparé au palier attendait trois secondes sous lui, puis une avance presque vide : 107 s d'image figée en
 * cinq minutes sur un lien de 0,8 Mb/s (simulé, 28/12/2026).
 */
export const LATE_SEGMENTS = 2;
export const STUCK_S = 6;
/** Le premier après un saut attend l'encodeur, qui repart (5 s sur un gros fichier) : ce n'est pas encore le lien. */
export const STUCK_RESTART_S = 12;
/** Au-dessus de cette avance, un segment lent ne coûte rien. */
export const LATE_LEAD_S = 15;

/** Monter d'un palier : pas avant ce délai depuis le dernier changement. Une rechute dans les quatre-vingt-dix secondes le double. */
export const RAISE_AFTER_S = 20;
export const RAISE_LEAD_S = 12;
/** L'avance, trente secondes au plus, retarde d'autant la descente : à soixante, une montée perdue 45 s plus tard passait pour réussie. */
const FAILED_RAISE_S = 90;
/** La médiane de trois segments : un seul, servi d'un coup, ne dit pas ce que le lien porte. */
const RAISE_SEGMENTS = 3;

/** La pente longue : ce que l'avance a perdu en une dizaine de secondes. */
const SLIDE_S = 12;
const SLIDE_BASE_S = 6;

export type Prepared = "none" | "running" | "ready" | "failed";

export interface FluidTick {
  /** Secondes, horloge quelconque. */
  now: number;
  /** Secondes de film devant la tête. */
  leadS: number;
  /** L'avance que le tampon vise. */
  fullLeadS?: number;
  /** Le poids de la scène au bout de l'avance, pendant l'original : un lien de 25 ne porte pas une scène à 40 d'un film de 20. */
  sceneBps?: number | null;
  /** Débit pendant la réception ; `null` : trop peu reçu pour le dire. */
  linkBps: number | null;
  /** Le même, au plus bas de la moyenne et des toutes dernières secondes (`readLink`). */
  lowBps?: number | null;
  /** Presque rien n'est arrivé ces dernières secondes, quoi que dise la moyenne (`readLink`). */
  quiet?: boolean;
  /** Le lecteur n'attend aucun morceau : tampon plein. Son avance baisse sans que le lien y soit pour rien. */
  idle?: boolean;
  prepared: Prepared;
  /** Une version prête attend derrière celle, plus légère, qui se prépare. */
  spare?: boolean;
  /** Le débit d'un segment allégé, pour savoir ce que coûte le premier. */
  lightBps: number | null;
  /** Pendant une version allégée : ses segments. */
  flow?: SegmentFlow;
  /** Ce qui se prépare est une montée, pas une descente. */
  raising?: boolean;
}

export type FluidAction = "none" | "prepare" | "cancel" | "switch" | "reload" | "lower" | "raise" | "spare" | "stage";

/** Un segment allégé reçu : de la demande au dernier octet, et son débit pendant la réception. */
export interface SegmentArrival {
  durationS: number;
  tookS: number;
  /** Encodeur compris : ce que le spectateur a vraiment eu. */
  bps: number;
  /** Des en-têtes au dernier octet : ce que le lien sait faire. */
  receivingBps: number;
}
/** Les derniers segments de la version qui joue, du plus ancien au plus récent, et celui qui est en route. */
export interface SegmentFlow {
  arrivals: SegmentArrival[];
  /** Depuis combien de temps le segment en route est demandé ; 0 : aucun. */
  waitS: number;
  /** Un saut vient de faire repartir l'encodeur : ce premier segment l'attend, lui, pas le lien. */
  restarting?: boolean;
}

/** Cette version n'arrive plus aussi vite qu'elle se joue. */
export function runningLate({ arrivals, waitS, restarting }: SegmentFlow, leadS = Infinity): boolean {
  const last = arrivals.slice(-LATE_SEGMENTS);
  // Deux fois sa durée : six secondes pour les segments de trois que le serveur rend ici.
  const stuckS = Math.max(STUCK_S, 2 * (last.at(-1)?.durationS ?? 0));
  // Le film presque arrêté, deux secondes de plus à attendre se voient.
  return waitS > (restarting ? STUCK_RESTART_S : leadS <= NEARLY_STOPPED_S ? UNSEEN_MIN_S : stuckS) || (last.length === LATE_SEGMENTS && last.every((a) => a.tookS > a.durationS));
}

/** Ce qu'on suppose du lien quand un segment n'arrive pas : de quoi porter 1,5 Mbit/s, pas mieux. */
const PENDING_MAX_BPS = 3e6;

/**
 * La lecture honnête du lien, pour descendre : le dernier segment, ou celui en route s'il fait déjà pire. `weightBps` : le débit
 * réel de cette version, donc le poids attendu d'un segment. La meilleure mesure (`bestBps`) promettait trois fois trop après une
 * chute, et la version choisie ne passait pas plus que celle d'avant.
 */
export function recentBps({ arrivals, waitS }: SegmentFlow, weightBps: number, segmentS = 3): number | null {
  const last = arrivals.at(-1)?.bps ?? null;
  // Rien n'en est arrivé : ce calcul est un plafond. Pris au mot, il menait de 12 à 0,35 en quatre versions, 13 s chacune.
  const pending = waitS > segmentS ? unseenBps(weightBps * segmentS, waitS) : null;
  return last === null || pending === null ? (last ?? pending) : Math.min(last, pending);
}

/** La lecture généreuse, pour monter : la médiane des trois derniers segments, le temps de l'encodeur mis à part. */
export function sustainedBps({ arrivals, waitS }: SegmentFlow): number | null {
  // Celui en route tarde déjà : les trois d'avant disent un lien qui n'est plus. Sans cela, 14 Mb/s étaient demandés en pleine chute.
  if (waitS > (arrivals.at(-1)?.durationS ?? 0)) return null;
  const last = arrivals.slice(-RAISE_SEGMENTS).map((a) => a.receivingBps);
  return last.length < RAISE_SEGMENTS ? null : last.sort((a, b) => a - b)[RAISE_SEGMENTS >> 1];
}

/** Les trois derniers segments sont arrivés deux fois plus vite qu'ils ne se jouent. */
function effortless({ arrivals, waitS }: SegmentFlow): boolean {
  const last = arrivals.slice(-RAISE_SEGMENTS);
  return last.length === RAISE_SEGMENTS && last.every((a) => a.tookS <= a.durationS / 3) && waitS <= last[0].durationS / 3;
}

/** Un filet d'octets se mesure quand il a coulé assez longtemps. En dessous, plus rien n'arrive. */
const TRICKLE_BYTES = 64 * 1024;
const TRICKLE_MS = 1000;

export interface LinkReading {
  bps: number | null;
  quiet: boolean;
}

/**
 * Le lien, d'après sa moyenne et ses toutes dernières secondes : la plus basse des deux. Après une chute nette, la moyenne
 * disait encore 34 Mb/s sur un lien de 5 : la version choisie ne passait pas (28/12/2026). Une réception trop brève pour être
 * mesurée est un lien rapide, pas un silence.
 */
export function readLink(average: LinkMeasure | null, recent: LinkMeasure | null): LinkReading {
  const bpsOf = (m: LinkMeasure) => (m.bytes * 8) / (m.receivingMs / 1000);
  const slow = average && average.receivingMs >= 1000 && average.bytes >= MIN_RECEIVED_BYTES ? bpsOf(average) : null;
  // Peu d'octets, mais étalés : c'est un lien très lent, et il se mesure. Écartés, un lien tombé à 0,5 Mb/s gardait la moyenne
  // d'avant sa chute, et la version choisie pesait 12 Mb/s (28/12/2026).
  const enough = recent && ((recent.receivingMs >= 200 && recent.bytes >= MIN_RECEIVED_BYTES) || (recent.receivingMs >= TRICKLE_MS && recent.bytes >= TRICKLE_BYTES));
  const fast = enough ? bpsOf(recent) : null;
  const bps = slow === null || fast === null ? slow : Math.min(slow, fast);
  return { bps, quiet: recent !== null && recent.bytes < TRICKLE_BYTES };
}

/** Dans combien de temps l'avance est vide, à ce débit. */
export function emptyInS(leadS: number, linkBps: number, needBps: number): number {
  return linkBps >= needBps ? Infinity : leadS / (1 - linkBps / needBps);
}

/** L'avance à laquelle basculer : plus le premier segment allégé met de temps à venir, plus tôt il faut partir. */
export function switchLeadS(linkBps: number | null, lightBps: number | null): number {
  // Le premier segment partage encore le lien avec le morceau d'original en route.
  const loadS = linkBps && lightBps ? (2 * 3 * lightBps) / linkBps : 3;
  return Math.min(SWITCH_LEAD_MAX_S, Math.max(SWITCH_LEAD_S, 8 + loadS));
}

/** Le temps de préparer une version plus légère, avant que son premier morceau se charge. */
const LOWER_READY_S = 4;

/**
 * Le segment du raccord ne passera pas à temps sur ce lien, et une version plus légère arriverait avant lui ? `waitedS` : ce
 * qu'il a déjà attendu.
 */
export function overtaken(linkBps: number | null, segmentS: number, stepBps: number, lowerBps: number | null, waitedS: number): boolean {
  if (linkBps === null || linkBps <= 0 || lowerBps === null || linkBps >= stepBps) return false;
  return (segmentS * stepBps) / linkBps - waitedS > LOWER_READY_S + (segmentS * lowerBps) / linkBps;
}

/** Le film s'arrête dans un instant, ou l'est déjà. */
export const NEARLY_STOPPED_S = 4;
/** Sous ce débit, 1,5 Mbit/s ne passe pas : la même marge que pour choisir un palier fixe. */
export const STARVED_BPS = LOW_STEP_SHARE * LIGHTER_FLOOR_BPS;
/** Le film presque arrêté, et un lien mesuré nettement sous 1,5 Mbit/s. */
export function starving(leadS: number, linkBps: number | null): boolean {
  return leadS <= NEARLY_STOPPED_S && linkBps !== null && linkBps < STARVED_BPS;
}

/**
 * Tant qu'aucune version allégée n'a joué, 1,5 Mbit/s reste le plancher, même si le lien tombe pendant la préparation : une mesure
 * prise dans la chute menait droit au 240p. `prepared` : la version déjà prête, ou `null`. Deux exceptions :
 * - `proven` : le segment à 1,5 a été demandé, et ne passera pas à temps ;
 * - `starved` : passer par 1,5 coûtait dix secondes d'image figée de plus après une chute à l'ouverture, où l'avance est courte
 *   (28/12/2026). Une erreur se rattrape en remontant.
 */
export function firstLighter(linkBps: number | null, needBps: number | null, prepared: LighterStep | null, { proven = false, starved = false } = {}): LighterStep | null {
  // Un film de moins de 3 Mb/s : 1,5 ne l'allégerait presque pas.
  const light = !prepared && needBps !== null && needBps < 2 * LIGHTER_FLOOR_BPS;
  if (starved || light) return nextLighter(linkBps, needBps, prepared ?? { targetBps: LIGHTER_FLOOR_BPS, tier: 0 });
  const next = nextLighter(linkBps, needBps, prepared);
  if (!next || !prepared || next.targetBps >= LIGHTER_FLOOR_BPS) return next;
  if (prepared.targetBps > LIGHTER_FLOOR_BPS) return { ...next, targetBps: LIGHTER_FLOOR_BPS };
  return proven ? next : null;
}

/** Un segment dont rien n'arrive : on ne sait que ce que le lien ne porte pas. Pas avant quatre secondes, jamais après six. */
const UNSEEN_MIN_S = 4;
export function unseenLimitS(segmentBits: number): number {
  return Math.min(STUCK_S, Math.max(UNSEEN_MIN_S, segmentBits / STARVED_BPS));
}
/** Le plus que ce lien puisse valoir, après cette attente. */
export function unseenBps(segmentBits: number, waitedS: number): number {
  return Math.min(PENDING_MAX_BPS, segmentBits / Math.max(0.1, waitedS));
}

export class FluidPolicy {
  private slowSince: number | null = null;
  private silentSince: number | null = null;
  private quietSince: number | null = null;
  private goodSince: number | null = null;
  private fullSince: number | null = null;
  private heldSince: number | null = null;
  private settledLead = false;
  private preparedAt = 0;
  private leads: { now: number; leadS: number }[] = [];
  private lightAt: number | null = null;
  private returnedAt = -Infinity;
  private nextTryAt = 0;
  private restUntil = -Infinity;
  /** Rendue parce que l'avance restait pleine : on n'en refait pas une tant qu'elle le reste à peu près. */
  private spareUntil = -Infinity;
  /** Depuis quand les segments promettent un palier de plus. */
  private heavierSince: number | null = null;
  /** Une préparation perdue le film arrêté : l'avance ne fond plus, et rien d'autre ne la redemanderait. */
  private askAgain = false;
  /** Depuis quand rien n'est venu, l'avance ne s'étant jamais installée. */
  private emptySince: number | null = null;
  private stayS = MIN_STAY_S;
  private movedAt = -Infinity;
  private raisedAt = -Infinity;
  private raiseAfterS = RAISE_AFTER_S;

  constructor(private readonly needBps: number) {}

  /** L'avance baisse-t-elle, sur les trois dernières secondes ? Elle ne ment pas ; le débit mesuré, si. */
  private falling(now: number, leadS: number): boolean {
    this.leads = [...this.leads.filter((l) => now - l.now <= SLIDE_S), { now, leadS }];
    return leadS < this.leads.find((l) => now - l.now <= SLOW_FOR_S)!.leadS - 0.5;
  }

  /**
   * Baisse-t-elle lentement ? Un lien à 85 % du besoin lui prend une demi-seconde en quatre : trois secondes n'y voyaient rien, et le film
   * s'arrêtait au bout de trois minutes sans que rien soit prêt (28/12/2026). De crête à crête : elle monte par à-coups. Et pas si elle
   * remonte déjà : après un creux, elle est encore sous ce qu'elle était.
   */
  private sliding(now: number, leadS: number): boolean {
    const seen = (from: number, to: number) => this.leads.filter((l) => now - l.now >= from && now - l.now <= to).map((l) => l.leadS);
    const last = seen(0, SLOW_FOR_S);
    return leadS <= Math.min(...last) && Math.max(...last) < Math.max(...seen(SLIDE_BASE_S, SLIDE_S)) - 0.5;
  }

  /** L'avance s'est installée depuis l'ouverture, le dernier saut ou le dernier arrêt. */
  get settled(): boolean {
    return this.settledLead;
  }
  private settle(now: number, leadS: number): void {
    if (leadS <= STALLED_LEAD_S) this.settledLead = false;
    this.heldSince = leadS >= SETTLED_LEAD_S ? (this.heldSince ?? now) : null;
    if (this.heldSince !== null && now - this.heldSince >= SETTLED_FOR_S) this.settledLead = true;
  }

  /** Quelque chose est-il déjà arrivé ? Avant, un serveur qui se réveille ressemble à un lien mort : seule `OPENING_STALLED_S` tranche. */
  private everLed = false;
  get led(): boolean {
    return this.everLed;
  }
  /** Lecteur ouvert depuis `OPENING_STALLED_S`, et toujours rien à jouer. */
  openingStalled(now: number): boolean {
    return this.emptySince !== null && now - this.emptySince >= OPENING_STALLED_S;
  }

  /**
   * Le film part. Ce que l'ouverture a fait croire du lien s'oublie : elle se mesure toujours trop basse, et trois secondes de départ
   * retenu suffisaient à préparer une version allégée sur un lien de 24 Mb/s, pour un film de 20 (28/12/2026).
   */
  started(): void {
    this.slowSince = this.goodSince = this.silentSince = this.quietSince = null;
    this.leads = [];
  }

  /** L'original joue. */
  original(tick: FluidTick): FluidAction {
    const { now, leadS, prepared, spare, lightBps } = tick;
    this.everLed ||= leadS > STALLED_LEAD_S;
    this.settle(now, leadS);
    const short = this.settledLead && leadS <= SILENT_LEAD_S;
    const linkBps = short && tick.lowBps !== undefined ? tick.lowBps : tick.linkBps;
    const falling = this.falling(now, leadS);
    // Une pente douce ne presse pas : elle ne fait passer qu'au seuil ordinaire.
    const sinking = falling || (leadS <= SWITCH_LEAD_S && this.sliding(now, leadS));
    // La scène ne compte qu'une fois l'avance courte : au-dessus, elle avançait de trois secondes la préparation de chaque chute, sans
    // rien gagner (banc des paliers, 28/12/2026).
    const needBps = short ? Math.max(this.needBps, tick.sceneBps ?? 0) : this.needBps;
    // Une avance pas encore installée se mesure mal, mais un silence (`quiet` : quatre secondes sans rien d'arrivé) ne trompe pas :
    // une chute à quinze secondes du début gardait la moyenne d'avant, et figeait le film trente secondes (28/12/2026).
    this.quietSince = tick.quiet === true ? (this.quietSince ?? now) : null;
    const dry = this.everLed && this.quietSince !== null && now - this.quietSince >= URGENT_FOR_S && leadS <= SILENT_LEAD_S;
    const mute = this.quietSince !== null && leadS <= FULL_LEAD_S && now - this.quietSince >= Math.max(SLOW_FOR_S, (SILENCE_SHARE * READAHEAD_BITS) / this.needBps);
    const quiet = (short && tick.quiet === true) || dry || mute;
    // Une avance courte monte et descend sans que le lien faiblisse, et l'ouverture se mesure toujours trop basse : un lien
    // qui porte largement le film à cet instant retient la bascule (45 Mb/s pour 20 passait en allégée, 28/12/2026).
    const ample = !quiet && linkBps !== null && linkBps >= STAGE_RATIO * needBps;
    if (prepared === "none") this.preparedAt = now;
    const full = Math.min(FULL_LEAD_S, FULL_SHARE * (tick.fullLeadS ?? Infinity));
    const resting = now < this.restUntil || (now < this.spareUntil && leadS > MELTED_SHARE * full);
    this.fullSince = leadS >= full ? (this.fullSince ?? now) : null;
    if (prepared === "ready") {
      // Plus rien ne reste : la version prête est la seule issue, que le lien réponde ou non.
      if (leadS <= STALLED_LEAD_S && this.slowOrSilent(now, linkBps)) return "reload";
      // Prête, et l'avance touche au seuil en baissant : une mesure haute au milieu d'une chute retenait la bascule jusqu'à
      // deux secondes d'avance (28/12/2026).
      if (sinking && !ample && !tick.idle && leadS <= switchLeadS(linkBps, lightBps)) return "switch";
      // Préparée pour rien : l'avance n'a pas bougé depuis. On attendra avant d'en refaire une.
      if (this.fullSince !== null && now - Math.max(this.fullSince, this.preparedAt) >= CANCEL_AFTER_S) {
        this.spareUntil = now + CANCEL_AFTER_S;
        return "cancel";
      }
    }
    if (prepared === "running" && spare && (falling || leadS <= STALLED_LEAD_S) && leadS <= SPARE_LEAD_S) return "spare";
    if (prepared !== "none" || leadS > NEARLY_STOPPED_S) this.askAgain = false;
    if (this.askAgain && !resting && this.slowOrSilent(now, linkBps)) return "prepare";
    this.emptySince = !this.settledLead && leadS <= STALLED_LEAD_S && !tick.idle ? (this.emptySince ?? now) : null;
    const hopeless = linkBps !== null && linkBps >= SURE_LIGHT_BPS && linkBps < HOPELESS_SHARE * this.needBps;
    const stuckOpening = this.emptySince !== null && now - this.emptySince >= (hopeless ? OPENING_HOPELESS_S : OPENING_STALLED_S);
    if (stuckOpening && prepared === "none" && !resting && this.slowOrSilent(now, linkBps)) return "prepare";
    this.silentSince = (linkBps === null || quiet) && !tick.idle ? (this.silentSince ?? now) : null;
    if (this.silentSince !== null && prepared === "none" && !resting) {
      const waitS = dry || mute ? 0 : short && leadS <= URGENT_EMPTY_IN_S ? URGENT_FOR_S : SLOW_FOR_S;
      const melting = leadS > STALLED_LEAD_S ? falling : dry;
      if (melting && (mute || leadS <= SILENT_LEAD_S) && now - this.silentSince >= waitS) return "prepare";
    }
    if (linkBps === null) return "none";
    if (linkBps >= needBps) {
      this.goodSince ??= now;
      if (now - this.goodSince >= SLOW_FOR_S) this.slowSince = null;
      return prepared !== "none" && now - this.goodSince >= CANCEL_AFTER_S ? "cancel" : "none";
    }
    this.goodSince = null;
    this.slowSince ??= now;
    const emptyS = emptyInS(leadS, linkBps, needBps);
    const urgent = short && falling && emptyS < URGENT_EMPTY_IN_S;
    if (now - this.slowSince < (urgent ? URGENT_FOR_S : SLOW_FOR_S)) return "none";
    // Le lien a continué de tomber pendant la préparation : celle-ci ne passerait déjà plus.
    if (prepared === "ready") return !spare && lightBps !== null && linkBps < lightBps && leadS > switchLeadS(linkBps, lightBps) ? "lower" : "none";
    // Une avance courte qui ne baisse pas dément la mesure.
    const melting = sinking || leadS > SILENT_LEAD_S;
    return prepared === "none" && melting && !resting && emptyS < PREPARE_WHEN_EMPTY_IN_S ? "prepare" : "none";
  }

  /** À l'arrêt : le lien est lent, ou se tait. Un saut sur un bon lien passe aussi par zéro d'avance. */
  private slowOrSilent(now: number, linkBps: number | null): boolean {
    if (linkBps === null || (this.quietSince !== null && now - this.quietSince >= URGENT_FOR_S)) return true;
    return linkBps < this.needBps && this.slowSince !== null && now - this.slowSince >= SLOW_FOR_S;
  }

  /** La version allégée joue : plus légère, plus lourde, ou l'original. */
  light({ now, leadS, fullLeadS = Infinity, linkBps, prepared, spare, lightBps, flow, raising }: FluidTick): FluidAction {
    const late = flow !== undefined && leadS < LATE_LEAD_S && runningLate(flow, leadS);
    const heavier = flow && lightBps !== null ? nextHeavier(sustainedBps(flow), this.needBps, { targetBps: lightBps, tier: 1 }) : null;
    this.heavierSince = heavier ? (this.heavierSince ?? now) : null;
    if (raising && prepared !== "none") {
      // Le lien est retombé pendant la préparation : la version qui joue peine déjà, une plus lourde ne passerait pas.
      if (late) {
        this.raiseFailed(now);
        return "cancel";
      }
      return prepared === "ready" && leadS >= STAGE_ABORT_LEAD_S ? "switch" : "none";
    }
    if (prepared === "ready") {
      if (leadS <= STALLED_LEAD_S) return "reload";
      if (leadS <= SWITCH_LEAD_S && (late || leadS <= SPARE_LEAD_S)) return "switch";
      // Le lien s'est remis avant qu'elle serve.
      return !late && leadS >= LATE_LEAD_S ? "cancel" : "none";
    }
    if (prepared !== "none") return prepared === "running" && spare && leadS <= SPARE_LEAD_S ? "spare" : "none";
    if (late) return now >= this.restUntil ? "lower" : "none";
    // Un essai de l'original en pleine chute mangeait vingt secondes d'avance avant de renoncer (28/12/2026).
    if (flow && flow.waitS > (flow.arrivals.at(-1)?.durationS ?? SLOW_FOR_S)) return "none";
    const lone = flow !== undefined && lightBps !== null && this.onlyOriginalLeft(flow, lightBps);
    const original = (linkBps !== null && linkBps >= TRY_SHARE * this.needBps) || lone;
    // Après un simple creux, le premier essai n'attend pas quarante secondes ; un essai déjà fait, ou un retour qui n'a pas tenu, si.
    const early = this.lightAt !== null && this.nextTryAt === this.lightAt + MIN_STAY_S && now - this.lightAt >= EARLY_TRY_S && leadS >= Math.min(REFILLED_LEAD_S, FULL_SHARE * fullLeadS);
    if (original && (early || now >= this.nextTryAt) && leadS >= STAGE_LEAD_S) return "stage";
    if (!flow || lightBps === null || leadS < RAISE_LEAD_S || now - this.movedAt < this.raiseAfterS) return "none";
    // Le lien porte l'original et son essai est proche : c'est lui qu'on attend, un palier de plus ne ferait que passer.
    if (original && linkBps !== null && linkBps >= STAGE_RATIO * this.needBps && this.nextTryAt - now <= RAISE_AFTER_S) return "none";
    // Au plus bas palier, trois segments arrivent en un tiers de seconde : un pic suffisait.
    return this.heavierSince !== null && now - this.heavierSince >= SLOW_FOR_S ? "raise" : "none";
  }

  /**
   * Plus aucun palier au-dessus, et la version qui joue arrive bien plus vite qu'elle ne se joue : seul l'original peut dire ce que le
   * lien porte. Un segment court finit avant que la connexion ait pris sa vitesse ; 100 Mb/s s'y lisaient 40, et un film de 64 ne
   * revenait jamais (28/12/2026). Un essai manqué allonge l'attente du suivant, comme les autres.
   */
  private onlyOriginalLeft(flow: SegmentFlow, lightBps: number): boolean {
    const bps = sustainedBps(flow);
    return bps !== null && bps >= LONE_SHARE * this.needBps && effortless(flow) && nextHeavier(bps, this.needBps, { targetBps: lightBps, tier: 1 }) === null;
  }

  /** Une montée n'a pas tenu, ou n'a pas abouti : la suivante attend deux fois plus. */
  raiseFailed(now: number): void {
    this.raiseAfterS = Math.min(MAX_STAY_S, this.raiseAfterS * 2);
    this.movedAt = now;
    this.raisedAt = -Infinity;
  }

  /**
   * L'original lu à côté a-t-il prouvé que le lien le porte ? `first` : le premier morceau, qui paie aussi le démarrage de la
   * connexion. Compté avec le reste, il refusait un lien suffisant : 8 s lues en 7 sur une 5G à 64 Mb/s de besoin, et le
   * retour attendait six minutes (28/12/2026). L'ensemble doit tout de même aller plus vite que la lecture.
   */
  static carries(seconds: number, tookS: number, first: { seconds: number; tookS: number } | null = null): boolean {
    const fast = (s: number, t: number) => s >= STAGE_RATIO * Math.max(0.1, t);
    if (fast(seconds, tookS)) return true;
    if (!first || seconds < tookS || seconds - first.seconds < STAGE_STEADY_S) return false;
    return fast(seconds - first.seconds, tookS - first.tookS);
  }

  prepareFailed(now: number, restS = REST_AFTER_FAILURE_S): void {
    this.restUntil = now + restS;
    this.askAgain = restS < REST_AFTER_FAILURE_S;
  }

  /** `raised` : d'une version allégée à une plus lourde. L'essai de l'original garde alors son heure. */
  switchedToLight(now: number, raised = false): void {
    if (!raised && now - this.raisedAt < FAILED_RAISE_S) this.raiseFailed(now);
    this.movedAt = now;
    if (raised) {
      this.raisedAt = now;
      return;
    }
    // Le retour d'avant n'a pas tenu : on attend plus longtemps avant le prochain.
    if (this.lightAt === null) {
      if (now - this.returnedAt < FAILED_RETURN_S) this.stayS = Math.min(MAX_STAY_S, this.stayS * 2);
      // Il a tenu : les montées ratées d'avant ne disent plus rien du lien.
      else this.raiseAfterS = RAISE_AFTER_S;
    }
    this.lightAt = now;
    this.nextTryAt = now + this.stayS;
    this.slowSince = null;
    this.goodSince = null;
  }

  /** La même version sur une autre piste : l'avance repart de rien, et une montée attend qu'elle se refasse. */
  trackChanged(now: number): void {
    this.movedAt = now;
    this.slowSince = null;
    this.goodSince = null;
  }

  /** L'essai du retour n'a pas suffi. `near` : de peu, ou coupé par une panne du lien — l'attente ne s'allonge pas. */
  stageFailed(now: number, near = false): void {
    if (!near) this.stayS = Math.min(MAX_STAY_S, this.stayS * 1.5);
    this.nextTryAt = now + this.stayS;
  }

  switchedToOriginal(now: number): void {
    this.raisedAt = -Infinity;
    this.lightAt = null;
    this.returnedAt = now;
    this.slowSince = null;
    this.goodSince = null;
  }
}
