// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import type { MatroskaFile, MediaSample } from "@lumen/engine/matroska";
import { ImageSubtitles } from "@lumen/index";
import { line } from "./fixtures/pgsSynthetic";

const S = 1_000_000;
const file = { timestampScaleNs: S, durationSeconds: 100, tracks: [], cues: [], segmentDataStart: 0, segmentEnd: 1, firstClusterOffset: 0 } as unknown as MatroskaFile;
const block = (at: number, lasts: number, data = line(700, 900, 500, 40), trackNumber = 5): MediaSample => ({ trackNumber, timestampUs: at * S, durationUs: lasts * S, isKey: true, data });

let video: HTMLVideoElement;
let images: ImageSubtitles;
let at = 0;
const film = (owner: object = {}) => ({ owner, file, source: new MemoryByteSource(new Uint8Array(0)), fileSeconds: () => at });
const canvases = () => [...document.querySelectorAll("canvas")];
/** Un battement de l'horloge du lecteur à cet instant du film. */
async function seek(seconds: number) {
  at = seconds;
  video.dispatchEvent(new Event("timeupdate"));
  await vi.advanceTimersByTimeAsync(5);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  document.body.innerHTML = "<div><video></video><button></button></div>";
  video = document.querySelector("video")!;
  Object.defineProperties(video, { clientWidth: { value: 960, configurable: true }, clientHeight: { value: 540 }, videoWidth: { value: 1920 }, videoHeight: { value: 800 }, paused: { value: false } });
  images = new ImageSubtitles(video);
  at = 0;
});
afterEach(() => {
  images.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("le calque des sous-titres en images", () => {
  it("dessine la piste choisie à son heure, juste après la vidéo, et rien d'autre", async () => {
    images.push(block(10, 3));
    images.push(block(10, 3, line(100, 900, 50, 40), 6));
    images.attach(film());
    await seek(11);
    expect(canvases()).toHaveLength(0);
    images.select(5);
    await vi.advanceTimersByTimeAsync(5);
    expect(canvases()).toHaveLength(1);
    expect(canvases()[0]).toMatchObject({ width: 500, height: 40 });
    expect(video.nextElementSibling).toBe(canvases()[0].parentElement);
    await seek(14);
    expect(video.nextElementSibling?.tagName).toBe("BUTTON");
    await seek(12);
    expect(canvases()).toHaveLength(1);
    images.select(null);
    expect(canvases()).toHaveLength(0);
  });

  it("tombe juste entre deux battements de l'horloge, et suit le décalage du spectateur", async () => {
    images.push(block(10, 3));
    images.attach(film());
    images.select(5);
    await seek(9.8);
    expect(canvases()).toHaveLength(0);
    at = 10.01;
    await vi.advanceTimersByTimeAsync(210);
    expect(canvases()).toHaveLength(1);
    images.delay = 1;
    await vi.advanceTimersByTimeAsync(5);
    expect(canvases()).toHaveLength(0);
  });

  it("garde le choix et les images d'une ouverture à l'autre ; l'ancienne lecture ne ferme pas la nouvelle", async () => {
    const [first, second] = [{}, {}];
    images.push(block(10, 3));
    images.attach(film(first));
    images.select(5);
    await seek(11);
    images.attach(film(second));
    images.detach(first);
    await vi.advanceTimersByTimeAsync(5);
    expect(images.selected).toBe(5);
    expect(canvases()).toHaveLength(1);
    images.detach(second);
    expect(canvases()).toHaveLength(0);
  });

  it("un bloc illisible ne montre rien et ne lève rien ; détruit, plus rien n'écoute", async () => {
    images.push(block(10, 3, Uint8Array.of(1, 2, 3)));
    images.push(block(20, 3));
    images.attach(film());
    images.select(5);
    await seek(11);
    expect(canvases()).toHaveLength(0);
    await seek(21);
    expect(canvases()).toHaveLength(1);
    images.destroy();
    await seek(22);
    expect(canvases()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
