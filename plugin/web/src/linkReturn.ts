// Quand le lien ne porte plus le film : le débit auquel le lecteur de jellyfin-web part, puis le retour à Lumen.
//
//   lecture tranquille → sonde courte sur le vrai fichier → seconde sonde → ouverture préparée plus loin → retour
//
// Sans ces deux gestes, jellyfin-web redemandait le débit mesuré au lancement du film (5 à 200 Mb/s sur un lien à 3, mesuré le
// 28/12/2026), et un creux de quelques minutes laissait le reste du film au transcodage. Les règles sont celles de Laterna
// (`linkClimb.ts`) : le retour est une coupure visible, d'où deux mesures et une attente qui double après chaque rechute.
// Rien ici ne touche à jellyfin-web, et rien ne lève.

/** De la reprise par jellyfin-web à la première sonde ; doublé par chaque rechute, dix minutes au plus. */
export const RETURN_WAIT_MS = 60_000;
export const RETURN_WAIT_MAX_MS = 600_000;
/** Un film rendu de nouveau moins de dix minutes après son retour est une rechute. */
export const RELAPSE_MS = 600_000;
/** La marge sur le débit moyen du fichier : celle du retour de la bascule fluide. */
export const ORIGINAL_SHARE = 1.3;
/** La seconde mesure, qui confirme la première : une seule peut tomber sur une embellie de quelques secondes. */
export const PROOF_GAP_MS = 10_000;
/** Après une sonde décevante, l'écart double : sur un lien resté faible, chacune prend du débit au film. */
export const PROBE_GAP_MS = 60_000;
const PROBE_GAP_MAX_MS = 600_000;
/** L'avance exigée pour sonder, et celle sous laquelle la sonde rend le lien au film. */
export const PROBE_AHEAD_S = 12;
export const PROBE_YIELD_S = 6;
/** Près de la fin, une coupure coûte plus qu'elle ne rapporte. */
export const MIN_REMAINING_S = 120;
/** Le film que l'ouverture préparée lit avant de se montrer : son groupe d'images, celui d'avant pour le son, et de quoi tenir ensuite. */
const OPENING_S = 18;
const LEAD_MIN_S = 5;
const LEAD_MAX_S = 25;
/** L'ordre part une seconde avant la position visée : jellyfin-web renégocie pendant que le film joue encore. */
const GO_BEFORE_S = 1;
/** Une ouverture pas prête à ce moment ne servira plus : le film devrait reculer d'autant. */
const LATE_S = 2;
/**
 * À la position visée, cette part de la zone suffit : un passage plus lourd que la moyenne du film se lit plus lentement que
 * prévu. En dessous, le lien n'est plus celui qu'on a mesuré.
 */
const ENOUGH_READ = 0.5;

const PROBE_MS = 3_000;
const PROBE_TIMEOUT_MS = 6_000;
const PROBE_EARLY_MS = 1_000;
const PROBE_MIN_BYTES = 64 * 1024;
const PROBE_MAX_BYTES = 32 * 1024 * 1024;

/** Les débits des liens faibles, image et son compris — ceux de la version allégée. Au-dessus, la moitié du débit mesuré. */
const LOW_STEPS_BPS = [1_500_000, 1_000_000, 600_000, 350_000];
const LOW_STEP_SHARE = 0.8;

/** Ce que le moteur a reçu, et le temps pendant lequel il recevait (`diagLinkMeasure`). */
export interface Received {
  bytes: number;
  receivingMs: number;
}

/** Une version allégée ne dépasse pas cette part du fichier : au-delà, autant lire le fichier. */
const SOURCE_SHARE = 0.7;

/**
 * Le débit à demander pour un film que le lien ne porte plus, d'après ce qui a été reçu sur des fenêtres de plus en plus longues :
 * la plus récente qui dit quelque chose. Une minute entière compterait encore le lien d'avant sa chute (banc du 28/12/2026).
 * Rien de mesurable (une coupure) : 1,5 Mb/s, un creux ne mène pas au 240p. Jamais plus que ce que le spectateur a permis.
 */
export function startingBps(windows: (Received | null)[], sourceBps: number, capBps: number): number {
  const told = windows.find((received) => received && received.bytes >= PROBE_MIN_BYTES && received.receivingMs >= 1000);
  const measured = told ? (told.bytes * 8000) / told.receivingMs : null;
  const wanted =
    measured === null
      ? LOW_STEPS_BPS[0]
      : measured / 2 >= LOW_STEPS_BPS[0]
        ? Math.round(measured / 2 / 100_000) * 100_000
        : (LOW_STEPS_BPS.find((step) => step <= measured * LOW_STEP_SHARE) ?? LOW_STEPS_BPS[LOW_STEPS_BPS.length - 1]);
  return Math.floor(Math.min(wanted, sourceBps * SOURCE_SHARE, capBps));
}

export interface ProbeOptions {
  headers: Record<string, string>;
  from: number;
  sourceBps: number;
  signal: AbortSignal;
}

