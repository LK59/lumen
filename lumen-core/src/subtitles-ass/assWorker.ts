// Le worker de rendu ASS : libass (le module WebAssembly de JASSUB, servi tel quel) et le dessin de ses images sur un
// OffscreenCanvas, hors du fil principal.
//
// Ni la classe principale de JASSUB ni son worker ne sont repris (voir CHOIX dans docs/STYLED-SUBTITLES.md) : la
// première importe un polyfill sous GPL-3.0, le second va chercher les polices manquantes chez Google Fonts. Ce worker
// pilote directement la classe compilée — `processChunk` pour les blocs Matroska, l'appel même de ffmpeg — et emprunte
// seulement à JASSUB (MIT) ses trois façons de dessiner une image de libass : WebGL2, WebGL1, canevas 2D.

import { COLOR_CONVERSIONS, IDENTITY_MATRIX, LIBASS_YCBCR_MATRIX, WEB_MATRIX_COEFFICIENTS, type ColorSpace } from "jassub/dist/worker/color-conversions.js";
import { Canvas2DRenderer } from "jassub/dist/worker/renderers/2d-renderer.js";
import { WebGL1Renderer } from "jassub/dist/worker/renderers/webgl1-renderer.js";
import { WebGL2Renderer } from "jassub/dist/worker/renderers/webgl2-renderer.js";
import type { FromWorker, ToWorker } from "./protocol";

/** La classe compilée (src/JASSUB.cpp de JASSUB 2.5.41), réduite à ce qui sert ici. */
interface Libass {
  trackColorSpace: number;
  createTrackMem(content: string): boolean;
  removeTrack(): void;
  processChunk(data: string, timecode: number, duration: number): boolean;
  addFont(name: string, pointer: number, size: number): void;
  reloadFonts(): void;
  resizeCanvas(width: number, height: number, videoWidth: number, videoHeight: number): void;
  setMemoryLimits(glyphs: number, bitmapMiB: number): void;
  setThreads(count: number): number;
  getEvents(): unknown[];
  rawRender(seconds: number, force: number): Int32Array | null;
  quitLibrary(): void;
}
interface GlueModule {
  _malloc(size: number): number;
  JASSUB: new (width: number, height: number, defaultFont: string) => Libass;
}
type Painter = { render(images: unknown[], heap: Uint8Array): void; resizeCanvas(width: number, height: number): void; setColorConversion(matrix: Float32Array): void; destroy(): void };

declare const self: Worker & { HEAPU8RAW: Uint8Array; postMessage(message: FromWorker, transfer?: Transferable[]): void };

let libass: Libass | null = null;
let malloc: ((size: number) => number) | null = null;
let painter: Painter | null = null;
/** Les événements tenus par libass, comptés ici : `getEvents` recopierait toute la piste à chaque image. */
let events = 0;
let videoColorSpace: ColorSpace | undefined;

const post = (message: FromWorker, transfer: Transferable[] = []) => self.postMessage(message, transfer);

/**
 * Le canevas où les peintres dessinent : celui de la page, transféré, ou un canevas du worker dont chaque image part vers la
 * page (WebKit, voir `frame` dans protocol.ts).
 */
let canvas: OffscreenCanvas;
let presents = false;

function present(): void {
  if (!presents) return;
  const bitmap = canvas.transferToImageBitmap();
  post({ type: "frame", bitmap }, [bitmap]);
}

/** Les images d'un rendu, telles que `rawRender` les range : huit entiers par image (voir `readImages` de JASSUB). */
function readImages(view: Int32Array) {
  const images = [];
  for (let i = 0; i < view.length; i += 8) {
    images.push({ w: view[i], h: view[i + 1], dst_x: view[i + 2], dst_y: view[i + 3], bitmap: view[i + 4] >>> 0, color: view[i + 5] >>> 0, stride: view[i + 6], cache_id: view[i + 7] >>> 0 });
  }
  return images;
}

