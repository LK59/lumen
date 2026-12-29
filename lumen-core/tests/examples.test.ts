// @vitest-environment jsdom
// Les exemples d'intégration sont faits pour être copiés : ils sont compilés avec le reste (`tsconfig.json`), et joués ici sur
// un moteur simulé. Sans cela ils vieilliraient en silence, et c'est chez les autres que cela se verrait.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RemuxPlaybackOptions } from "@lumen/index";

const engine = vi.hoisted(() => ({ probe: vi.fn(), pce: vi.fn(() => false), begin: vi.fn(), end: vi.fn(), start: vi.fn(), close: vi.fn() }));
vi.mock("@lumen/index", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@lumen/index")>()),
  probePlaybackPath: engine.probe,
  takePceCopyRefusal: engine.pce,
  diagBegin: engine.begin,
  diagEnd: engine.end,
  FluidSwitch: class {
    start = engine.start;
    close = engine.close;
  },
}));
const { NetworkUnavailable, SessionEnded } = await import("@lumen/index");
const { FilmPlayer } = await import("../examples/player");
const { slowConnectionPlayer } = await import("../examples/slow-connection");

const DIR = path.resolve(__dirname, "../examples");
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function fakePlayback(options: RemuxPlaybackOptions) {
  return {
    options,
    position: options.startSeconds,
    audioTracks: [{ number: 2 }, { number: 3 }, { number: 9 }],
    currentAudioTrack: options.audioTrackNumber ?? 2,
    canCarryAudio: (n: number) => n !== 9,
    requestAudioTrack: (n: number) => (n === 2 ? null : "rebuild"),
    lost: false,
    openingHold: () => null,
    seek: vi.fn(async () => {}),
    destroy: vi.fn(),
    fluid: options.fluid ? {} : null,
  };
}
let opened: ReturnType<typeof fakePlayback>[] = [];
const discard = vi.fn();
let video: HTMLVideoElement;
let play: ReturnType<typeof vi.fn>;
const handOver = vi.fn();
const last = () => opened.at(-1)!;
const player = () => new FilmPlayer({ video, streamUrl: "/film", handOver });

