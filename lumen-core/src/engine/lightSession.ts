import { firstVariantUrl, laneChunk, laneInit, readInit, readPlaylist, segmentIndexAt, type LaneChunk, type LaneInit, type PlaylistSegment } from "./lightSegments";
import { NetworkUnavailable, ReadAbandoned } from "./byteSource";
import { linkShaper, withHostHeaders } from "../host";
import { readCounted } from "../support/slowLink";
import { diagArriving, diagRequest, diagRequestFailed, type Arriving } from "./playbackDiagnosis";

/**
 * Une version allégée du serveur, tirée par la page : la liste, l'en-tête et les segments, chacun demandé quand nous
 * le voulons. Le **segment** d'abord, l'en-tête ensuite : chez Jellyfin, l'en-tête demandé seul fait partir ffmpeg au début du film.
 */

const RETRY_MS = [500, 1000, 2000];
/** Une demande sans réponse entière : la connexion est morte sans le dire. L'encodeur, lui, répond en moins de vingt secondes. */
const ATTEMPT_LIMIT_MS = 30_000;
/** Ce que la page garde en mémoire : de quoi basculer et rejouer un retour, pas davantage. */
const KEPT_SEGMENTS = 6;

export class LightSession {
  private readonly held = new Map<number, Promise<Uint8Array>>();
  /** Ce qui est en route, pour le couper seul quand la lecture part ailleurs (`abandon`). */
  private readonly loading = new Map<number, AbortController>();
  private lastBytesAt = 0;
  /** Les derniers segments arrivés : depuis quand chacun était attendu, et quand il est venu (`Date.now()`). */
  landed: { from: number; to: number }[] = [];
  private sequence = 1;
  /** Le débit des derniers segments, du premier octet au dernier. */
  private rates: number[] = [];
  /** Le poids des derniers segments reçus et leur durée : le débit réel de cette version, pas celui demandé. */
  private weights: { bytes: number; seconds: number }[] = [];
  readonly timings: { listMs: number; firstSegmentMs: number; initMs: number; firstBytes: number };

  private constructor(
    readonly segments: PlaylistSegment[],
    readonly video: LaneInit,
    readonly audio: LaneInit | null,
    timings: LightSession["timings"],
    private readonly abort: AbortController
  ) {
    this.timings = timings;
  }

  static async open(
    manifestUrl: string,
    at: number,
    /** Préparée d'avance : le premier segment fait partir l'encodeur, mais ses octets ne serviront peut-être pas. */
    { peek = false, signal }: { peek?: boolean; signal?: AbortSignal } = {}
  ): Promise<LightSession> {
    const abort = new AbortController();
    signal?.addEventListener("abort", () => abort.abort(), { once: true });
    const began = performance.now();
    const text = async (url: string) => new TextDecoder().decode(await fetchBytes(url, abort.signal));
    const master = new URL(manifestUrl, location.href).href;
    let list = await text(master);
    let base = master;
    const variant = firstVariantUrl(list, master);
    if (variant) {
      base = variant;
      list = await text(variant);
    }
    const { init, segments } = readPlaylist(list, base);
    const listMs = performance.now() - began;
    const index = segmentIndexAt(segments, at);
    const segmentAt = performance.now();
    const first = await fetchBytes(segments[index].url, abort.signal, peek);
    const firstSegmentMs = performance.now() - segmentAt;
    const initAt = performance.now();
    const lanes = readInit(await fetchBytes(init, abort.signal));
    if (!lanes.video) throw new Error("version allégée sans image");
    const session = new LightSession(segments, lanes.video, lanes.audio, { listMs, firstSegmentMs, initMs: performance.now() - initAt, firstBytes: first.byteLength }, abort);
    if (!peek) session.held.set(index, Promise.resolve(first));
    return session;
  }

  bytes(index: number): Promise<Uint8Array> {
    let held = this.held.get(index);
    if (!held) {
      const own = new AbortController();
      if (this.loading.size === 0) this.lastBytesAt = Date.now();
      this.loading.set(index, own);
      const asked = fetchBytes(this.segments[index].url, AbortSignal.any([this.abort.signal, own.signal]), false, (bps) => (this.rates = [...this.rates, bps].slice(-6))).catch((error: unknown) => {
        // Coupée par `abandon` : la boucle de remplissage s'efface, comme pour une lecture du fichier.
        throw own.signal.aborted && !this.abort.signal.aborted ? new ReadAbandoned() : error;
      });
      held = asked;
      const done = () => {
        if (this.loading.get(index) === own) this.loading.delete(index);
        this.lastBytesAt = Date.now();
      };
      // Un échec n'est pas gardé : la demande suivante repart.
      asked.then(
        (bytes) => {
          this.landed = [...this.landed, { from: this.lastBytesAt, to: Date.now() }].slice(-KEPT_SEGMENTS);
          done();
          this.weights = [...this.weights, { bytes: bytes.byteLength, seconds: this.segments[index].duration }].slice(-KEPT_SEGMENTS);
        },
        () => {
          done();
          if (this.held.get(index) === asked) this.held.delete(index);
        }
      );
    }
    this.held.delete(index);
    this.held.set(index, held);
    while (this.held.size > KEPT_SEGMENTS) this.held.delete(this.held.keys().next().value!);
    return held;
  }

  /** Le segment, demandé d'avance et sans attendre. Un échec sera redit à la vraie lecture. */
  warm(index: number): void {
    if (index < this.segments.length) this.bytes(index).catch(() => {});
  }