/**
 * Une piste dont l'en-tête dit `YCbCr Matrix: TV.601` sur une vidéo BT.709 : ses couleurs ont été choisies sur une image
 * convertie autrement, et sans correction un aplat d'une couleur donnée tranche sur l'image qu'il devait épouser. Même
 * correction que JASSUB et mpv ; ffmpeg ne la fait pas — une piste sans `YCbCr Matrix` ou à `None` n'est pas touchée.
 */
function applyColorConversion(): void {
  if (!libass || !painter) return;
  const subtitle = LIBASS_YCBCR_MATRIX[libass.trackColorSpace];
  const matrix = (subtitle && videoColorSpace && COLOR_CONVERSIONS[subtitle][videoColorSpace]) ?? null;
  painter.setColorConversion(matrix ? new Float32Array(matrix) : IDENTITY_MATRIX);
}

/** Un `abort` d'emscripten lève une chaîne vide ou `unwind` : le tas n'a pas pu grandir. */
const failureOf = (error: unknown): { code: "memory" | "render"; message: string } =>
  error instanceof RangeError || !error || error === "unwind" || /memory|grow|alloc/i.test(String(error))
    ? { code: "memory", message: String(error || "le tas WebAssembly n'a pas pu grandir") }
    : { code: "render", message: error instanceof Error ? error.message : String(error) };

async function init(message: Extract<ToWorker, { type: "init" }>): Promise<void> {
  // La glue va chercher `jassub-worker.wasm` à côté d'elle par `fetch` et `instantiateStreaming`. Un module déjà compilé
  // remplace les deux : une reconstruction du lecteur (changement de piste son) ne retélécharge ni ne recompile rien.
  const { module } = message;
  // `fetch` lié : appelé détaché de son objet, il lève « Illegal invocation ».
  const restore = { fetch: globalThis.fetch.bind(globalThis), instantiate: WebAssembly.instantiateStreaming };
  let compiled: WebAssembly.Module | null = module;
  if (module) {
    globalThis.fetch = () => Promise.resolve(new Response(null));
    WebAssembly.instantiateStreaming = async (_response, imports) => ({ module, instance: await WebAssembly.instantiate(module, imports) });
  } else {
    globalThis.fetch = () => restore.fetch(message.wasmUrl);
    WebAssembly.instantiateStreaming = async (pending, imports) => {
      const response = await pending;
      if (!response.ok) throw new Error(`${message.wasmUrl} : HTTP ${response.status}`);
      // Un serveur qui ne sert pas `.wasm` en `application/wasm` fait refuser la compilation en flux : le module se lit
      // alors entier. Le serveur d'une application n'a pas toujours ce type (Jellyfin le sert, d'autres non).
      const result = /application\/wasm/.test(response.headers.get("content-type") ?? "")
        ? await restore.instantiate.call(WebAssembly, response, imports)
        : await WebAssembly.instantiate(await response.arrayBuffer(), imports);
      compiled = result.module;
      return result;
    };
  }
  let glue: { default: (options: object) => Promise<GlueModule> };
  let created: GlueModule;
  try {
    glue = await import(/* @vite-ignore */ message.glueUrl);
    // Un seul fil : sans COOP/COEP la page n'a pas de SharedArrayBuffer à prêter à des fils, et libass dessine très bien seul.
    created = await glue.default({ __url: message.wasmUrl, __workerUrl: message.glueUrl, __poolSize: 0, __out: () => {} });
  } finally {
    globalThis.fetch = restore.fetch;
    WebAssembly.instantiateStreaming = restore.instantiate;
  }
  malloc = created._malloc;
  canvas = message.canvas ?? new OffscreenCanvas(1, 1);
  presents = !message.canvas;
  libass = new created.JASSUB(1, 1, message.fallbackFont.family);
  libass.setThreads(1);
  libass.setMemoryLimits(message.glyphLimit, message.bitmapLimitMiB);
  addFonts([{ name: message.fallbackFont.family, data: message.fallbackFont.data }]);
  // WebKit : un canevas accéléré posé sur une vidéo faisait lâcher son décodeur sur une machine chargée (29/12/2026,
  // imageSubtitles.ts) ; l'hôte peut donc demander le 2D. Un WebGL logiciel aussi : voir `softwareWebGL`.
  const gl = message.canvas2d || softwareWebGL() ? null : (WebGL2Renderer.isSupported(canvas) ?? WebGL1Renderer.isSupported(canvas));
  painter = gl ?? new Canvas2DRenderer(canvas);
  post({ type: "ready", renderer: painter.constructor.name, module: module ? null : compiled });
}