/**
 * Le débit du lien, lu sur un morceau du fichier d'origine : trois secondes et 32 Mo au plus. `null` : rien de sûr. Au bout d'une
 * seconde sous la moitié de ce qu'il faut, la réponse est connue et le lien est rendu au film.
 */
export async function probeLink(url: string, { headers, from, sourceBps, signal }: ProbeOptions): Promise<number | null> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  signal.addEventListener("abort", stop);
  const timer = setTimeout(stop, PROBE_TIMEOUT_MS);
  let first: number | null = null;
  let bytes = 0;
  let elapsed = 0;
  try {
    if (signal.aborted) return null;
    // De quoi reconnaître une fois et demie l'original, pas plus : un forfait mobile n'a pas à payer le reste.
    const limit = Math.round(Math.min(PROBE_MAX_BYTES, Math.max(2_000_000, ((sourceBps * 1.5) / 8) * (PROBE_MS / 1000))));
    const start = Math.max(0, Math.floor(from));
    const res = await fetch(url, { headers: { ...headers, Range: `bytes=${start}-${start + limit - 1}` }, cache: "no-store", signal: abort.signal });
    // 206 seulement : un relais qui ignore `Range` enverrait le fichier entier.
    const reader = res.status === 206 ? res.body?.getReader() : undefined;
    if (!reader) return null;
    try {
      while (bytes < limit && elapsed < PROBE_MS) {
        const { done, value } = await reader.read();
        if (done) break;
        const now = performance.now();
        // Le premier morceau attendait déjà quand la lecture commence : il ouvre la mesure, sans y compter.
        if (first === null) first = now;
        else bytes += value.byteLength;
        elapsed = now - first;
        if (elapsed >= PROBE_EARLY_MS && (bytes * 8000) / elapsed < (sourceBps * ORIGINAL_SHARE) / 2) break;
      }
    } catch {
      // Interrompue par son délai : le silence compte dans la mesure, un lien qui se tait n'est pas un lien rapide.
      if (first !== null) elapsed = performance.now() - first;
    }
    void reader.cancel().catch(() => {});
    if (signal.aborted || bytes < PROBE_MIN_BYTES) return null;
    return (bytes * 8000) / Math.max(50, elapsed);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    abort.abort();
  }
}

/** L'élément joue-t-il tranquillement, dans la page ? Une pause, un saut, une image sortie de la page : ce n'est pas le moment. */
export function playsQuietly(element: HTMLVideoElement): boolean {
  const video = element as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean; webkitPresentationMode?: string; webkitCurrentPlaybackTargetIsWireless?: boolean };
  return (
    !video.paused &&
    !video.seeking &&
    !video.ended &&
    video.readyState >= 3 &&
    document.visibilityState === "visible" &&
    // L'image dans l'image, le plein écran d'iOS et AirPlay tiennent à la source qui joue : la remplacer les fermerait.
    document.pictureInPictureElement !== element &&
    video.webkitDisplayingFullscreen !== true &&
    (video.webkitPresentationMode === undefined || video.webkitPresentationMode === "inline") &&
    video.webkitCurrentPlaybackTargetIsWireless !== true
  );
}

/** Ce que l'élément tient devant sa tête, en secondes. */
export function aheadOf(element: HTMLVideoElement): number {
  try {
    const { buffered, currentTime } = element;
    for (let i = 0; i < buffered.length; i += 1) if (buffered.start(i) <= currentTime + 0.1 && buffered.end(i) > currentTime) return buffered.end(i) - currentTime;
  } catch {
    /* WebKit lève quand la source vient de se fermer */
  }
  return 0;
}

/** Ce que le retour lit de la lecture en cours, et les gestes qu'il lui demande. */
export interface ReturnHost {
  /** Une lecture tranquille (`playsQuietly`), que Lumen peut toujours reprendre. */
  ready(): boolean;
  position(): number;
  remaining(): number;
  ahead(): number;
  sourceBps: number;
  url: string;
  headers(): Record<string, string>;
  /**
   * Ouvre le fichier à cette position pendant que ceci joue, et rend de quoi suivre la part déjà lue de son début (0 à 1) ;
   * `null` : rien à reprendre. Le signal coupe tout, requêtes en cours comprises.
   */
  prepare(at: number, signal: AbortSignal): Promise<(() => number) | null>;
  /** Ce qui était préparé ne servira pas. */
  discard(): void;
  returnTo(at: number): void;
  note(what: string): void;
}

interface Plan {
  abort: AbortController;
  at: number;
  lead: number;
  /** La part lue du début ; `null` tant que l'ouverture elle-même n'est pas prête. */
  read: (() => number) | null;
}

const mbps = (bps: number) => (bps / 1e6).toFixed(1);

export class LinkReturn {
  private wait = RETURN_WAIT_MS;
  private gap = PROBE_GAP_MS;
  private nextAt = 0;
  private proof: number | null = null;
  private probing: AbortController | null = null;
  private plan: Plan | null = null;
  /** Le dernier retour, pour reconnaître une rechute. */
  private last: { itemId: string; at: number } | null = null;

