import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHUNK_SIZE, forgetHandover, readZones, type HttpByteSource } from "@lumen/engine/byteSource";
import type { MatroskaFile } from "@lumen/engine/matroska";

// Le début du film lu d'avance, pour une ouverture préparée seulement (28/12/2026). La vraie source et la vraie sonde ;
// l'en-tête et le choix du chemin sont simulés. Le film fait un morceau par seconde, une image clé toutes les dix.

const SIZE = 200 * CHUNK_SIZE;
const LAST = 199;
let asked: number[] = [];
let inFlight = 0;
let most = 0;
let aborted = 0;
let hang = false;

const FILE = {
  timestampScaleNs: 1_000_000, durationSeconds: 200,
  tracks: [
    { number: 1, type: "video", codecId: "V_MPEG4/ISO/AVC", isEnabled: true },
    { number: 2, type: "audio", codecId: "A_AC3", isEnabled: true, audio: { sampleRate: 48000, channels: 2 } },
  ],
  cues: Array.from({ length: 20 }, (_, i) => ({ timeUs: i * 10e6, track: 1, clusterOffset: i * 10 * CHUNK_SIZE })),
  segmentDataStart: 0, segmentEnd: SIZE, firstClusterOffset: 0,
} as unknown as MatroskaFile;

vi.mock("@lumen/engine/mediaFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lumen/engine/mediaFile")>()),
  openMediaFile: async () => FILE,
}));
vi.mock("@lumen/engine/pathSelector", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lumen/engine/pathSelector")>()),
  choosePlaybackPath: async () => ({ path: "remux", remuxer: { audioTracks: () => [], close: () => {} }, plan: {}, attempts: [] }),
}));

beforeEach(() => {
  asked = [];
  inFlight = most = aborted = 0;
  hang = false;
  forgetHandover();
  vi.stubGlobal("window", { ManagedMediaSource: { isTypeSupported: () => true } });
  vi.stubGlobal("fetch", async (_url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
    const [, from, to] = /bytes=(\d+)-(\d+)/.exec(init.headers.Range)!.map(Number);
    asked.push(from / CHUNK_SIZE);
    // Le premier et le dernier morceau partent à l'ouverture de toute source : hors du compte.
    const counted = from > 0 && from / CHUNK_SIZE < LAST;
    if (counted) most = Math.max(most, ++inFlight);
    await new Promise<void>((resolve, reject) => {
      if (!hang) setTimeout(resolve, 2);
      init.signal.addEventListener("abort", () => (aborted++, reject(new DOMException("coupé", "AbortError"))));
    });
    if (counted) inFlight -= 1;
    return new Response(new Uint8Array(to - from + 1), { status: 206, headers: { "Content-Range": `bytes ${from}-${to}/${SIZE}` } });
  });
});
afterEach(() => vi.unstubAllGlobals());

const zoneAsked = () => [...new Set(asked)].filter((i) => i > 0 && i < LAST).sort((a, b) => a - b);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
async function probe(startSeconds: number, prepare?: AbortSignal) {
  const { probePlaybackPath } = await import("@lumen/engine/remuxPlayback");
  return probePlaybackPath({ streamUrl: "/film", knownSize: SIZE, startSeconds, onError: vi.fn(), prepare });
}

describe("une ouverture préparée", () => {
  it("lit de l'image clé d'avant jusqu'à huit secondes plus loin, deux morceaux à la fois, et rien d'autre", async () => {
    const opened = await probe(105, new AbortController().signal);
    expect(opened.readShare()).toBeLessThan(1);
    await vi.waitFor(() => expect(opened.readShare()).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(zoneAsked()).toEqual(range(99, 120));
    expect(most).toBe(2);
    opened.discard();
  });

  it("lit ensuite le groupe d'avant quand le son est ré-encodé, avec ce qui reste sous le plafond", async () => {
    vi.stubGlobal("window", { ManagedMediaSource: { isTypeSupported: (type: string) => !type.includes("ac-3") } });
    const opened = await probe(105, new AbortController().signal);
    await vi.waitFor(() => expect(opened.readShare()).toBe(1));
    const order = asked.filter((i) => i > 0 && i < LAST);
    // Le groupe de départ d'abord : l'amorçage du son l'attend, et n'attend que huit secondes. Vingt-quatre morceaux en tout.
    expect(order).toEqual([...range(99, 120), 89, 90]);
    opened.discard();
  });

  it("le signal coupe les requêtes en cours", async () => {
    hang = true;
    const abort = new AbortController();
    const opened = await probe(105, abort.signal);
    await vi.waitFor(() => expect(zoneAsked()).toEqual([99, 100]));
    abort.abort();
    expect(aborted).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(zoneAsked()).toEqual([99, 100]);
    expect(opened.readShare()).toBe(0);
  });
});

describe("une ouverture ordinaire", () => {
  it("ne lit d'avance que ses premiers morceaux, comme avant", async () => {
    const opened = await probe(105);
    expect(opened.readShare()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(zoneAsked()).toEqual(range(100, 102));
    opened.discard();
  });
});

describe("readZones", () => {
  it("s'arrête au nombre de morceaux permis, et à la fin du fichier", async () => {
    const read: number[] = [];
    const source = { size: SIZE, read: async (offset: number) => (read.push(offset / CHUNK_SIZE), new Uint8Array(1)) } as unknown as HttpByteSource;
    await readZones(source, [{ from: 50 * CHUNK_SIZE, to: 150 * CHUNK_SIZE }], 24, 2);
    expect(read).toEqual(range(49, 72));
    read.length = 0;
    await readZones(source, [{ from: 198 * CHUNK_SIZE, to: 400 * CHUNK_SIZE }], 24, 2);
    expect(read).toEqual([197, 198, 199]);
  });
});