/**
 * Un WebGL sans carte graphique (SwiftShader, llvmpipe) : le karaoké chargé du banc (trente lignes, trois couches) y faisait
 * jouer le film aux trois quarts de sa vitesse dans Chromium, quand le canevas 2D le tenait sans perdre une image
 * (Playwright sans carte graphique, 30/12/2026). Le nom du moteur de rendu se demande sur un canevas jetable.
 */
function softwareWebGL(): boolean {
  try {
    const probe = new OffscreenCanvas(1, 1);
    const gl = (probe.getContext("webgl2") ?? probe.getContext("webgl")) as WebGLRenderingContext | null;
    if (!gl) return false;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(name);
  } catch {
    return false;
  }
}

/** Recopiées dans le tas, données à libass, qui les garde (et libère la copie) ; une police illisible n'y est simplement pas trouvée. */
function addFonts(fonts: { name: string; data: Uint8Array }[]): number {
  if (!libass || !malloc) return 0;
  let added = 0;
  for (const font of fonts) {
    const pointer = malloc(font.data.byteLength) >>> 0;
    if (!pointer) break;
    self.HEAPU8RAW.set(font.data, pointer);
    libass.addFont(font.name, pointer, font.data.byteLength);
    added++;
  }
  libass.reloadFonts();
  return added;
}

self.onmessage = async (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  try {
    if (message.type === "init") return await init(message);
    if (!libass || !painter) return;
    switch (message.type) {
      case "fonts":
        post({ type: "fonts", added: addFonts(message.fonts) });
        return;
      case "track": {
        const ok = libass.createTrackMem(message.content);
        events = ok ? libass.getEvents().length : 0;
        if (ok) applyColorConversion();
        post({ type: "track", ok, events });
        return;
      }
      case "chunks":
        for (const [data, start, duration] of message.chunks) libass.processChunk(data, start, duration);
        events += message.chunks.length;
        return;
      case "drop":
        libass.removeTrack();
        events = 0;
        painter.render([], self.HEAPU8RAW);
        present();
        return;
      case "resize":
        libass.resizeCanvas(message.width, message.height, message.videoWidth || message.width, message.videoHeight || message.height);
        painter.resizeCanvas(message.width, message.height);
        return;
      case "colorspace": {
        const matrix = message.matrix as keyof typeof WEB_MATRIX_COEFFICIENTS | null;
        videoColorSpace = matrix && matrix !== ("rgb" as string) && WEB_MATRIX_COEFFICIENTS[matrix] ? (`${WEB_MATRIX_COEFFICIENTS[matrix]} ${message.fullRange ? "PC" : "TV"}` as ColorSpace) : undefined;
        applyColorConversion();
        return;
      }
      case "render": {
        const started = performance.now();
        const view = libass.rawRender(message.seconds, message.force ? 1 : 0);
        const images = view ? readImages(view) : null;
        const rendered = performance.now();
        if (images) {
          painter.render(images, self.HEAPU8RAW);
          present();
        }
        const ended = performance.now();
        post({ type: "rendered", id: message.id, seconds: message.seconds, ms: ended - started, libassMs: rendered - started, images: images?.length ?? -1, changed: images !== null, events, heapBytes: self.HEAPU8RAW.length });
        return;
      }
    }
  } catch (error) {
    if (message.type === "init") post({ type: "failed", code: "load", message: error instanceof Error ? error.message : String(error) });
    else post({ type: "failed", ...failureOf(error) });
  }
};
