// Changer de piste pendant une version allégée : ce que la bascule fait de la demande, et de ce qui la croise.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FluidSwitch, SoundTooHeavy, type FluidHost } from "../src/engine/fluidSwitch";
import type { RemuxPlayback } from "../src/engine/remuxPlayback";

const AAC = { mime: 'audio/mp4; codecs="mp4a.40.2"', codec: "mp4a.40.2" };

/** Ses segments restent en route tant que c'est vrai. */
const lien = { hang: false };
/** Comme la vraie : le signal donné à l'ouverture la coupe pour toute sa vie. */
vi.mock("../src/engine/lightSession", () => ({
  LightSession: {
    open: async (url: string, _at: number, { signal }: { signal?: AbortSignal } = {}) => {
      const abort = new AbortController();
      signal?.addEventListener("abort", () => abort.abort(), { once: true });
      const { hang } = lien;
      const bytes = () =>
        new Promise((resolve, reject) => {
          const cut = () => reject(new DOMException("coupée", "AbortError"));
          if (abort.signal.aborted) return cut();
          if (!hang) return resolve(new Uint8Array(1));
          abort.signal.addEventListener("abort", cut);
        });
      return {
        get dead() {
          return abort.signal.aborted;
        },
        url, bytes, segments: [{ at: 0, duration: 3 }], video: { mime: "video/mp4", codec: "avc1" }, audio: AAC, mediaBps: null, bestBps: null, silentMs: 0, landed: [],
        abandon: () => {},
        close: () => abort.abort(),
      };
    },
  },
}));

/** Un film en version allégée sur la piste 2 ; le fichier en a trois. */
async function bench({ ask, until = "light" }: { ask?: (track: number) => Promise<void>; until?: "light" | "preparing" } = {}) {
  const [asked, stopped]: [{ track: number; mbps: number; codec?: string; copied?: boolean; at: number }[], number[]] = [[], []];
  const [suspended, original, reports]: [boolean[], boolean[], Record<string, unknown>[]] = [[], [], []];
  const state = { track: 2, wanted: 2, mbps: 5, lead: 14, accept: true, blocked: false, mute: false, joining: false };
  const fluid = {
    get leadS() {
      return state.lead;
    },
    get track() {
      return state.track;
    },
    fullLeadS: 30,
    joinTargetS: 112,
    headS: 100,
    sceneBps: null,
    sound: { mime: null as string | null, copied: false },
    soundOf: () => ({ mime: 'audio/mp4; codecs="ec-3"', copied: true }),
    joins: 0,
    lastJoin: null,
    onScreen: null,
    gone: false,
    awaitedMs: 1,
    stageAhead: false,
    yieldLink: () => {},
    suspendOriginal: (held: boolean) => {
      original.push(held);
      return held;
    },
    suspendLight: (held: boolean) => {
      suspended.push(held);
      return held && !state.joining;
    },
    joinIndex: () => 0,
    warmReload: () => {},
    needsRebuild: () => false,
    cancelStage: vi.fn(),
    stage: vi.fn(async () => false),
    toLight: async () => {
      fluid.joins += 1;
      return true;
    },
    rebuild: vi.fn(async (_: unknown, more?: { track?: number }): Promise<boolean> => {
      if (!state.accept) return false;
      fluid.joins += 1;
      if (more?.track !== undefined) state.track = more.track;
      return true;
    }),
  };
  const video = { currentTime: 100, duration: 6000, paused: false, seeking: false };
  const host: FluidHost = {
    negotiate: async (step, at, sound) => {
      const track = state.wanted;
      asked.push({ track, mbps: step.targetBps / 1e6, codec: sound?.codec, copied: sound?.copied, at });
      await ask?.(track);
      return { manifestUrl: `v${asked.length}`, stop: () => void stopped.push(track) };
    },
    playback: () => ({ fluid, openingHold: () => null }) as unknown as RemuxPlayback,
    video: () => video as unknown as HTMLVideoElement,
    needBps: () => 20e6,
    measure: (ms) => (state.mute ? null : { bytes: (state.mbps * 1e6 * ms) / 8000, receivingMs: ms }) as never,
    allowed: () => true,
    blocked: () => state.blocked,
    unstable: () => false,
    log: () => ({ note: () => {} }),
    trace: () => {},
    report: (fields) => void reports.push(fields),
    changed: () => {},
  };
  const sw = new FluidSwitch(host);
  sw.start();
  const run = async (seconds: number) => {
    for (let t = 0; t < seconds; t += 0.5) {
      video.currentTime += 0.5;
      await vi.advanceTimersByTimeAsync(500);
    }
  };
  for (let i = 0; i < 60 && (until === "light" ? sw.state !== "light" : sw.live().next === null); i++) {
    state.lead = Math.max(2, state.lead - 0.25);
    await run(0.5);
  }
  expect(sw.state).toBe(until === "light" ? "light" : "original");
  state.lead = 20;
  const change = (track: number) => {
    state.wanted = track;
    return sw.changeTrack(track);
  };
  return { sw, fluid, state, asked, stopped, suspended, original, reports, run, change };
}

