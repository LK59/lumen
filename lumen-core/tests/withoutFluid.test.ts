// @vitest-environment jsdom
// Sans `fluid`, la version allégée n'existe pas : un hôte qui n'en veut pas reçoit le moteur qu'il avait. Chaque constat est
// refait avec l'option, pour que ce test voie bien ce dont il affirme l'absence. L'autre option (`prepare`) a le sien dans
// `preparedOpening.test.ts` (« une ouverture ordinaire »).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HttpByteSource } from "@lumen/engine/byteSource";
import type { MatroskaFile, MatroskaTrack } from "@lumen/engine/matroska";
import type { MseSource } from "@lumen/engine/mseSource";
import type { ChosenPath } from "@lumen/engine/pathSelector";
import type { Remuxer, RemuxPlan } from "@lumen/engine/remuxer";

const seen = vi.hoisted(() => ({ dual: vi.fn(), light: vi.fn(), attach: vi.fn() }));
vi.mock("@lumen/engine/dualReader", () => ({
  DualReader: class {
    constructor() {
      seen.dual();
    }
    close() {}
  },
}));
vi.mock("@lumen/engine/lightSession", () => ({ LightSession: { open: seen.light } }));
vi.mock("@lumen/engine/mseSource", async (importOriginal) => {
  const original = await importOriginal<{ MseSource: typeof MseSource }>();
  original.MseSource.attach = seen.attach as unknown as typeof MseSource.attach;
  return original;
});

const VIDEO = { number: 1, type: "video", codecId: "V_MPEG4/ISO/AVC", isEnabled: true } as MatroskaTrack;
const SOUND = { number: 2, type: "audio", codecId: "A_EAC3", isEnabled: true, audio: { channels: 6, sampleRate: 48000 } } as MatroskaTrack;
const PLAN = { videoMimeType: 'video/mp4; codecs="avc1.640028"', audioMimeType: 'audio/mp4; codecs="ec-3"', durationSeconds: 600 } as RemuxPlan;

let timers: ReturnType<typeof vi.spyOn>[] = [];
const fetched = vi.fn();
beforeEach(() => {
  for (const mock of [...Object.values(seen), fetched]) mock.mockReset();
  seen.attach.mockResolvedValue({ destroy: () => {}, position: 100, presentationDelay: 0 });
  vi.stubGlobal("fetch", fetched);
  timers = [vi.spyOn(globalThis, "setInterval"), vi.spyOn(globalThis, "setTimeout")];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function start(fluid?: boolean) {
  const { RemuxPlayback } = await import("@lumen/index");
  const network = { holdReadahead: vi.fn(), dropReadahead: vi.fn() };
  const source = Object.assign(Object.create(HttpByteSource.prototype) as HttpByteSource, { close: vi.fn(), keep: undefined, ...network });
  const remuxer = { close: vi.fn() } as unknown as Remuxer;
  const file = { durationSeconds: 600, tracks: [VIDEO, SOUND], cues: [{ timeUs: 0, track: 1, clusterOffset: 0 }] } as unknown as MatroskaFile;
  for (const timer of timers) timer.mockClear();
  const playback = await RemuxPlayback.start(document.createElement("video"), source, file, VIDEO, SOUND, { path: "remux", remuxer, plan: PLAN, attempts: [] } as unknown as ChosenPath, {
    streamUrl: "http://x/f.mkv",
    startSeconds: 100,
    onError: vi.fn(),
    ...(fluid === undefined ? {} : { fluid }),
  });
  return { playback, counting: () => (source as HttpByteSource).countArrivals, remuxer, network, reader: seen.attach.mock.calls[0][1] as unknown, plan: seen.attach.mock.calls[0][2] as unknown };
}

it.each([undefined, false])("sans l'option (%s), le remultiplexeur est lu directement : ni port, ni lecteur double, ni requête, ni minuterie", async (fluid) => {
  const { playback, counting, remuxer, network, reader, plan } = await start(fluid);
  expect(playback.fluid).toBeNull();
  expect(reader).toBe(remuxer);
  // Les morceaux se reçoivent d'un bloc, comme avant.
  expect(counting()).toBeFalsy();
  // Le son annoncé au navigateur est celui du fichier.
  expect(plan).toBe(PLAN);
  expect(seen.dual).not.toHaveBeenCalled();
  expect(seen.light).not.toHaveBeenCalled();
  expect(fetched).not.toHaveBeenCalled();
  expect(timers.map((timer) => timer.mock.calls.length)).toEqual([0, 0]);
  playback.destroy();
  for (const call of Object.values(network)) expect(call).not.toHaveBeenCalled();
});

it("avec elle, le port et le lecteur double sont là", async () => {
  const { playback, counting, remuxer, reader } = await start(true);
  expect(playback.fluid).not.toBeNull();
  expect(counting()).toBe(true);
  expect(reader).not.toBe(remuxer);
  expect(seen.dual).toHaveBeenCalledTimes(1);
  playback.destroy();
});

it.each([
  [undefined, 0],
  [false, 0],
  [true, 1],
])("option à %s : une ouverture demande la lecture prudente %i fois", async (fluid, times) => {
  const { probePlaybackPath } = await import("@lumen/index");
  const openWarily = vi.fn();
  // Le fichier est illisible : seul compte ce qui est demandé à la source avant sa première lecture.
  const read = vi.fn(async () => {
    expect(openWarily).toHaveBeenCalledTimes(times);
    throw new Error("illisible");
  });
  vi.spyOn(HttpByteSource, "open").mockResolvedValue({ size: 1000, openWarily, read, close: () => {} } as unknown as HttpByteSource);
  await expect(probePlaybackPath({ streamUrl: "/film", startSeconds: 0, onError: vi.fn(), ...(fluid === undefined ? {} : { fluid }) })).rejects.toThrow("illisible");
  expect(read).toHaveBeenCalled();
  expect(openWarily).toHaveBeenCalledTimes(times);
});

it("importer le moteur ne lance rien", async () => {
  vi.resetModules();
  for (const timer of timers) timer.mockClear();
  const listen = [vi.spyOn(window, "addEventListener"), vi.spyOn(document, "addEventListener")];
  // Les minuteries de Vitest pendant l'import ne sont pas les nôtres : seules comptent celles posées par le moteur.
  const ours = () => timers.flatMap((timer) => timer.mock.calls).length;
  await import("@lumen/engine/fluidSwitch");
  await import("@lumen/engine/fluidPolicy");
  await import("@lumen/engine/lighter");
  await import("@lumen/engine/lightSegments");
  await import("@lumen/engine/mseJoin");
  expect(ours()).toBe(0);
  expect(fetched).not.toHaveBeenCalled();
  for (const spy of listen) expect(spy).not.toHaveBeenCalled();
});
