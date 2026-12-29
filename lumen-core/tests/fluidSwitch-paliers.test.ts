// La bascule fluide d'une version allégée à l'autre, le vrai `FluidSwitch` sur un lien calculé : descendre,
// remonter, et refaire la source là où un tampon ne change pas de codec (WebKit, simulé par `needsRebuild`).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FluidSwitch, LightUnfit, SoundTooHeavy, type FluidHost } from "../src/engine/fluidSwitch";
import type { LightSession } from "../src/engine/lightSession";
import type { RemuxPlayback } from "../src/engine/remuxPlayback";

interface Load {
  left: number;
  since: number;
  done: () => void;
}
/** Une version ouverte : son adresse dit son débit, son son et la durée de ses segments (« 1500000:aac », « 1500000:aac:6 »). */
class Session {
  readonly mediaBps: number;
  readonly codec: string;
  readonly segmentS: number;
  readonly segments: { at: number; duration: number }[];
  readonly video = { mime: "video/mp4", codec: "avc1" };
  readonly audio: { mime: string; codec: string };
  /** Le segment en route pour la lecture, et ceux du raccord. */
  next: Load | null = null;
  joins: Load[] = [];
  best = 0;
  landed: { from: number; to: number }[] = [];
  loaded = false;
  constructor(readonly url: string) {
    this.mediaBps = Number(url.split(":")[0]);
    this.codec = url.split(":")[1];
    const s = (this.segmentS = Number(url.split(":")[2] ?? 3));
    this.segments = Array.from({ length: 2000 }, (_, i) => ({ at: i * s, duration: s }));
    this.audio = { mime: `audio/mp4; codecs="${this.codec}"`, codec: this.codec };
  }
  get bestBps() {
    return this.best || null;
  }
  get silentMs() {
    return this.next ? Math.max(1, Date.now() - this.next.since) : 0;
  }
  bytes = () => new Promise<void>((done) => this.joins.push({ left: this.mediaBps * this.segmentS, since: Date.now(), done }));
  abandon = () => void (this.joins = []);
  close = () => {};
}
const opened: Session[] = [];
/** Les listes qui ne s'ouvrent pas. */
const refused = new Set<string>();
/** Ce que la négociation et la liste demandent au lien ; vide, elles ne coûtent que du temps. */
let small: ((bits: number) => Promise<void>) | null = null;
vi.mock("../src/engine/lightSession", () => ({
  LightSession: {
    open: async (url: string) => {
      await small?.(0.8e6);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (refused.has(url)) throw new Error("liste refusée");
      const session = new Session(url);
      opened.push(session);
      return session;
    },
  },
}));

const DT = 0.1;

/** Un morceau du fichier : 1 Mio. */
const CHUNK_BITS = 8.4e6;
/** Ce que le serveur a déjà mis en file pour un morceau quand on le coupe : cela passe avant la suite (mesuré, 28/12/2026). */
const QUEUED_BITS = 0.5e6;