  constructor(
    private readonly clock: () => number = () => performance.now(),
    private readonly probe: typeof probeLink = probeLink
  ) {}

  /** jellyfin-web vient de reprendre ce film, pour le lien. Peu après un retour, le suivant attend deux fois plus. */
  left(itemId: string): void {
    const now = this.clock();
    this.drop();
    const relapse = this.last !== null && this.last.itemId === itemId && now - this.last.at < RELAPSE_MS;
    this.wait = relapse ? Math.min(RETURN_WAIT_MAX_MS, this.wait * 2) : RETURN_WAIT_MS;
    this.last = null;
    this.gap = PROBE_GAP_MS;
    this.nextAt = now + this.wait;
  }

  /** Lumen lit de nouveau ce film. */
  returned(itemId: string): void {
    this.drop();
    this.last = { itemId, at: this.clock() };
  }

  /** La sonde et l'ouverture en préparation s'arrêtent. */
  drop(): void {
    this.probing?.abort();
    this.plan?.abort.abort();
    this.probing = null;
    this.plan = null;
    this.proof = null;
  }

  /** Plusieurs fois par seconde, tant que jellyfin-web lit ce film. */
  tick(host: ReturnHost): void {
    try {
      const now = this.clock();
      if (this.plan) return this.follow(host, this.plan);
      if (this.probing) {
        if (host.ready() && host.ahead() >= PROBE_YIELD_S) return;
        this.drop();
        this.nextAt = now + PROBE_GAP_MS;
        return;
      }
      if (now < this.nextAt || !host.ready() || host.ahead() < PROBE_AHEAD_S || host.remaining() < MIN_REMAINING_S) return;
      const probing = new AbortController();
      this.probing = probing;
      // Là où le film en est : le début du fichier peut dormir dans un cache. Un peu avant, le débit moyen est une moyenne.
      const from = (host.sourceBps / 8) * host.position() * 0.95;
      void this.probe(host.url, { headers: host.headers(), from, sourceBps: host.sourceBps, signal: probing.signal }).then((bps) => {
        if (this.probing !== probing) return;
        this.probing = null;
        this.measured(host, bps);
      });
    } catch {
      /* le retour n'est pas la lecture */
    }
  }

  private backOff(): void {
    this.nextAt = this.clock() + this.gap;
    this.gap = Math.min(PROBE_GAP_MAX_MS, this.gap * 2);
  }

  private measured(host: ReturnHost, bps: number | null): void {
    const earlier = this.proof;
    this.proof = null;
    if (bps === null || bps < ORIGINAL_SHARE * host.sourceBps) {
      host.note(`the connection does not carry the file yet (${bps === null ? "?" : mbps(bps)} of ${mbps(host.sourceBps)} Mb/s)`);
      return this.backOff();
    }
    // Un saut, une pause ou une attente depuis la sonde : la preuve se refait.
    if (earlier === null || !host.ready()) {
      this.proof = host.ready() ? bps : null;
      this.nextAt = this.clock() + PROOF_GAP_MS;
      return;
    }
    const sure = Math.min(earlier, bps);
    const lead = Math.min(LEAD_MAX_S, Math.max(LEAD_MIN_S, Math.ceil((OPENING_S * host.sourceBps * ORIGINAL_SHARE) / sure) + 3));
    // Une seconde ronde : elle passe par les millisecondes puis les ticks de jellyfin-web, et doit en revenir identique.
    const plan: Plan = { abort: new AbortController(), at: Math.ceil(host.position()) + lead, lead, read: null };
    this.plan = plan;
    host.note(`the connection carries the file again (${mbps(sure)} of ${mbps(host.sourceBps)} Mb/s), going back to it at ${plan.at} s`);
    void host
      .prepare(plan.at, plan.abort.signal)
      .catch(() => null)
      .then((read) => {
        if (this.plan !== plan) return;
        if (read) plan.read = read;
        else this.abandon(host, "could not open the file");
      });
  }

  private abandon(host: ReturnHost, why: string): void {
    this.drop();
    host.discard();
    // Chaque essai a lu jusqu'à 24 Mo : comme une sonde décevante, le suivant s'éloigne.
    this.backOff();
    host.note(`staying with the regular player (${why})`);
  }

  private follow(host: ReturnHost, plan: Plan): void {
    if (!host.ready()) return this.abandon(host, "playback interrupted");
    if (host.ahead() < PROBE_YIELD_S) return this.abandon(host, "not enough loaded ahead");
    const left = plan.at - host.position();
    if (left > plan.lead + 3) return this.abandon(host, "moved elsewhere");
    if (left < -LATE_S) return this.abandon(host, "not ready in time");
    const read = plan.read?.() ?? 0;
    if (left > GO_BEFORE_S || read < (left > 0 ? 1 : ENOUGH_READ)) return;
    this.plan = null;
    // Si rien ne suit cet ordre, l'essai suivant attend comme après un échec.
    this.backOff();
    host.returnTo(plan.at);
  }
}