/** Une réponse que le test libère. */
function gate() {
  const waiting: (() => void)[] = [];
  return { wait: () => new Promise<void>((resolve) => waiting.push(resolve)), open: () => waiting.splice(0).forEach((go) => go()) };
}

describe("changer de piste pendant une version allégée", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    lien.hang = false;
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("la même version, l'autre son, à partir de la tête ; l'ancienne se tait puis son encodage s'arrête", async () => {
    const b = await bench();
    const { mbps } = b.asked.at(-1)!;
    const done = b.change(3);
    await b.run(1);
    expect(await done).toBe("done");
    expect(b.asked.at(-1)).toEqual({ track: 3, mbps, codec: "eac3", copied: true, at: 100 });
    expect(b.fluid.rebuild).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ track: 3 }));
    expect(b.suspended).toEqual([true]);
    expect(b.stopped).toEqual([2]);
    expect([b.sw.state, b.sw.step!.targetBps / 1e6, b.sw.counts.rebuilt]).toEqual(["light", mbps, 1]);
    expect(b.reports.at(-1)).toMatchObject({ to: "light", rebuilt: true });
    b.sw.close();
  });

  it("trois demandes de suite : seule la dernière est jouée, et chaque encodage abandonné est arrêté", async () => {
    const hold = gate();
    const b = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : hold.wait()) });
    const [first, second, third] = [b.change(3), b.change(4), b.change(3)];
    await b.run(1);
    hold.open();
    await b.run(2);
    expect(await Promise.all([first, second, third])).toEqual(["replaced", "replaced", "done"]);
    expect(b.state.track).toBe(3);
    // Celle partie la première, refermée à sa réponse tardive, et celle qui jouait ; la deuxième n'a rien ouvert.
    expect(b.stopped.sort()).toEqual([2, 3]);
    b.sw.close();
  });

  it("une demande remplacée alors qu'elle attend Jellyfin : la suivante n'attend pas, et la réponse tardive est refermée", async () => {
    const hold = gate();
    const b = await bench({ ask: (track) => (track === 3 ? hold.wait() : Promise.resolve()) });
    const first = b.change(3);
    await b.run(1);
    const second = b.change(4);
    await b.run(1);
    expect(await first).toBe("replaced");
    expect(await second).toBe("done");
    expect(b.state.track).toBe(4);
    hold.open();
    await b.run(1);
    expect(b.stopped).toEqual([2, 3]);
    b.sw.close();
  });

  it("revenir à la piste qu'on entend encore : la version qui joue reprend où elle en était", async () => {
    const hold = gate();
    const b = await bench({ ask: (track) => (track === 3 ? hold.wait() : Promise.resolve()) });
    const first = b.change(3);
    await b.run(1);
    const back = b.change(2);
    await b.run(1);
    expect(await back).toBe("unchanged");
    expect(await first).toBe("replaced");
    expect(b.suspended.at(-1)).toBe(false);
    expect(b.fluid.rebuild).not.toHaveBeenCalled();
    hold.open();
    await b.run(1);
    expect(b.stopped).toEqual([3]);
    b.sw.close();
  });

  it("Jellyfin refuse : la main est rendue, sans interdire la bascule ; lent sans fin : trente secondes, pas plus", async () => {
    const b = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : Promise.reject(new Error("négociation 500"))) });
    const refused = b.change(3);
    await b.run(1);
    expect(await refused).toBe("failed");
    expect([b.suspended.at(-1), b.sw.usable, b.sw.state]).toEqual([false, true, "light"]);
    b.sw.close();

    const slow = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : new Promise(() => {})) });
    let outcome = "";
    void slow.change(3).then((o) => (outcome = o));
    await slow.run(28);
    expect(outcome).toBe("");
    await slow.run(4);
    expect(outcome).toBe("failed");
    slow.sw.close();
  });

  it("page cachée, le temps ne compte pas", async () => {
    const hold = gate();
    const b = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : hold.wait()) });
    const done = b.change(3);
    b.state.blocked = true;
    await b.run(120);
    b.state.blocked = false;
    hold.open();
    await b.run(1);
    expect(await done).toBe("done");
    b.sw.close();
  });

  it("un son que le palier ne porte pas : redemandé en AAC", async () => {
    let refusals = 0;
    const b = await bench({ ask: async (track) => { if (track === 3 && refusals++ === 0) throw new SoundTooHeavy("trop lourd"); } });
    const done = b.change(3);
    await b.run(1);
    expect(await done).toBe("done");
    expect(b.asked.slice(-2).map((a) => a.codec)).toEqual(["eac3", "aac"]);
    b.sw.close();
  });

  it("pendant l'essai du retour : l'essai s'arrête, la piste change ; et rien d'autre ne se décide", async () => {
    const b = await bench();
    let stop = () => {};
    b.fluid.stage.mockImplementation(() => new Promise<boolean>((resolve) => (stop = () => resolve(false))));
    b.fluid.cancelStage.mockImplementation(() => stop());
    b.state.mbps = 60;
    for (let i = 0; i < 200 && b.fluid.stage.mock.calls.length === 0; i++) await b.run(0.5);
    expect(b.fluid.stage).toHaveBeenCalled();
    const done = b.change(3);
    await b.run(1);
    expect(await done).toBe("done");
    expect(b.state.track).toBe(3);
    b.sw.close();
  });

  it("la place refusée un instant (un saut) : redemandée ; fermée pendant l'attente : tout est arrêté", async () => {
    const b = await bench();
    b.state.accept = false;
    const done = b.change(3);
    await b.run(2);
    expect(b.fluid.rebuild.mock.calls.length).toBeGreaterThan(1);
    b.state.accept = true;
    await b.run(1);
    expect(await done).toBe("done");

    b.state.accept = false;
    const late = b.change(4);
    await b.run(1);
    b.sw.close();
    await b.run(1);
    expect(await late).toBe("replaced");
    expect(b.stopped.sort()).toEqual([2, 3, 4]);
  });

  it("l'original joue : à l'hôte de reconstruire", async () => {
    const sw = new FluidSwitch({ playback: () => ({ fluid: { cancelStage: () => {}, suspendOriginal: () => false } }), log: () => ({ note: () => {} }) } as unknown as FluidHost);
    expect(await sw.changeTrack(3)).toBe("original");
  });

  const playingOf = (sw: unknown) => (sw as { playing: { session: { url: string; dead: boolean } } }).playing.session;

  it("remplacé pendant le chargement du premier segment : l'encodage doit être arrêté", async () => {
    const b = await bench();
    b.fluid.rebuild.mockImplementation(async (s: unknown, more?: { track?: number }) => { await (s as { bytes: (i: number) => Promise<unknown> }).bytes(0); b.fluid.joins += 1; b.state.track = more!.track!; return true; });
    lien.hang = true;
    const first = b.change(3);
    await b.run(1);
    lien.hang = false;
    const second = b.change(4);
    await b.run(1);
    expect(await Promise.all([first, second])).toEqual(["replaced", "done"]);
    expect(b.stopped.sort()).toEqual([2, 3]);
    b.sw.close();
  });

  it("trente secondes passées pendant le premier segment : l'encodage doit être arrêté", async () => {
    const b = await bench();
    b.fluid.rebuild.mockImplementation(async (s: unknown) => { await (s as { bytes: (i: number) => Promise<unknown> }).bytes(0); return true; });
    lien.hang = true;
    const first = b.change(3);
    await b.run(35);
    lien.hang = false;
    expect(await first).toBe("failed");
    expect(b.stopped).toEqual([3]);
    b.sw.close();
  });

  it("acceptée, pas encore posée, puis la même piste redemandée : la version qui joue doit rester vivante", async () => {
    const b = await bench();
    b.fluid.rebuild.mockImplementation(async (_: unknown, more?: { track?: number }) => { b.state.track = more!.track!; return true; });
    const first = b.change(3);
    await b.run(0.5);
    const mid = b.change(2);
    const back = b.change(3);
    await b.run(1);
    expect(await Promise.all([first, mid, back])).toEqual(["replaced", "replaced", "unchanged"]);
    expect(playingOf(b.sw).dead).toBe(false);
    b.sw.close();
  });

  it("les trente secondes tombent entre l'acceptation et la pose", async () => {
    const hold = gate();
    const b = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : hold.wait()) });
    b.fluid.rebuild.mockImplementation(async (_: unknown, more?: { track?: number }) => { b.state.track = more!.track!; setTimeout(() => (b.fluid.joins += 1), 1500); return true; });
    const done = b.change(3);
    await b.run(29);
    hold.open();
    await b.run(4);
    expect(await done).toBe("done");
    expect(playingOf(b.sw).dead).toBe(false);
    b.sw.close();
  });

  it("hors ligne, une demande abandonnée ne doit plus rien demander", async () => {
    let off = false;
    const b = await bench({ ask: () => (off ? Promise.reject(new TypeError("Failed to fetch")) : Promise.resolve()) });
    off = true;
    b.state.mute = true;
    const first = b.change(3);
    await b.run(2);
    const back = b.change(2);
    await b.run(1);
    expect(await Promise.all([first, back])).toEqual(["replaced", "unchanged"]);
    const n = b.asked.length;
    b.state.blocked = true;
    await b.run(10);
   
    expect(b.asked.length - n).toBe(0);
    b.sw.close();
  });

  it("descente en train d'être acceptée quand la piste change, puis retour : la version qui joue doit rester vivante", async () => {
    const b = await bench();
    let go = () => {};
    b.fluid.toLight = ((_: unknown, _reload: boolean, cancelled: () => boolean) =>
      new Promise<boolean>((ok) => {
        go = () => {
          if (cancelled()) return ok(false);
          b.fluid.joins += 1;
          ok(true);
        };
      })) as never;
    const inner = b.sw as unknown as { busy: boolean; preparation: unknown; prepare: (l: number, n: number, s: unknown) => void; goLight: (r: boolean) => Promise<void>; step: { targetBps: number } };
    b.state.lead = 14;
    inner.preparation = null;
    inner.prepare(1e6, 20e6, { ...inner.step, targetBps: 1.5e6 });
    for (let i = 0; i < 20 && (inner.preparation as { state: string } | null)?.state !== "ready"; i++) await Promise.resolve();
   
    if (!inner.busy) void inner.goLight(true);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(20);
    expect(inner.busy).toBe(true);
    const first = b.change(3); const back = b.change(2);
    go();
    await b.run(1);
    expect(await Promise.all([first, back])).toEqual(["replaced", "unchanged"]);
    expect(playingOf(b.sw).dead).toBe(false);
    b.sw.close();
  });

  it("recliquer la piste déjà entendue ne doit pas défaire la descente en préparation", async () => {
    const b = await bench();
    const inner = b.sw as unknown as { preparation: { state: string } | null; prepare: (l: number, n: number, s: unknown) => void; step: { targetBps: number } };
    const hold = gate();
    (b.sw as unknown as { host: { negotiate: unknown } }).host.negotiate = () => hold.wait().then(() => ({ manifestUrl: "x", stop: () => {} }));
    inner.prepare(1e6, 20e6, { ...inner.step, targetBps: 1.5e6 });
    expect(inner.preparation?.state).toBe("running");
    const same = b.change(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(await same).toBe("unchanged");
    expect(inner.preparation).not.toBeNull();
    b.sw.close();
  });

  it("l'original joue encore, une version allégée se prépare : la nouvelle piste arrive directement par elle", async () => {
    const b = await bench({ until: "preparing" });
    const step = b.sw.trackStep!;
    expect(step.targetBps).toBeGreaterThan(0);
    const done = b.change(3);
    expect(b.sw.trackStep).toEqual(step);
    await b.run(1);
    expect(await done).toBe("done");
    expect(b.original[0]).toBe(true);
    expect(b.stopped).toEqual([2]);
    expect([b.sw.state, b.sw.step, b.sw.counts.down]).toEqual(["light", step, 1]);
    b.sw.close();
  });

  it("la même, refusée par Jellyfin : l'original reprend, à l'hôte de reconstruire dessus", async () => {
    const b = await bench({ until: "preparing", ask: (track) => (track === 2 ? Promise.resolve() : Promise.reject(new Error("négociation 500"))) });
    const done = b.change(3);
    await b.run(1);
    expect(await done).toBe("original");
    expect(b.original.at(-1)).toBe(false);
    expect(b.sw.state).toBe("original");
    b.sw.close();
  });

  it("la même, Jellyfin muet : au bout du délai, le lecteur serveur, pas l'original sur ce lien", async () => {
    const b = await bench({ until: "preparing", ask: (track) => (track === 2 ? Promise.resolve() : new Promise(() => {})) });
    const done = b.change(3);
    await b.run(65);
    expect(await done).toBe("failed");
    expect(b.original.at(-1)).toBe(false);
    b.sw.close();
  });

  it("choisie juste après un passage, pas encore posé : la suspension refusée est redemandée jusqu'à être prise, puis plus", async () => {
    const b = await bench({ ask: (track) => (track === 2 ? Promise.resolve() : new Promise(() => {})) });
    b.state.joining = true;
    void b.change(3);
    await b.run(3);
    const before = b.suspended.length;
    expect(before).toBeGreaterThan(2);
    b.state.joining = false;
    await b.run(5);
    expect([b.suspended.length, b.suspended.every(Boolean)]).toEqual([before + 1, true]);
    b.sw.close();
  });

  it("la même, le lien largement revenu : rien d'allégé, la reconstruction ordinaire", async () => {
    const b = await bench({ until: "preparing" });
    b.state.mbps = 80;
    expect(b.sw.trackStep).toBeNull();
    b.sw.close();
  });
});