/** `full` : l'avance que le tampon peut garder, huit secondes pour un film très lourd. `opening` : l'avance d'un film qui vient de s'ouvrir, l'original lu par six morceaux à la fois, et la demande qui passe par ce lien. */
function world({ webkit = false, negotiate, opening, full = 30, need: NEED = 20e6, scene = () => 0 }: { need?: number; scene?: (filmS: number) => number; webkit?: boolean; negotiate?: FluidHost["negotiate"]; opening?: number; full?: number } = {}) {
  let [mbps, lead] = [60, opening ?? full];
  let [held, frozen] = [false, 0];
  let chunks: Load[] = [];
  let asks: Load[] = [];
  let arrivedAt = Date.now();
  let [suspended, stale] = [false, 0];
  const suspensions: boolean[] = [];
  small = opening === undefined ? null : (bits) => new Promise((done) => asks.push({ left: bits, since: Date.now(), done }));
  let playing: Session | null = null;
  let buffer = "ec-3";
  let got: { at: number; bits: number }[] = [];
  let staged: { seconds: number; bytes: number; enough: (s: number, b: number) => boolean; done: (ok: boolean) => void } | null = null;
  const passages: { at: number; how: string; to: string; lead: number }[] = [];
  const asked: { bps: number; sound: string | null; copied: boolean | null }[] = [];
  const reports: Record<string, unknown>[] = [];
  const notes: string[] = [];
  /** Le poids du film au bout de l'avance : la moyenne, ou celui de la scène, plus lourde ou plus calme. */
  const weight = () => scene(video.currentTime - 1000 + lead) || NEED;
  /** Les morceaux de l'essai sont déjà en mémoire : rien ne passe sur le lien pour eux. */
  const kept = { on: false };
  /** Le tampon est plein : la version qui joue ne demande rien. */
  const filled = { on: false };
  const video = { currentTime: 1000, duration: 7200, paused: false, seeking: false };
  const rebuildFails = { on: false };
  const retrying = { on: false };
  const startHeld = { on: false };
  const go = (how: string, session: Session | null, reload = false) => {
    passages.push({ at: Date.now() / 1000, how, to: session ? `${session.mediaBps / 1e6}` : "original", lead });
    playing = session;
    if (session) session.next = null;
    if (reload) lead = 0;
    // Le segment attendu avant de passer est gardé par la séance : il n'est pas chargé deux fois.
    if (session?.loaded) lead += session.segmentS;
    fluid.joins += 1;
    return true;
  };
  const drop = (kept: number) => {
    stale += QUEUED_BITS * Math.max(0, chunks.length - kept);
    chunks = chunks.slice(0, kept);
  };
  const codecOf = (session: Session | null) => session?.codec ?? "ec-3";
  const fluid = {
    get leadS() {
      return lead;
    },
    joinTargetS: 0,
    get fullLeadS() {
      return playing ? 30 : full;
    },
    get sceneBps() {
      return playing ? playing.mediaBps : weight();
    },
    sound: { mime: 'audio/mp4; codecs="ec-3"', copied: true },
    joins: 0,
    lastJoin: null,
    get onScreen() {
      return playing;
    },
    gone: false,
    get awaitedMs() {
      return opening === undefined ? 1 : chunks.length || suspended ? Math.max(1, Date.now() - arrivedAt) : 0;
    },
    get stageAhead() {
      return staged !== null;
    },
    yieldLink: (yielded: boolean, now?: boolean) => {
      held = yielded;
      if (now) drop(1);
    },
    suspendOriginal: (wanted: boolean) => {
      suspended = wanted;
      suspensions.push(wanted);
      if (wanted) drop(0);
      return wanted;
    },
    joinIndex: () => (lead > 1.5 ? 0 : null),
    warmReload: () => {},
    needsRebuild: (session: LightSession | null) => webkit && codecOf(session as unknown as Session | null) !== buffer,
    rebuild: async (session: LightSession | null) => {
      if (rebuildFails.on) throw new Error("source refusée");
      buffer = codecOf(session as unknown as Session | null);
      return go("refaite", session as unknown as Session | null);
    },
    toLight: async (session: LightSession, reload: boolean) => go(reload ? "rechargée" : "raccord", session as unknown as Session, reload),
    stage: (enough: (s: number, b: number) => boolean) => new Promise<boolean>((done) => (staged = { seconds: 0, bytes: 0, enough, done })),
    cancelStage: () => {
      staged?.done(false);
      staged = null;
    },
    toOriginal: async () => {
      staged = null;
      return go("raccord", null);
    },
  };
  const host: FluidHost = {
    negotiate: async (step, at, sound, signal) => {
      asked.push({ bps: step.targetBps, sound: sound?.codec ?? null, copied: sound?.copied ?? null });
      await small?.(20_000);
      if (negotiate) return negotiate(step, at, sound, signal);
      return { manifestUrl: `${step.targetBps}:${sound?.codec === "eac3" ? "ec-3" : "mp4a"}`, stop: () => {} };
    },
    playback: () => ({ fluid, openingHold: () => (startHeld.on ? Promise.resolve() : null) }) as unknown as RemuxPlayback,
    video: () => video as unknown as HTMLVideoElement,
    needBps: () => NEED,
    measure: (ms) => {
      const last = got.filter((g) => Date.now() - g.at <= ms);
      return { bytes: last.reduce((n, g) => n + g.bits / 8, 0), receivingMs: last.length * DT * 1000 } as never;
    },
    allowed: () => true,
    blocked: () => false,
    unstable: () => retrying.on,
    log: () => ({ note: (text) => void notes.push(text) }),
    trace: () => {},
    report: (fields) => void reports.push(fields),
    changed: () => {},
  };
  const fluidSwitch = new FluidSwitch(host);
  fluidSwitch.start();
  const load = (l: Load, bits: number) => {
    l.left -= bits;
    if (l.left <= 0) l.done();
    return l.left <= 0;
  };
  /** Un dixième de seconde : tout ce qui se charge se partage le lien. */
  const step = async () => {
    const light = playing;
    if (light && !light.next && lead < 27 && !filled.on) light.next = { left: light.mediaBps * light.segmentS, since: Date.now(), done: () => {} };
    const joins = opened.flatMap((s) => s.joins.map((j) => [s, j] as const));
    if (light) suspended = false;
    const original = !light && !suspended && lead < full;
    if (opening !== undefined) {
      if (light) chunks = [];
      else while (original && chunks.length < (held ? 1 : 6)) {
        if (chunks.length === 0) arrivedAt = Date.now();
        chunks.push({ left: CHUNK_BITS, since: Date.now(), done: () => {} });
      }
    }
    const reading = opening === undefined ? Number(original) : chunks.length;
    const flows = joins.length + Number(!!light?.next) + reading + asks.length + Number(!!staged && !kept.on);
    const each = stale > 0 ? 0 : (mbps * 1e6 * DT) / Math.max(1, flows);
    stale = Math.max(0, stale - mbps * 1e6 * DT);
    if (each && flows) arrivedAt = Date.now();
    // Un segment léger ne remplit pas le lien : seuls ses octets comptent.
    const spareBits = light?.next ? Math.max(0, each - light.next.left) : 0;
    if (each && flows) got = [...got, { at: Date.now(), bits: each * flows - spareBits }].slice(-200);
    for (const chunk of [...chunks])
      if (load(chunk, each)) {
        chunks = chunks.filter((c) => c !== chunk);
        lead += CHUNK_BITS / weight();
      }
    for (const ask of [...asks])
      if (load(ask, each)) {
        asks = asks.filter((a) => a !== ask);
      }
    for (const [session, join] of joins) if (load(join, each)) {
      session.loaded = true;
      session.joins = session.joins.filter((j) => j !== join);
    }
    if (light?.next && load(light.next, each)) {
      // Sous 100 Ko, un segment ne dit rien du meilleur débit (`fetchBytes`).
      const bits = light.mediaBps * light.segmentS;
      if (bits >= 0.8e6) light.best = Math.max(light.best, (bits * 1000) / Math.max(100, Date.now() - light.next.since));
      light.landed = [...light.landed, { from: light.next.since + 1, to: Date.now() + 40 }].slice(-6);
      light.next = null;
      lead += light.segmentS;
    }
    if (original && opening === undefined) lead += each / weight();
    if (staged) {
      const read = kept.on ? 2 * weight() * DT : each;
      staged.seconds += read / weight();
      staged.bytes += read / 8;
      if (staged.enough(staged.seconds, staged.bytes)) staged.done(true);
    }
    // Ce qui manque à ce pas : un filet d'octets ne fait pas jouer le film.
    frozen += Math.max(0, DT - lead);
    video.currentTime += Math.min(DT, lead);
    lead = Math.max(0, lead - DT);
    await vi.advanceTimersByTimeAsync(DT * 1000);
  };
  return {
    fluid,
    fluidSwitch,
    asked,
    passages,
    reports,
    notes,
    video,
    rebuildFails,
    retrying,
    startHeld,
    kept,
    filled,
    suspensions,
    frozen: () => frozen,
    joining: () => opened.some((s) => s !== playing && s.joins.length > 0),
    empty: () => void (lead = 0),
    to: () => passages.map((p) => p.to),
    run: async (seconds: number, link: number) => {
      mbps = link;
      for (let i = 0; i < seconds / DT; i++) await step();
    },
    until: async (seen: () => boolean, link: number, limit = 200) => {
      mbps = link;
      for (let i = 0; i < limit / DT && !seen(); i++) await step();
      expect(seen()).toBe(true);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  opened.length = 0;
  vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("d'une version allégée à l'autre", () => {
  it("un lien tombé à 0,8 : 1,5 d'abord, puis le palier qu'il porte, et plus rien ne bouge", async () => {
    const w = world();
    await w.run(200, 0.8);
    expect(w.to()).toEqual(["1.5", "0.6"]);
    expect(w.fluidSwitch.counts).toMatchObject({ down: 2, raised: 0, rebuilt: 0 });
    expect(w.reports.at(-1)).toMatchObject({ to: "light", lighterMbps: 0.6, fromMbps: 1.5 });
    w.fluidSwitch.close();
  });

  it("après une chute, le palier se choisit sur le dernier segment, pas sur le meilleur", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.state === "light", 3);
    expect(w.to()).toEqual(["1.5"]);
    await w.run(12, 2.8);
    const before = w.asked.length;
    await w.until(() => w.asked.length > before, 0.4);
    expect(w.asked[before].bps).toBe(350_000);
    w.fluidSwitch.close();
  });

  it("le lien se remet : palier par palier, puis l'original ; le journal distingue les montées", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(90, 2.6);
    expect(w.fluidSwitch.step?.targetBps).toBe(1_500_000);
    expect(w.fluidSwitch.counts.raised).toBeGreaterThan(0);
    expect(w.fluidSwitch.fields().fluid).toContain(`p${w.fluidSwitch.counts.raised} k0`);
    expect(w.notes.join("\n")).toContain("source montée 1.5 Mb/s après");
    await w.until(() => w.fluidSwitch.state === "original", 80);
    expect(w.passages.filter((p) => p.how === "rechargée")).toEqual([]);
    w.fluidSwitch.close();
  });

  it("un lien rétabli d'un coup livre chaque segment entre deux regards : la version la plus légère n'est pas gardée pour autant", async () => {
    // Une scène calme : la version pèse bien moins que son palier, et quinze secondes n'en font pas de quoi mesurer le lien.
    const w = world({ negotiate: async (step) => ({ manifestUrl: `${step.targetBps < 1e6 ? 120_000 : step.targetBps}:mp4a`, stop: () => {} }) });
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(40, 0.5);
    await w.until(() => w.fluidSwitch.state === "original", 60, 90);
    w.fluidSwitch.close();
  });

  it.each([15, 25, 45, 90])("%i s de creux à 0,5, puis 60 Mb/s : la première montée ne se juge pas sur le creux", async (hollow) => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(hollow, 0.5);
    const before = w.passages.length;
    await w.until(() => w.passages.length > before, 60, 15);
    expect(Number(w.to().at(-1))).toBeGreaterThan(10);
    expect(w.notes.join("\n")).not.toMatch(/trop lourd \(1\d Mb/);
    await w.until(() => w.fluidSwitch.state === "original", 60, 15);
    w.fluidSwitch.close();
  });

  it("une montée demandée juste avant une rechute cède, le film continue", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.until(() => (w.asked.at(-1)?.bps ?? 0) > 1e7, 60, 30);
    const before = w.passages.length;
    await w.run(40, 0.5);
    expect(w.passages).toHaveLength(before);
    expect(w.frozen()).toBeLessThan(1);
    w.fluidSwitch.close();
  });

  it("un lien qui retombe toutes les quarante-cinq secondes n'est pas suivi à chaque fois", async () => {
    const w = world();
    for (let i = 0; i < 7; i++) {
      await w.run(45, 0.5);
      await w.run(45, 8);
    }

    expect(w.passages.length).toBeLessThan(10);
    expect(w.frozen()).toBe(0);
    w.fluidSwitch.close();
  });

  it.each([30, 24])("l'essai de l'original compte ce que la version allégée prend au lien : %i Mb/s pour un film de 20", async (link) => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.run(120, link);
    // Vingt-quatre ne portent pas l'original avec la marge voulue : la version allégée reste, comme avant.
    expect(w.fluidSwitch.state).toBe(link === 30 ? "original" : "light");
    w.fluidSwitch.close();
  });

  it("le lien retombe pendant une montée : elle est rendue, rien n'est compté contre la bascule", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    const before = w.passages.length;
    await w.until(() => w.fluidSwitch.live().next?.kind === "preparing", 2.6);
    await w.run(40, 0.36);
    expect(w.passages).toHaveLength(before);
    expect(w.fluidSwitch.usable).toBe(true);
    w.fluidSwitch.close();
  });

  it("des montées refusées par le serveur n'arrêtent pas la bascule", async () => {
    let low = false;
    const w = world({
      negotiate: async (step) => {
        if (low && step.targetBps > 350_000) throw new LightUnfit("refusée");
        low ||= step.targetBps === 350_000;
        return { manifestUrl: `${step.targetBps}:mp4a`, stop: () => {} };
      },
    });
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    const before = w.asked.length;
    await w.run(200, 2.6);
    expect(w.asked.length - before).toBeGreaterThan(1);
    // L'attente double : pas une demande toutes les vingt secondes.
    expect(w.asked.length - before).toBeLessThan(5);
    expect(w.fluidSwitch.usable).toBe(true);
    expect(w.fluidSwitch.step?.targetBps).toBe(350_000);
    w.fluidSwitch.close();
  });

  it("un blocage pendant une montée la rend, au lieu de recharger la position sur une version plus lourde", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.until(() => w.fluidSwitch.live().next?.kind === "preparing", 2.6);
    const before = w.passages.length;
    expect(w.fluidSwitch.urgent()).toBe(true);
    expect(w.fluidSwitch.live().next).toBeNull();
    await w.run(5, 2.6);
    expect(w.passages).toHaveLength(before);
    w.fluidSwitch.close();
  });

  it("le lien tombe pendant la préparation : 1,5 d'abord ; moins seulement quand le segment à 1,5 ne passe pas", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.live().next?.kind === "preparing", 10);
    expect(w.asked.map((a) => a.bps)).toEqual([5_000_000]);
    await w.until(() => w.passages.length > 0, 0.3);
    expect(w.asked.map((a) => a.bps)).toEqual([5_000_000, 1_500_000, 350_000]);
    expect(w.to()).toEqual(["0.35"]);
    w.fluidSwitch.close();
  });

  it("à l'arrêt, une version prête que le lien ne porte plus n'est pas rechargée : celle qui passe est demandée", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.live().next?.kind === "ready", 10);
    await w.run(4, 1);
    if (w.passages.length === 0) w.fluidSwitch.urgent();
    await w.until(() => w.passages.length > 0, 1);
    expect(w.to()).toEqual(["1.5"]);
    w.fluidSwitch.close();
  });

  it("un saut fait repartir l'encodeur : son attente n'est pas un lien lent", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.state === "light", 4);
    await w.run(10, 4);
    const before = w.asked.length;
    w.video.currentTime += 600;
    // Rien n'arrive pendant neuf secondes, puis tout revient.
    await w.run(9, 0.0001);
    await w.run(10, 8);
    expect(w.asked.slice(before).filter((a) => a.bps < 1_500_000)).toEqual([]);
    w.fluidSwitch.close();
  });
});

