// @vitest-environment jsdom
// La couche des relais, sur un moteur simulé : ce qu'elle demande, quand elle passe la main, et ce qu'elle arrête.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FluidHost } from "@lumen/index";
import type { RemuxPlayback, RemuxPlaybackOptions } from "@lumen/engine/remuxPlayback";

const engine = vi.hoisted(() => ({ probe: vi.fn(), pce: vi.fn(() => false), begin: vi.fn(), end: vi.fn(), start: vi.fn(), close: vi.fn(), hosts: [] as unknown[] }));
vi.mock("@lumen/engine/remuxPlayback", async (importOriginal) => ({ ...(await importOriginal<object>()), probePlaybackPath: engine.probe }));
vi.mock("@lumen/engine/copyRefusal", async (importOriginal) => ({ ...(await importOriginal<object>()), takeCopyRefusal: engine.pce }));
vi.mock("@lumen/engine/playbackDiagnosis", async (importOriginal) => ({ ...(await importOriginal<object>()), diagBegin: engine.begin, diagEnd: engine.end }));
vi.mock("@lumen/engine/fluidSwitch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  FluidSwitch: class {
    constructor(host: unknown) {
      engine.hosts.push(host);
    }
    start = engine.start;
    close = engine.close;
  },
}));
const { followLighter, LightUnfit, openWithRelay } = await import("@lumen/index");
const { withCode } = await import("@lumen/engine/errorCode");

const video = document.createElement("video");
const fallback = vi.fn();
const lighter = vi.fn();
const discard = vi.fn();
let asked: RemuxPlaybackOptions;
let played: ReturnType<typeof fake>;
const host = () => engine.hosts.at(-1) as FluidHost;
const never = new AbortController().signal;

const fake = (fluid = true) => ({
  position: 73,
  audioTracks: [{ number: 2 }, { number: 3 }],
  currentAudioTrack: 3,
  subtitleTracks: [{ number: 5 }, { number: 7 }],
  currentSubtitleTrack: 7,
  fluid: fluid ? {} : null,
  reserveContext: () => ({ source: { size: 1e9 } }),
  destroy: vi.fn(),
});
const open = (more: Partial<Parameters<typeof openWithRelay>[0]> = {}) => openWithRelay({ video, streamUrl: "/film", startSeconds: 40, relay: { fallback }, ...more });

beforeEach(() => {
  engine.hosts.length = 0;
  for (const mock of [engine.probe, engine.pce, engine.begin, engine.end, engine.start, engine.close, fallback, lighter, discard]) mock.mockReset();
  engine.pce.mockReturnValue(false);
  engine.probe.mockImplementation(async (options: RemuxPlaybackOptions) => {
    asked = options;
    return { discard, start: async () => (played = fake(options.fluid)) };
  });
});