  /** Coupe ce qui est en route, sauf `keep` et le segment qui le suit. */
  abandon(keep = -1): void {
    for (const [index, own] of [...this.loading]) {
      if (keep >= 0 && (index === keep || index === keep + 1)) continue;
      this.loading.delete(index);
      this.held.delete(index);
      own.abort();
    }
  }

  /** Depuis combien de temps un segment demandé n'arrive pas — zéro quand rien n'est demandé. */
  get silentMs(): number {
    return this.loading.size === 0 ? 0 : Math.max(0, Date.now() - this.lastBytesAt);
  }

  /**
   * Ce que le lien a montré de mieux sur les derniers segments. Leur moyenne le sous-estime : un segment d'un mégaoctet
   * est fini avant que la connexion ait pris sa vitesse, et le retour à l'original n'était jamais tenté (28/12/2026).
   */
  get bestBps(): number | null {
    return this.rates.length === 0 ? null : Math.max(...this.rates);
  }

  /** Ce que cette version pèse vraiment, image et son, sur les derniers segments ; `null` avant le premier. */
  get mediaBps(): number | null {
    const seconds = this.weights.reduce((n, w) => n + w.seconds, 0);
    return seconds > 0 ? (this.weights.reduce((n, w) => n + w.bytes, 0) * 8) / seconds : null;
  }

  /** Une piste du segment, sur l'horloge du lecteur (`shiftS` : son avance sur celle du fichier). */
  async chunk(index: number, lane: LaneInit, shiftS = 0, from?: number): Promise<LaneChunk | null> {
    return laneChunk(await this.bytes(index), lane, this.sequence++, shiftS, from);
  }

  get durationS(): number {
    const last = this.segments[this.segments.length - 1];
    return last ? last.at + last.duration : 0;
  }

  init(lane: LaneInit): Uint8Array {
    return laneInit(lane, this.durationS);
  }

  close(): void {
    this.abort.abort();
    this.held.clear();
  }
}

/** Ce qu'une réponse compressée pèse sur le fil quand le navigateur ne le dit pas : une liste d'adresses se réduit d'au moins dix fois. */
const UNPACKED_SHARE = 0.1;

/**
 * Ce que la réponse a coûté au lien. La liste d'un film de trois heures fait 2,3 Mo et voyage compressée : comptée dépliée,
 * elle prenait 4 s à un lien bridé, et la bascule y paraissait deux fois plus lente qu'elle n'est (28/12/2026).
 */
function wireBytes(res: Response, unpacked: number): number {
  if (!res.headers.get("content-encoding")) return unpacked;
  const entry = performance.getEntriesByName(res.url, "resource").at(-1) as PerformanceResourceTiming | undefined;
  return entry?.encodedBodySize || Math.round(unpacked * UNPACKED_SHARE);
}

/** `headersOnly` : le serveur ne répond qu'une fois le segment produit — savoir qu'il l'est ne coûte pas ses octets au lien. */
async function fetchBytes(url: string, signal: AbortSignal, headersOnly = false, onRate?: (bps: number) => void): Promise<Uint8Array> {
  for (let attempt = 0; ; attempt++) {
    const sentAt = performance.now();
    const late = new AbortController();
    const limit = setTimeout(() => late.abort(), ATTEMPT_LIMIT_MS);
    let arriving: Arriving | null = null;
    try {
      // Le lien bridé d'un banc tient aussi la version allégée, pas seulement le fichier ; ailleurs, rien n'est pris ici.
      const shaper = linkShaper();
      shaper?.gate();
      const res = await fetch(url, withHostHeaders({ signal: AbortSignal.any([signal, late.signal]) }));
      const headersAt = performance.now();
      if (res.ok && headersOnly) {
        await res.body?.cancel().catch(() => {});
        return new Uint8Array();
      }
      if (res.ok) {
        const counted = (arriving = diagArriving(sentAt, headersAt));
        const share = res.headers.get("content-encoding") ? UNPACKED_SHARE : 1;
        const bytes = shaper ? new Uint8Array(await res.arrayBuffer()) : await readCounted(res, { received: (n) => counted.received(n * share) });
        const wire = wireBytes(res, bytes.byteLength);
        if (shaper) await shaper.transfer(wire, headersAt, AbortSignal.any([signal, late.signal]), counted.received);
        // Comptée comme une lecture du fichier : la mesure du lien ne connaît qu'un lien. Le temps de l'encodeur
        // tombe avant les en-têtes, donc hors du débit. Ses octets sur le fil : la liste, comptée dépliée, faisait paraître
        // le lien trop rapide pendant la préparation, et la première version se choisissait trop haut.
        const endAt = performance.now();
        counted.end(true);
        diagRequest(sentAt, headersAt, endAt, wire, null, counted.parts);
        if (wire >= 100_000 && endAt - headersAt >= 5) onRate?.((wire * 8000) / (endAt - headersAt));
        return bytes;
      }
      if (res.status < 500 || attempt >= RETRY_MS.length) throw new Error(`segment allégé ${res.status}`);
    } catch (error) {
      if (signal.aborted) throw error;
      const answered = error instanceof Error && error.message.startsWith("segment allégé");
      if (answered) throw error;
      diagRequestFailed();
      if (attempt >= RETRY_MS.length) throw new NetworkUnavailable(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(limit);
      arriving?.end(false);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS[attempt]));
  }
}