describe("ce que le lien porte, au poids de la scène", () => {
  it("une montée à 13 demandée, le lien retombe à 7 : elle est rendue", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.until(() => (w.asked.at(-1)?.bps ?? 0) > 1e7, 60, 30);
    await w.run(40, 7);
    expect(w.to().filter((to) => Number(to) > 10)).toEqual([]);
    w.fluidSwitch.close();
  });

  it("une scène à 40 d'un film de 20, sur un lien de 40 : l'original attend qu'elle finisse", async () => {
    const until = 260;
    const w = world({ scene: (s) => (s > 60 && s < until ? 40e6 : 0) });
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.until(() => w.fluidSwitch.state === "original", 40, 300);
    expect(w.fluidSwitch.counts.tries).toBeGreaterThan(1);
    expect(w.video.currentTime - 1000).toBeGreaterThan(until - 30);
    w.fluidSwitch.close();
  });

  it("un essai manqué de peu, part de l'allégée comprise, n'allonge pas l'attente du suivant", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.run(300, 24);
    expect(w.fluidSwitch.counts.tries).toBeGreaterThanOrEqual(5);
    w.fluidSwitch.close();
  });

  it.each([
    [20, 17, 30],
    [20, 18, 30],
    [80, 75, 9],
  ])("film de %i, lien de %i, %i s d'avance : la pente est douce, mais une version est prête avant l'arrêt", async (need, link, full) => {
    const w = world({ need: need * 1e6, full });
    await w.run(30, 1.5 * need);
    await w.run(400, link);
    expect(w.passages.length).toBeGreaterThan(0);
    expect(w.frozen()).toBeLessThan(1.5);
    w.fluidSwitch.close();
  });

  it.each([
    ["21", (): number => 21],
    ["24", (): number => 24],
    ["un creux de 5 s à 2 toutes les minutes", (t: number) => (t % 60 < 5 ? 2 : 45)],
    ["une oscillation 15 / 30", (t: number) => (Math.floor(t / 10) % 2 ? 30 : 15)],
  ])("%s pour un film de 20 : rien ne change", async (_, link) => {
    const w = world();
    for (let t = 0; t < 400; t += 5) await w.run(5, link(t));
    expect(w.passages).toEqual([]);
    expect(w.frozen()).toBe(0);
    w.fluidSwitch.close();
  });

  it("film de 80, version à 21, lien tombé à 6 : 3 est demandé, pas 1,5", async () => {
    const w = world({ need: 80e6, full: 9 });
    await w.run(30, 120);
    await w.until(() => w.fluidSwitch.state === "light", 42);
    expect(Number(w.to()[0])).toBeGreaterThan(18);
    await w.run(1, 42);
    const before = w.asked.length;
    await w.until(() => w.asked.length > before, 6);
    expect(w.asked[before].bps).toBeGreaterThanOrEqual(2_800_000);
    w.fluidSwitch.close();
  });

  it("une scène à 40 pendant deux minutes sur un lien de 25 : la version allégée est prise avant l'arrêt", async () => {
    const w = world({ scene: (s) => (s > 60 && s < 180 ? 40e6 : 0) });
    await w.run(300, 25);
    expect(w.frozen()).toBe(0);
    expect(w.to()[0]).toMatch(/^1\d/);
    w.fluidSwitch.close();
  });

  it.each([
    [14, 6],
    [18, 10],
    [24, 6],
  ])("sur un lien de %i, une scène calme à %i d'un film de 20 ne fait pas revenir l'original", async (link, scene) => {
    const w = world({ scene: () => scene * 1e6 });
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.run(240, link);
    expect(w.fluidSwitch.counts.tries).toBeGreaterThan(0);
    expect(w.to()).not.toContain("original");
    w.fluidSwitch.close();
  });

  it("un essai servi par la mémoire ne prouve rien : ni retour, ni attente allongée", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    w.kept.on = true;
    await w.run(200, 60);
    expect(w.to()).not.toContain("original");
    expect(w.fluidSwitch.counts.tries).toBeGreaterThanOrEqual(5);
    w.fluidSwitch.close();
  });

  it("le lien tombe pendant l'essai : il est rendu, l'avance reste entière", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.until(() => w.fluid.stageAhead, 26, 90);
    await w.run(4, 0.5);
    expect(w.fluid.stageAhead).toBe(false);
    expect(w.fluid.leadS).toBeGreaterThan(15);
    w.fluidSwitch.close();
  });

  it("une montée dont le segment ne vient pas du tout est rendue en six secondes, l'avance encore pleine", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(45, 0.5);
    await w.until(() => w.joining(), 60, 30);
    w.filled.on = true;
    await w.run(7, 0);
    expect(w.joining()).toBe(false);
    expect(w.fluid.leadS).toBeGreaterThan(15);
    w.fluidSwitch.close();
  });

  it("deux secondes à 60 au milieu d'un lien à 0,5 ne font demander aucune montée", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.step?.targetBps === 350_000, 0.4);
    await w.run(60, 0.5);
    const before = w.asked.length;
    await w.run(2, 60);
    await w.run(20, 0.5);
    expect(w.asked.length).toBe(before);
    w.fluidSwitch.close();
  });

  it("des segments de six secondes se comptent pour six : un lien qui porte la version ne la fait pas baisser", async () => {
    const w = world({ negotiate: async (step) => ({ manifestUrl: `${step.targetBps}:mp4a:6`, stop: () => {} }) });
    await w.until(() => w.fluidSwitch.state === "light", 3);
    const before = w.asked.length;
    await w.run(120, 2);
    expect(w.asked.length).toBe(before);
    w.fluidSwitch.close();
  });

  it("la même scène, vingt-cinq secondes : l'avance l'absorbe, rien ne change", async () => {
    const w = world({ scene: (s) => (s > 60 && s < 85 ? 40e6 : 0) });
    await w.run(200, 25);
    expect(w.passages).toEqual([]);
    expect(w.frozen()).toBe(0);
    w.fluidSwitch.close();
  });
});