beforeEach(() => {
  opened = [];
  for (const mock of [...Object.values(engine), discard, handOver]) mock.mockReset();
  engine.pce.mockReturnValue(false);
  engine.probe.mockImplementation(async (options: RemuxPlaybackOptions) => ({
    discard,
    start: async () => {
      opened.push(fakePlayback(options));
      return last();
    },
  }));
  play = vi.fn(async () => {});
  video = Object.defineProperties(document.createElement("video"), { play: { value: play } }) as HTMLVideoElement;
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

describe("les exemples", () => {
  it("n'importent que l'API publique, et seul celui du lien faible connaît la version allégée", () => {
    const files = readdirSync(DIR);
    expect(files.sort()).toEqual(["player.ts", "slow-connection.ts"]);
    for (const file of files) {
      const from = [...readFileSync(path.join(DIR, file), "utf8").matchAll(/\bfrom "([^"]+)"/g)].map((m) => m[1]);
      expect(from.filter((name) => name !== "../src/index" && name !== "./player")).toEqual([]);
    }
    expect(readFileSync(path.join(DIR, "player.ts"), "utf8")).not.toMatch(/fluid|lighter/i);
  });
});

describe("player.ts", () => {
  it("ouvre, lit, change de piste à la même place, et libère", async () => {
    const film = player();
    await film.open(100);
    expect(play).toHaveBeenCalledTimes(1);
    expect(last().options.fluid).toBeUndefined();
    last().position = 250;
    film.changeAudio(2);
    await settle();
    expect(opened).toHaveLength(1);
    film.changeAudio(3);
    await settle();
    expect(opened[0].destroy).toHaveBeenCalledTimes(1);
    expect(last().options).toMatchObject({ startSeconds: 250, audioTrackNumber: 3, startPaused: false });
    film.destroy();
    expect(last().destroy).toHaveBeenCalledTimes(1);
    expect(handOver).not.toHaveBeenCalled();
  });

  it("un film en pause change de piste sans repartir", async () => {
    const film = player();
    await film.open();
    video.dispatchEvent(new Event("pause"));
    film.changeAudio(3);
    await settle();
    expect(last().options.startPaused).toBe(true);
    expect(play).toHaveBeenCalledTimes(1);
  });

  it("passe la main une fois, en distinguant le fichier, le réseau et la session", async () => {
    for (const [error, why, code] of [[new Error("codec"), "file", "unknown"], [new NetworkUnavailable("coupé"), "network", "network"], [new SessionEnded(), "session", "session-ended"]] as const) {
      engine.probe.mockRejectedValueOnce(error);
      await player().open(40);
      expect(handOver.mock.calls).toEqual([[why, error.message, 40, code]]);
      handOver.mockReset();
    }
    const film = player();
    await film.open(40);
    film.changeAudio(9);
    expect(handOver.mock.calls.map(([why]) => why)).toEqual(["file"]);
    expect(last().destroy).toHaveBeenCalled();
  });

  it("une lecture automatique bloquée n'est pas un refus du fichier", async () => {
    play.mockRejectedValueOnce(new DOMException("bloquée", "NotAllowedError"));
    await player().open();
    expect(handOver).not.toHaveBeenCalled();
    expect(last().destroy).not.toHaveBeenCalled();
  });

  it("une ouverture dépassée par la suivante, ou par la fermeture, ne laisse rien", async () => {
    const film = player();
    await Promise.all([film.open(1), film.open(2)]);
    expect(opened.map((p) => p.options.startSeconds)).toEqual([2]);
    expect(discard).toHaveBeenCalledTimes(1);
    const closed = film.open(3);
    film.destroy();
    await closed;
    expect(discard).toHaveBeenCalledTimes(2);
  });

  it("ne démarre pas une seconde lecture sur l'élément avant que la première, dépassée, soit détruite", async () => {
    const order: string[] = [];
    let release = () => {};
    engine.probe.mockImplementation(async (options: RemuxPlaybackOptions) => ({
      discard,
      start: async () => {
        order.push(`start ${options.startSeconds}`);
        if (options.startSeconds === 1) await new Promise<void>((resolve) => (release = resolve));
        const playback = fakePlayback(options);
        playback.destroy.mockImplementation(() => void order.push(`destroy ${options.startSeconds}`));
        return playback;
      },
    }));
    const film = player();
    const first = film.open(1);
    await settle();
    const second = film.open(2);
    await settle();
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["start 1", "destroy 1", "start 2"]);
  });

  it("rouvre à la même place après une perte, trois fois au plus", async () => {
    const film = player();
    await film.open(100);
    for (let i = 1; i <= 3; i++) {
      last().position = 100 + i;
      last().options.onError("source perdue", "playback", undefined, "source-lost");
      await settle();
      expect(last().options.startSeconds).toBe(100 + i);
    }
    last().options.onError("source perdue", "playback", undefined, "source-lost");
    await settle();
    expect(opened).toHaveLength(4);
    expect(handOver.mock.calls).toEqual([["file", "source perdue", 103, "source-lost"]]);
  });

  it("repart en lecture quand c'est le navigateur qui a mis en pause, en perdant la source ; un film en pause le reste", async () => {
    // Chromium et WebKit, sur une panne du décodeur : `error`, puis `pause`, puis `onError` (vu dans les deux le 28/12/2026).
    const film = player();
    await film.open(100);
    let error: object | null = {};
    Object.defineProperty(video, "error", { configurable: true, get: () => error });
    video.dispatchEvent(new Event("pause"));
    last().options.onError("tampon refusé", "playback");
    await settle();
    expect(last().options.startPaused).toBe(false);
    expect(play).toHaveBeenCalledTimes(2);

    error = null;
    video.dispatchEvent(new Event("pause"));
    last().options.onError("source perdue", "playback", undefined, "source-lost");
    await settle();
    expect(last().options.startPaused).toBe(true);
    expect(play).toHaveBeenCalledTimes(2);
  });

  it("ne rouvre pas quand le moteur dit que c'est inutile, et attend une page cachée", async () => {
    await player().open(100);
    last().options.onError("fini", "playback", { rebuildUseless: true });
    expect(handOver).toHaveBeenCalledTimes(1);
    expect(opened).toHaveLength(1);

    await player().open(100);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    last().options.onError("source perdue", "playback", undefined, "source-lost");
    await settle();
    expect(opened).toHaveLength(2);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(opened).toHaveLength(3);
  });

  it("rouvre une piste AAC que le navigateur refuse avant la première image, sans entamer le budget", async () => {
    await player().open(100);
    engine.pce.mockReturnValueOnce(true);
    last().options.onError("élément code 4", "playback");
    await settle();
    expect(opened).toHaveLength(2);
    video.dispatchEvent(new Event("playing"));
    engine.pce.mockClear();
    last().options.onError("élément code 4", "playback");
    expect(engine.pce).not.toHaveBeenCalled();
  });
});

describe("slow-connection.ts", () => {
  // Un hôte qui testerait `SourceBuffer` lui-même se tromperait sur iPhone, où seul `ManagedSourceBuffer` sait changer de codec.
  it("demande toujours l'option, et ne suit pas le lien quand le moteur l'a laissée éteinte", async () => {
    engine.probe.mockImplementationOnce(async (options: RemuxPlaybackOptions) => ({
      discard,
      start: async () => {
        opened.push({ ...fakePlayback(options), fluid: null });
        return last();
      },
    }));
    await slowConnectionPlayer({ video, streamUrl: "/film", handOver }, 8e6).open(100);
    expect(last().options.fluid).toBe(true);
    expect(engine.start).not.toHaveBeenCalled();
  });

  it("suit chaque lecture, et s'arrête avec elle", async () => {
    const film = slowConnectionPlayer({ video, streamUrl: "/film", handOver }, 8e6);
    await film.open(100);
    expect(last().options.fluid).toBe(true);
    expect([engine.start, engine.begin, engine.close].map((f) => f.mock.calls.length)).toEqual([1, 1, 0]);
    film.changeAudio(3);
    await settle();
    expect([engine.start, engine.begin, engine.close].map((f) => f.mock.calls.length)).toEqual([2, 2, 1]);
    expect(engine.end.mock.calls[0]).toEqual(engine.begin.mock.calls[0]);
    film.destroy();
    expect(engine.close).toHaveBeenCalledTimes(2);
  });
});
