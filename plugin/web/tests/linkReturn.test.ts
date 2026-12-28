import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkReturn, MIN_REMAINING_S, PROBE_GAP_MS, PROOF_GAP_MS, RETURN_WAIT_MAX_MS, RETURN_WAIT_MS, playsQuietly, probeLink, startingBps, type ReturnHost } from "../src/linkReturn";

const SOURCE = 12_500_000;
const received = (mbps: number) => ({ bytes: (mbps * 1e6 * 20) / 8, receivingMs: 20_000 });

describe("le débit de départ de jellyfin-web", () => {
  it("la moitié du débit reçu, un palier fixe sur un lien faible, jamais plus que le réglage du spectateur", () => {
    expect(startingBps([received(8)], SOURCE, 200e6)).toBe(4_000_000);
    expect(startingBps([received(3)], SOURCE, 200e6)).toBe(1_500_000);
    expect(startingBps([received(1.5)], SOURCE, 200e6)).toBe(1_000_000);
    expect(startingBps([received(0.8)], SOURCE, 200e6)).toBe(600_000);
    expect(startingBps([received(0.2)], SOURCE, 200e6)).toBe(350_000);
    expect(startingBps([received(8)], SOURCE, 3e6)).toBe(3_000_000);
  });
  it("la fenêtre la plus récente qui dit quelque chose, et jamais plus de 70 % du fichier", () => {
    expect(startingBps([received(3), received(40)], SOURCE, 200e6)).toBe(1_500_000);
    expect(startingBps([null, received(8)], SOURCE, 200e6)).toBe(4_000_000);
    expect(startingBps([received(60)], SOURCE, 200e6)).toBe(8_750_000);
  });
  it("une coupure ne se mesure pas : 1,5 Mb/s", () => {
    expect(startingBps([null], SOURCE, 200e6)).toBe(1_500_000);
    expect(startingBps([{ bytes: 1000, receivingMs: 20_000 }], SOURCE, 200e6)).toBe(1_500_000);
    expect(startingBps([{ bytes: 0, receivingMs: 0 }], SOURCE, 200e6)).toBe(1_500_000);
  });
});

/** Un film qui joue à l'heure de l'horloge, et un lien dont on choisit le débit. */
function film(bps: number | null = 30e6) {
  const f = {
    now: 0,
    bps,
    quiet: true,
    ahead: 30,
    shift: 0,
    length: 7200,
    prepared: [] as number[],
    returned: [] as number[],
    discarded: 0,
    /** La part lue du début ; `null` : ouverture impossible. */
    read: 1 as number | null,
    probes: [] as number[],
    signal: null as AbortSignal | null,
    link: null as unknown as LinkReturn,
    host: null as unknown as ReturnHost,
    async run(seconds: number) {
      for (let i = 0; i < seconds * 4; i += 1) {
        f.now += 250;
        f.link.tick(f.host);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      }
    },
  };
  const position = () => f.now / 1000 + f.shift;
  f.host = {
    ready: () => f.quiet,
    position,
    remaining: () => f.length - position(),
    ahead: () => f.ahead,
    sourceBps: SOURCE,
    url: "/x",
    headers: () => ({}),
    prepare: async (at, signal) => (f.prepared.push(at), (f.signal = signal), f.read === null ? null : () => f.read!),
    discard: () => (f.discarded += 1),
    returnTo: (at) => f.returned.push(at),
    note: () => {},
  };
  f.link = new LinkReturn(() => f.now, async () => (f.probes.push(f.now), f.bps));
  f.link.left("film");
  return f;
}