describe("une version trop lourde sur un lien effondré", () => {
  it("elle joue : la suivante est tout de suite celle que le lien porte", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.state === "light", 12);
    expect(w.to()).toEqual(["6"]);
    await w.run(90, 0.5);
    // Ce que le lien montre depuis deux secondes, pas le plafond d'un segment qui n'est pas fini : 1,5 se préparait pour rien.
    expect(w.asked.map((a) => a.bps).slice(1)).toEqual([350_000]);
    expect(w.to()).toEqual(["6", "0.35"]);
    expect(w.frozen()).toBeLessThan(10);
    w.fluidSwitch.close();
  });

  it("prête, le film arrêté : elle cède sans avoir joué si son premier segment ne passe pas", async () => {
    const w = world();
    await w.until(() => w.fluidSwitch.live().next?.kind === "ready", 12);
    expect(w.asked[0].bps).toBe(6_000_000);
    w.empty();
    await w.run(30, 0.4);
    expect(w.to()).not.toContain("6");
    expect(w.passages.length).toBeGreaterThan(0);
    w.fluidSwitch.close();
  });
});

describe("une chute juste après l'ouverture : peu d'avance, six morceaux de l'original en route", () => {
  const fall = async (link: number, seconds = 90) => {
    const w = world({ opening: 5 });
    await w.run(4, 30);
    await w.run(seconds, link);
    w.fluidSwitch.close();
    return w;
  };

  it.each([
    [0.8, 10],
    // Trois secondes de négociation et cinq d'octets déjà en file, que rien n'arrête : un vrai lecteur fait un peu mieux.
    [0.5, 13],
  ])("à %s Mb/s, moins de %s secondes figées, et le palier que le lien porte", async (link, limit) => {
    const w = await fall(link);
    expect(w.frozen()).toBeLessThan(limit);
    expect(w.passages.length).toBeGreaterThan(0);
    expect(w.asked.at(-1)!.bps).toBeLessThanOrEqual(600_000);
  });

  it("l'original est coupé le temps que la version arrive, une seule fois, et une pause le rend", async () => {
    const w = await fall(0.5);
    expect(w.suspensions).toEqual([true]);
    const back = world({ opening: 5 });
    await back.run(4, 30);
    await back.until(() => back.suspensions.length > 0, 0.5, 30);
    // En pause, l'original a le temps d'arriver : il reprend aussitôt.
    back.video.paused = true;
    await back.run(1, 0.5);
    expect(back.suspensions).toEqual([true, false]);
    back.fluidSwitch.close();
  });

  it("un creux bref ne fait pas baisser la qualité quand l'avance suffit", async () => {
    for (const [seconds, link] of [[3, 2], [5, 2], [5, 0.0001], [12, 2]]) {
      const w = world({ opening: 30 });
      await w.run(60, 60);
      await w.run(seconds, link);
      await w.run(60, 60);
      expect(w.passages).toEqual([]);
      expect(w.frozen()).toBe(0);
      w.fluidSwitch.close();
    }
  });

  it.each([
    // Huit secondes au plus, comme un film de 64 Mb/s sur iPhone.
    [8, 3, 2, 100],
    [8, 5, 2, 100],
    [8, 5, 0.0001, 100],
    // Le lien revient pendant que le segment du raccord se charge : la version prête attend, l'original continue.
    [14, 9, 2, 40],
    [20, 13, 2, 40],
    [16, 9, 8, 40],
  ])("%s s d'avance au plus passent un creux de %s s à %s Mb/s sans changer d'image", async (full, seconds, link, usual) => {
    const w = world({ opening: full, full });
    await w.run(60, usual);
    await w.run(seconds, link);
    await w.run(60, usual);
    expect(w.passages).toEqual([]);
    expect(w.frozen()).toBe(0);
    w.fluidSwitch.close();
  });

  it("un creux trop long pour l'avance : la version allégée, puis l'original vingt secondes plus tard", async () => {
    const w = world({ opening: 8, full: 8 });
    await w.run(60, 100);
    await w.run(8, 2);
    await w.run(60, 100);
    expect(w.to()).toEqual(["1.5", "original"]);
    expect(w.passages[1].at - w.passages[0].at).toBeLessThan(20);
    w.fluidSwitch.close();
  });

  it("un creux qui a fait basculer rend l'original en moins d'une demi-minute", async () => {
    const w = world({ opening: 5 });
    await w.run(4, 30);
    await w.until(() => w.fluidSwitch.state === "light", 1.2, 60);
    await w.until(() => w.fluidSwitch.state === "original", 60, 30);
    w.fluidSwitch.close();
  });

  it("une lecture reprise qui reçoit de nouveau n'est plus une coupure : la version prête sert à la même heure", async () => {
    const fallen = async (retrying: boolean) => {
      const w = world({ opening: 25 });
      await w.run(20, 30);
      await w.until(() => w.fluidSwitch.live().next?.kind === "ready", 0.8, 60);
      const readyAt = Date.now() / 1000;
      w.retrying.on = retrying;
      await w.run(40, 0.8);
      w.fluidSwitch.close();
      return [w.passages.map((p) => [Math.round(p.at - readyAt), p.how, p.to]), w.frozen()];
    };
    expect(await fallen(true)).toEqual(await fallen(false));
  });

  it("un lien qui porte le film ne bascule jamais, même mesuré bas pendant l'ouverture", async () => {
    for (const link of [26, 45, 60]) {
      const w = world({ opening: 0 });
      await w.run(60, link);
      expect(w.passages).toEqual([]);
      w.fluidSwitch.close();
    }
  });

  it("une panne le film arrêté ne coûte ni une minute, ni la main", async () => {
    let failing = true;
    const w = world({
      opening: 3,
      negotiate: async (step) => {
        if (failing) throw new TypeError("Failed to fetch");
        return { manifestUrl: `${step.targetBps}:ec-3`, stop: () => {} };
      },
    });
    await w.run(20, 0.8);
    failing = false;
    expect(w.fluidSwitch.usable).toBe(true);
    await w.until(() => w.passages.length > 0, 0.8, 15);
    w.fluidSwitch.close();
  });
});