describe("openWithRelay", () => {
  it("sans version allégée, ouvre le moteur d'avant : l'option n'est pas même nommée, et rien n'est mesuré", async () => {
    expect(await open().playback).toBe(played);
    expect(asked).not.toHaveProperty("fluid");
    expect(asked).not.toHaveProperty("relay");
    expect(engine.begin).not.toHaveBeenCalled();
  });

  it("un fichier refusé : fallback une fois, avec le code et la position demandée", async () => {
    engine.probe.mockRejectedValueOnce(withCode("video-unsupported", new Error("codec")));
    expect(await open({ audioTrackNumber: 3 }).playback).toBeNull();
    expect(fallback.mock.calls).toEqual([[{ code: "video-unsupported", message: "codec", atSeconds: 40, audio: { number: 3, index: null }, subtitle: null, canReopen: false }]]);
  });

  it("une panne en route : tout est libéré avant fallback, qui sait où reprendre et sur quelles pistes ; une seconde panne ne dit plus rien", async () => {
    const onError = vi.fn();
    await open({ onError, relay: { fallback, lighter } }).playback;
    fallback.mockImplementation(() => expect([played.destroy.mock.calls.length, engine.close.mock.calls.length]).toEqual([1, 1]));
    for (let i = 0; i < 2; i++) asked.onError("perdue", "playback", undefined, "source-lost");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(fallback.mock.calls).toEqual([[{ code: "source-lost", message: "perdue", atSeconds: 73, audio: { number: 3, index: 1 }, subtitle: { number: 7, index: 1 }, canReopen: true }]]);
  });

  it("recover rouvre à la place de fallback, et sait quand c'est inutile", async () => {
    const recover = vi.fn((failure: { canReopen: boolean }) => failure.canReopen);
    await open({ recover }).playback;
    asked.onError("perdue", "playback", undefined, "source-lost");
    expect(fallback).not.toHaveBeenCalled();
    await open({ recover }).playback;
    asked.onError("zone", "playback", { unreadableZone: true }, "unreadable-zone");
    expect(fallback).toHaveBeenCalledTimes(1);
    // Le son copié que le navigateur refuse : le même fichier, rouvert, le décode.
    engine.pce.mockReturnValueOnce(true);
    engine.probe.mockRejectedValueOnce(withCode("media-refused", new Error("tampon")));
    await open({ recover }).playback;
    expect(recover).toHaveBeenLastCalledWith(expect.objectContaining({ canReopen: true }));
    expect(fallback).toHaveBeenCalledTimes(1);
  });

  it("recover qui refuse, sans fallback : l'ouverture rejette au lieu de rendre null", async () => {
    const refusal = withCode("no-video", new Error("sans image"));
    engine.probe.mockRejectedValueOnce(refusal);
    await expect(open({ relay: {}, recover: () => false }).playback).rejects.toBe(refusal);
    // La même chose dite par `onError`, l'ouverture encore en cours.
    engine.probe.mockImplementationOnce(async (options: RemuxPlaybackOptions) => {
      options.onError("perdue", "playback", undefined, "source-lost");
      return { discard, start: vi.fn() };
    });
    await expect(open({ relay: {}, recover: () => false }).playback).rejects.toMatchObject({ code: "source-lost", message: "perdue" });
    expect(discard).toHaveBeenCalledTimes(1);
    // `stop` n'est pas un refus, et `recover` qui prend la suite non plus.
    engine.probe.mockRejectedValueOnce(refusal);
    expect(await open({ relay: {}, recover: () => true }).playback).toBeNull();
  });

  it("sans fallback ni recover, un refus rejette et une panne ne passe que par onError", async () => {
    const refusal = withCode("no-video", new Error("sans image"));
    engine.probe.mockRejectedValueOnce(refusal);
    await expect(open({ relay: {} }).playback).rejects.toBe(refusal);
    const onError = vi.fn();
    await open({ relay: {}, onError }).playback;
    asked.onError("perdue", "playback");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(played.destroy).not.toHaveBeenCalled();
  });

  it("arrêtée en route, ne laisse rien et ne passe pas la main", async () => {
    const film = open({ relay: { fallback, lighter } });
    film.stop();
    expect(await film.playback).toBeNull();
    expect(discard).toHaveBeenCalledTimes(1);
    film.giveUp("unknown");
    expect(fallback).not.toHaveBeenCalled();
    expect(engine.start).not.toHaveBeenCalled();
  });

  it("giveUp passe la main sans demander à recover", async () => {
    const film = open({ recover: () => true });
    await film.playback;
    film.giveUp("audio-unsupported", "piste", 2);
    expect(fallback).toHaveBeenCalledWith(expect.objectContaining({ code: "audio-unsupported", atSeconds: 73, audio: { number: 2, index: 0 } }));
  });
});

describe("followLighter", () => {
  const follow = (playback = fake(), more = {}) => followLighter(playback as unknown as RemuxPlayback, { video, lighter, ...more });
  const step = (targetBps: number) => ({ targetBps, tier: 1 });

  it("demande tout ce qu'il faut à un encodeur, le son en stéréo AAC sous 1,5 Mb/s", async () => {
    follow();
    lighter.mockResolvedValue({ playlistUrl: "/l.m3u8", stop: () => {} });
    await host().negotiate(step(4e6), 60, { codec: "eac3", copied: true }, never);
    await host().negotiate(step(6e5), 60, { codec: "aac", copied: false }, never);
    expect(lighter.mock.calls.map(([request]) => request)).toEqual([
      { startSeconds: 60, totalBps: 4e6, maxWidth: 1280, audio: { index: 1, codec: "eac3", copy: true, bps: null, channels: null } },
      { startSeconds: 60, totalBps: 6e5, maxWidth: 640, audio: { index: 1, codec: "aac", copy: false, bps: 96_000, channels: 2 } },
    ]);
  });

  it("null est définitif, une erreur ne l'est pas, et l'arrêt n'est dit qu'une fois au serveur", async () => {
    follow();
    lighter.mockResolvedValueOnce(null);
    await expect(host().negotiate(step(2e6), 0, null, never)).rejects.toBeInstanceOf(LightUnfit);
    lighter.mockRejectedValueOnce(new Error("503"));
    await expect(host().negotiate(step(2e6), 0, null, never)).rejects.not.toBeInstanceOf(LightUnfit);
    const stop = vi.fn();
    lighter.mockResolvedValueOnce({ playlistUrl: "/l.m3u8", stop });
    const stream = await host().negotiate(step(2e6), 0, null, never);
    stream.stop();
    stream.stop();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("calcule le débit du fichier quand l'application ne le dit pas", () => {
    follow();
    expect(host().needBps()).toBeNull();
    Object.defineProperty(video, "duration", { configurable: true, value: 1000 });
    expect(host().needBps()).toBe(8e6);
    follow(fake(), { fileBps: 5e6 });
    expect(host().needBps()).toBe(5e6);
  });

  it("ne suit rien quand le moteur a laissé l'option éteinte ; l'arrêt ferme la bascule et la mesure, une fois", () => {
    follow(fake(false))();
    expect(engine.begin).not.toHaveBeenCalled();
    const stop = follow();
    stop();
    stop();
    expect(engine.close).toHaveBeenCalledTimes(1);
    expect(engine.end.mock.calls).toEqual(engine.begin.mock.calls);
  });
});