describe("le retour à Lumen", () => {
  it("attend une minute, mesure deux fois, prépare plus loin, puis revient à la position préparée", async () => {
    const f = film();
    await f.run(59);
    expect(f.probes).toEqual([]);
    await f.run(12);
    expect(f.probes).toHaveLength(2);
    expect(f.probes[1] - f.probes[0]).toBeGreaterThanOrEqual(PROOF_GAP_MS);
    expect(f.prepared).toHaveLength(1);
    expect(f.returned).toEqual([]);
    await f.run(25);
    expect(f.returned).toEqual(f.prepared);
    expect(Number.isInteger(f.returned[0])).toBe(true);
  });

  it("un lien sous 1,3 fois le fichier ne suffit pas, et les sondes s'espacent", async () => {
    const f = film(SOURCE * 1.29);
    await f.run(400);
    expect(f.returned).toEqual([]);
    expect(f.probes.length).toBe(3);
    expect(f.probes[2] - f.probes[1]).toBeGreaterThanOrEqual(2 * PROBE_GAP_MS);
  });

  it("une embellie que la seconde sonde dément ne fait pas revenir", async () => {
    const f = film();
    await f.run(61);
    f.bps = 5e6;
    await f.run(40);
    expect(f.probes).toHaveLength(2);
    expect(f.prepared).toEqual([]);
  });

  it("ni en pause ou hors de la page, ni sans avance, ni près de la fin", async () => {
    for (const spoil of [(f: ReturnType<typeof film>) => (f.quiet = false), (f: ReturnType<typeof film>) => (f.ahead = 8), (f: ReturnType<typeof film>) => (f.length = MIN_REMAINING_S + 50)]) {
      const f = film();
      spoil(f);
      await f.run(170);
      expect(f.probes).toEqual([]);
    }
  });

  it("une pause pendant la préparation, un saut, une ouverture impossible : rien n'est repris, ce qui était ouvert est rendu", async () => {
    for (const spoil of [(f: ReturnType<typeof film>) => (f.quiet = false), (f: ReturnType<typeof film>) => (f.shift = -600), (f: ReturnType<typeof film>) => (f.shift = 600), (f: ReturnType<typeof film>) => (f.ahead = 3)]) {
      const f = film();
      await f.run(72);
      expect(f.prepared).toHaveLength(1);
      spoil(f);
      await f.run(20);
      expect(f.returned).toEqual([]);
      expect(f.discarded).toBe(1);
    }
    const f = film();
    f.read = null;
    await f.run(100);
    expect(f.returned).toEqual([]);
    expect(f.discarded).toBe(1);
  });

  it("part une seconde avant si tout est lu, à la position visée si la moitié l'est, pas du tout en dessous", async () => {
    for (const [read, left] of [[1, 1], [0.6, 0], [0.3, null]] as const) {
      const f = film();
      f.read = read;
      let gone: number | null = null;
      f.host.returnTo = (at) => (gone = at - f.host.position());
      await f.run(95);
      expect(gone).toBe(left);
      expect(f.discarded).toBe(left === null ? 1 : 0);
      // Parti, plus rien ne coupe l'ouverture ; abandonné, ses requêtes s'arrêtent avec elle.
      expect(f.signal!.aborted).toBe(left === null);
    }
  });

  it("après une rechute l'attente double, dix minutes au plus ; un autre film repart d'une minute", async () => {
    const f = film();
    let wait = RETURN_WAIT_MS;
    for (let i = 0; i < 5; i += 1) {
      f.link.returned("film");
      await f.run(30);
      f.probes = [];
      f.link.left("film");
      const left = f.now;
      wait = Math.min(RETURN_WAIT_MAX_MS, wait * 2);
      await f.run(wait / 1000 + 1);
      expect(f.probes[0] - left).toBe(wait);
    }
    f.link.returned("film");
    f.probes = [];
    f.link.left("autre");
    const left = f.now;
    await f.run(61);
    expect(f.probes[0] - left).toBe(RETURN_WAIT_MS);
  });
});

describe("la sonde", () => {
  const body = (chunks: number, size: number) =>
    new ReadableStream({
      pull(c) {
        if (chunks-- > 0) c.enqueue(new Uint8Array(size));
        else c.close();
      },
    });
  afterEach(() => vi.unstubAllGlobals());
  const options = { headers: { Authorization: "x" }, from: 1000.7, sourceBps: SOURCE, signal: new AbortController().signal };

  it("demande une plage bornée, avec le jeton en en-tête", async () => {
    const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response(body(200, 100_000), { status: 206 }));
    vi.stubGlobal("fetch", fetched);
    expect(await probeLink("/x", options)).toBeGreaterThan(0);
    const headers = fetched.mock.calls[0][1].headers as Record<string, string>;
    const limit = Math.round(((SOURCE * 1.5) / 8) * 3);
    expect(headers).toEqual({ Authorization: "x", Range: `bytes=1000-${1000 + limit - 1}` });
  });
  it("un serveur qui ignore la plage, un refus, trop peu d'octets : rien de sûr", async () => {
    for (const response of [new Response(body(200, 100_000), { status: 200 }), new Response(null, { status: 403 }), new Response(body(2, 1000), { status: 206 })]) {
      vi.stubGlobal("fetch", async () => response);
      expect(await probeLink("/x", options)).toBeNull();
    }
  });
});

describe("une lecture tranquille", () => {
  beforeEach(() => vi.stubGlobal("document", { visibilityState: "visible", pictureInPictureElement: null }));
  afterEach(() => vi.unstubAllGlobals());
  const video = (more: object = {}) => ({ paused: false, seeking: false, ended: false, readyState: 4, ...more }) as unknown as HTMLVideoElement;

  it("oui en lecture dans la page, non en pause, en saut, en image dans l'image, en plein écran iOS ou en AirPlay", () => {
    expect(playsQuietly(video())).toBe(true);
    expect(playsQuietly(video({ webkitPresentationMode: "inline", webkitDisplayingFullscreen: false }))).toBe(true);
    for (const more of [{ paused: true }, { seeking: true }, { readyState: 2 }, { webkitDisplayingFullscreen: true }, { webkitPresentationMode: "picture-in-picture" }, { webkitCurrentPlaybackTargetIsWireless: true }]) {
      expect(playsQuietly(video(more))).toBe(false);
    }
    const element = video();
    vi.stubGlobal("document", { visibilityState: "visible", pictureInPictureElement: element });
    expect(playsQuietly(element)).toBe(false);
    vi.stubGlobal("document", { visibilityState: "hidden", pictureInPictureElement: null });
    expect(playsQuietly(video())).toBe(false);
  });
});