it("une ouverture qui retient son départ n'est pas une pause : la version allégée se demande après huit secondes", async () => {
  const w = world({ opening: 0 });
  w.video.paused = true;
  await w.run(12, 0.3);
  expect(w.asked).toEqual([]);
  w.startHeld.on = true;
  await w.run(7, 0.3);
  expect(w.asked).toEqual([]);
  await w.run(5, 0.3);
  expect(w.asked.length).toBeGreaterThan(0);
  w.fluidSwitch.close();
});

it("un départ retenu sur un lien qui se mesure bas ne prépare rien quand le lien suffit au film", async () => {
  const w = world({ opening: 0 });
  w.video.paused = true;
  w.startHeld.on = true;
  await w.run(8, 10);
  w.startHeld.on = false;
  w.video.paused = false;
  await w.run(40, 24);
  expect(w.asked).toEqual([]);
  w.fluidSwitch.close();
});

// iPhone, 4G à 3 Mb/s, film de 64 (28/12/2026) : la version préparée pendant l'ouverture était prête à 15 s, et jetée ; première image à 42 s.
describe("la version préparée pendant l'ouverture, reprise", () => {
  const STEP = { targetBps: 1_500_000, tier: 1 };
  const given = (url = "1500000:mp4a") => ({ manifestUrl: url, stop: vi.fn() });

  it("lue sans rien redemander, et prise dès qu'elle est là", async () => {
    const w = world({ opening: 0, need: 64e6 });
    await w.run(0.5, 3);
    const version = given();
    expect(w.fluidSwitch.adopt(STEP, version)).toBe(true);
    await w.until(() => w.passages.length > 0, 3, 15);
    expect([w.to()[0], w.asked, version.stop.mock.calls.length]).toEqual(["1.5", [], 0]);
    w.fluidSwitch.close();
    expect(version.stop).toHaveBeenCalledTimes(1);
  });

  it("refusée si l'original a déjà de l'avance, ou si une version se prépare", async () => {
    const ahead = world({ opening: 12 });
    await ahead.run(0.5, 3);
    expect(ahead.fluidSwitch.adopt(STEP, given())).toBe(false);
    ahead.fluidSwitch.close();
    const busy = world({ opening: 0, need: 64e6 });
    await busy.until(() => busy.asked.length > 0, 3, 10);
    expect(busy.fluidSwitch.adopt(STEP, given())).toBe(false);
    busy.fluidSwitch.close();
  });

  it("inutilisable : rendue une fois, une autre est demandée aussitôt, sans compter d'échec", async () => {
    const w = world({ opening: 0, need: 64e6 });
    await w.run(0.5, 3);
    const version = given("1500000:inconnu");
    refused.add(version.manifestUrl);
    w.fluidSwitch.adopt(STEP, version);
    await w.until(() => w.passages.length > 0, 3, 25);
    expect([version.stop.mock.calls.length, w.asked.length, w.fluidSwitch.usable]).toEqual([1, 1, true]);
    w.fluidSwitch.close();
    refused.clear();
  });

  it.each([0.5, 1.5, 2.5])("le lien revient après %s s : l'original part, elle est rendue une fois", async (after) => {
    const w = world({ opening: 0, need: 64e6 });
    await w.run(0.5, 3);
    const version = given();
    w.fluidSwitch.adopt(STEP, version);
    await w.run(after, 3);
    await w.run(30, 200);
    expect([w.to(), w.frozen() < after + 2.5]).toEqual([[], true]);
    w.fluidSwitch.close();
    expect(version.stop).toHaveBeenCalledTimes(1);
  });

  // La règle ne naît qu'au premier tour, une demi-seconde après l'ouverture : reprise avant, l'original était suspendu d'emblée.
  it("reprise avant le premier tour, puis le lien revient : l'original part, jamais suspendu", async () => {
    const w = world({ opening: 0, need: 64e6 });
    w.fluidSwitch.adopt(STEP, given());
    await w.run(1.5, 3);
    await w.run(30, 200);
    expect([w.to(), w.suspensions.includes(true)]).toEqual([[], false]);
    w.fluidSwitch.close();
  });

  it("le film quitté pendant sa reprise : rendue une fois", async () => {
    const w = world({ opening: 0, need: 64e6 });
    const version = given();
    w.fluidSwitch.adopt(STEP, version);
    w.fluidSwitch.close();
    await w.run(10, 3);
    expect(version.stop).toHaveBeenCalledTimes(1);
  });
});

