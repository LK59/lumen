// @vitest-environment jsdom
//
// L'entrée `@lk59/lumen-core/ass` sans navigateur : chaque refus porte son code, aucun worker n'est lancé tant qu'une
// piste ASS n'est pas choisie, et le canevas tombe là où `object-fit` pose l'image. Le rendu lui-même, la
// synchronisation et le coût se mesurent dans de vrais navigateurs (benches/ass/).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createStyledSubtitles, pictureBox, styledErrorCode, styledSubtitles, StyledSubtitleError } from "@lumen/subtitles-ass/index";

const fakePlayback = (feed: unknown = null) => ({ styledSubtitles: vi.fn(async () => feed), presentationDelay: 0.2 });
const video = () => document.createElement("video");

/** Ce que l'entrée demande au navigateur, simulé : Worker, OffscreenCanvas qui cède ses images, `bitmaprenderer`. */
function browserLike() {
  const workers: unknown[] = [];
  vi.stubGlobal(
    "Worker",
    class {
      constructor(...args: unknown[]) {
        workers.push(args);
      }
      postMessage() {}
      terminate() {}
    }
  );
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      transferToImageBitmap() {}
    }
  );
  vi.stubGlobal("ImageBitmapRenderingContext", class {});
  return workers;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("les refus de l'entrée ASS", () => {
  it("un navigateur sans Worker ou sans OffscreenCanvas : styled-unsupported, avant tout téléchargement", async () => {
    await expect(createStyledSubtitles(fakePlayback(), video())).rejects.toMatchObject({ code: "styled-unsupported" });
    vi.stubGlobal("Worker", class {});
    await expect(createStyledSubtitles(fakePlayback(), video())).rejects.toMatchObject({ code: "styled-unsupported" });
  });

  it("une lecture qui ne vient pas du moteur : styled-destroyed", async () => {
    browserLike();
    const error = await createStyledSubtitles({}, video()).catch((e) => e);
    expect(error).toBeInstanceOf(StyledSubtitleError);
    expect(styledErrorCode(error)).toBe("styled-destroyed");
    expect(styledErrorCode(new Error("autre"))).toBeNull();
  });

  it("un appareil à moins de 1 Go : styled-out-of-memory", async () => {
    browserLike();
    vi.stubGlobal("navigator", { ...navigator, deviceMemory: 0.5, userAgent: navigator.userAgent });
    await expect(createStyledSubtitles(fakePlayback(), video())).rejects.toMatchObject({ code: "styled-out-of-memory" });
  });

  it("une piste qui n'est pas en ASS : styled-not-ass, sans lancer de worker", async () => {
    const workers = browserLike();
    const playback = fakePlayback(null);
    const renderer = await createStyledSubtitles(playback, video());
    await expect(renderer.select(4)).rejects.toMatchObject({ code: "styled-not-ass" });
    expect(playback.styledSubtitles).toHaveBeenCalledWith(4);
    // Un fichier à part inconnu de même.
    await expect(renderer.select(-3)).rejects.toMatchObject({ code: "styled-not-ass" });
    await renderer.select(null);
    expect(workers).toEqual([]);
    expect(renderer.element.isConnected).toBe(false);
    renderer.destroy();
    await expect(renderer.select(2)).rejects.toMatchObject({ code: "styled-destroyed" });
  });

  it("un fichier à part trop gros ou sans adresse : styled-external-failed", async () => {
    const workers = browserLike();
    const renderer = await styledSubtitles({ external: [{ id: -1 }, { id: -2, text: "x".repeat((32 << 20) + 1) }] })(fakePlayback(), video());
    // Refusé avant le démarrage du worker (le simulé ne répondrait jamais) : rien de libass n'est téléchargé pour rien.
    await expect(renderer.select(-1)).rejects.toMatchObject({ code: "styled-external-failed" });
    await expect(renderer.select(-2)).rejects.toMatchObject({ code: "styled-external-failed" });
    expect(workers).toEqual([]);
    renderer.destroy();
  });
});

describe("la place du canevas", () => {
  it("contain : bandes noires de part et d'autre, l'image entière", () => {
    expect(pictureBox("contain", 1000, 1000, 1280, 720)).toEqual({ x: 0, y: 218.75, width: 1000, height: 562.5 });
    expect(pictureBox("contain", 1280, 400, 1280, 720)).toMatchObject({ y: 0, height: 400, width: 400 * (1280 / 720) });
  });

  it("cover : l'image déborde la boîte, centrée", () => {
    expect(pictureBox("cover", 1280, 400, 1280, 720)).toEqual({ x: 0, y: -160, width: 1280, height: 720 });
  });

  it("fill, none, scale-down, et une vidéo sans taille encore", () => {
    expect(pictureBox("fill", 800, 600, 1280, 720)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
    expect(pictureBox("none", 640, 360, 1280, 720)).toEqual({ x: -320, y: -180, width: 1280, height: 720 });
    expect(pictureBox("scale-down", 1920, 1080, 1280, 720)).toEqual({ x: 320, y: 180, width: 1280, height: 720 });
    expect(pictureBox("contain", 800, 600, 0, 0)).toEqual({ x: 0, y: 0, width: 800, height: 600 });
  });
});
