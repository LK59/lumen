import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FluidSwitch, LightUnfit, type FluidHost } from "../src/engine/fluidSwitch";
import type { RemuxPlayback } from "../src/engine/remuxPlayback";

/** Les versions ouvertes, dans l'ordre : chacune dit si son segment finit par arriver. */
const opened: { url: string; abandoned: boolean }[] = [];
vi.mock("../src/engine/lightSession", () => ({
  LightSession: {
    open: async (url: string) => {
      const own = { url, abandoned: false };
      opened.push(own);
      let refuse: ((e: Error) => void) | null = null;
      return {
        segments: [{ at: 0, duration: 3 }],
        video: { mime: "video/mp4", codec: "avc1" },
        audio: null,
        mediaBps: null,
        bestBps: null,
        // Le lourd n'arrive jamais ; le léger, tout de suite.
        bytes: () => (url.includes("lourd") ? new Promise((_, reject) => (refuse = reject)) : Promise.resolve(new Uint8Array(1))),
        abandon: () => {
          own.abandoned = true;
          refuse?.(new Error("abandonné"));
        },
        close: () => {},
      };
    },
  },
}));

function bench(negotiate: FluidHost["negotiate"]) {
  let [mbps, lead] = [5, 14];
  let playing = "original";
  const fluid = {
    get leadS() {
      return lead;
    },
    joinTargetS: 0,
    sound: { mime: null, copied: false },
    joins: 0,
    lastJoin: null,
    gone: false,
    awaitedMs: 1,
    yieldLink: () => {},
    joinIndex: () => 0,
    warmReload: () => {},
    needsRebuild: () => false,
    cancelStage: () => {},
    toLight: async (session: unknown) => {
      playing = opened.at(-1)!.url;
      fluid.joins += 1;
      void session;
      return true;
    },
  };
  const video = { currentTime: 100, duration: 6000, paused: false, seeking: false };
  const host: FluidHost = {
    negotiate,
    playback: () => ({ fluid }) as unknown as RemuxPlayback,
    video: () => video as unknown as HTMLVideoElement,
    needBps: () => 20e6,
    measure: (ms) => ({ bytes: (mbps * 1e6 * ms) / 8000, receivingMs: ms }) as never,
    allowed: () => true,
    blocked: () => false,
    unstable: () => false,
    log: () => ({ note: () => {} }),
    trace: () => {},
    report: () => {},
    changed: () => {},
  };
  const fluidSwitch = new FluidSwitch(host);
  return {
    fluidSwitch,
    playing: () => playing,
    /** Une demi-seconde de film à la fois : l'avance baisse de moitié moins vite que le temps. */
    run: async (seconds: number, link: number) => {
      mbps = link;
      for (let t = 0; t < seconds; t += 0.5) {
        lead = Math.max(2, lead - 0.25);
        video.currentTime += 0.5;
        await vi.advanceTimersByTimeAsync(500);
      }
    },
  };
}

describe("la bascule fluide quand la version choisie ne va pas", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    opened.length = 0;
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("le lien tombe pendant que le segment du raccord se charge : une plus légère le remplace, sans l'attendre", async () => {
    const asked: number[] = [];
    const b = bench(async (step) => {
      asked.push(step.targetBps);
      return { manifestUrl: asked.length === 1 ? "lourd" : "leger", stop: () => {} };
    });
    b.fluidSwitch.start();
    await b.run(8, 9);
    expect(asked).toEqual([4_500_000]);
    await b.run(20, 0.6);
    expect(asked).toEqual([4_500_000, 1_500_000]);
    expect(opened[0].abandoned).toBe(true);
    expect(b.playing()).toBe("leger");
    expect(b.fluidSwitch.step?.targetBps).toBe(1_500_000);
    b.fluidSwitch.close();
  });

  it("un son que ce palier ne peut pas garder : demandé une fois, puis l'autre bascule a la main", async () => {
    const negotiate = vi.fn(async () => {
      throw new LightUnfit("son trop lourd");
    });
    const b = bench(negotiate);
    b.fluidSwitch.start();
    await b.run(120, 5);
    expect(negotiate).toHaveBeenCalledTimes(1);
    expect(b.fluidSwitch.usable).toBe(false);
    b.fluidSwitch.close();
  });
});