// La relecture du 29/12/2026 : l'original suspendu dès quatre secondes ne pouvait plus montrer que le lien était bon.
describe.each([20e6, 64e6])("un départ lent, puis un bon lien, film de %s", (need) => {
  it.each([4.7, 5.5, 6.5])("trois Mb/s pendant %s s : l'original, pas de version allégée", async (slow) => {
    const w = world({ opening: 0, need });
    await w.run(slow, 3);
    await w.run(30, 100);
    expect(w.to()).toEqual([]);
    expect(w.frozen()).toBeLessThan(slow + 1.5);
    w.fluidSwitch.close();
  });
});

it("rien d'arrivé en huit secondes d'ouverture : la plus légère d'emblée, jamais 1,5 qu'il faudrait redemander", async () => {
  const w = world({ opening: 0 });
  await w.run(30, 0);
  expect(w.asked.map((a) => a.bps)).toEqual([350_000]);
  w.fluidSwitch.close();
});

it("la plus légère perdue sur une panne du lien est redemandée telle quelle, pas à 1,5", async () => {
  // Le film a joué quelques secondes, puis le lien tombe à 0,4 et se tait : la demande à 0,35 échoue, et plus rien ne se mesure.
  let lost = false;
  const w = world({
    opening: 6,
    negotiate: async (step) => {
      lost = step.targetBps === 350_000;
      if (lost) throw new TypeError("Load failed");
      return { manifestUrl: `${step.targetBps}:mp4a`, stop: () => {} };
    },
  });
  await w.until(() => lost, 0.4, 90);
  const before = w.asked.length;
  await w.run(60, 0);
  expect(w.asked.length).toBeGreaterThan(before);
  expect(w.asked.slice(before).map((a) => a.bps)).not.toContain(1_500_000);
  w.fluidSwitch.close();
});

describe("là où un tampon ne change pas de codec de son (WebKit, E-AC-3 copié)", () => {
  it("sous 1,5, l'AAC est demandé d'emblée ; la source est refaite une fois, l'avance presque vide, et l'AAC reste en remontant", async () => {
    const w = world({ webkit: true });
    await w.until(() => (w.fluidSwitch.step?.targetBps ?? Infinity) < 1_500_000, 0.8);
    expect(w.asked[0]).toEqual({ bps: 1_500_000, sound: "eac3", copied: true });
    expect(w.asked.slice(1).every((a) => a.sound === "aac" && a.copied === false)).toBe(true);
    const rebuilt = w.passages.filter((p) => p.how === "refaite");
    expect(rebuilt).toHaveLength(1);
    expect(rebuilt[0].lead).toBeLessThanOrEqual(2);
    expect(w.fluidSwitch.usable).toBe(true);
    expect(w.reports.at(-1)).toMatchObject({ rebuilt: true, reloaded: false });

    await w.run(80, 2.6);
    expect(w.fluidSwitch.step?.targetBps).toBe(1_500_000);
    expect(w.asked.at(-1)).toEqual({ bps: 1_500_000, sound: "aac", copied: false });
    expect(w.passages.filter((p) => p.how === "refaite")).toHaveLength(1);

    // Le retour : la source est refaite sur l'original, une fois l'essai réussi.
    await w.until(() => w.fluidSwitch.state === "original", 80);
    expect(w.passages.at(-1)).toMatchObject({ how: "refaite", to: "original" });
    expect(w.fluidSwitch.counts).toMatchObject({ rebuilt: 2, up: 1 });
    w.fluidSwitch.close();
  });

  it("le son d'origine trop lourd à 1,5 : l'AAC est demandé aussitôt, sans compter d'échec", async () => {
    const w = world({
      webkit: true,
      negotiate: async (step, _at, sound) => {
        if (sound?.copied) throw new SoundTooHeavy("son trop lourd pour ce palier");
        return { manifestUrl: `${step.targetBps}:mp4a`, stop: () => {} };
      },
    });
    await w.until(() => w.fluidSwitch.state === "light", 3);
    expect(w.asked.slice(0, 2).map((a) => [a.bps, a.sound])).toEqual([
      [w.asked[0].bps, "eac3"],
      [w.asked[0].bps, "aac"],
    ]);
    expect(w.passages.map((p) => p.how)).toEqual(["refaite"]);
    // La coupure se voit : l'original joue d'abord presque tout ce qu'il a d'avance.
    expect(w.passages[0].lead).toBeLessThanOrEqual(2);
    expect(w.fluidSwitch.usable).toBe(true);
    w.fluidSwitch.close();
  });

  it("la source ne peut pas être refaite : l'autre bascule a la main, et rien n'est redemandé", async () => {
    const w = world({ webkit: true });
    w.rebuildFails.on = true;
    await w.run(200, 0.8);
    expect(w.fluidSwitch.usable).toBe(false);
    expect(w.asked.filter((a) => a.bps < 1_500_000)).toHaveLength(1);
    expect(w.to()).toEqual(["1.5"]);
    w.fluidSwitch.close();
  });
});
