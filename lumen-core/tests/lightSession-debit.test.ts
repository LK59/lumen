// Le débit du lien lu sur la liste d'une version allégée : ses octets sur le fil, pas dépliés.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { diagRequest } = vi.hoisted(() => ({ diagRequest: vi.fn() }));
vi.mock("@lumen/engine/playbackDiagnosis", async (real) => ({ ...(await real<object>()), diagRequest }));

import { LightSession } from "@lumen/engine/lightSession";

const LIST = `#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n${Array.from({ length: 3000 }, (_, i) => `#EXTINF:3.0,\nsegment-${i}.mp4?jeton=${"x".repeat(80)}\n`).join("")}#EXT-X-ENDLIST\n`;
const SEGMENT_BYTES = 4096;

/** L'ouverture s'arrête à l'en-tête, vide ici : la liste et le premier segment sont déjà lus et comptés. */
async function bytesCounted(encoding: string | null): Promise<number[]> {
  vi.stubGlobal("fetch", (url: string) => {
    const list = url.endsWith(".m3u8");
    const res = new Response(list ? LIST : new Uint8Array(url.includes("init") ? 0 : SEGMENT_BYTES), {
      headers: list && encoding ? { "content-encoding": encoding } : {},
    });
    Object.defineProperty(res, "url", { value: url });
    return Promise.resolve(res);
  });
  await LightSession.open("https://banc.test/main.m3u8", 0).catch(() => {});
  return diagRequest.mock.calls.map((call) => call[3] as number);
}

describe("le débit lu sur la liste d'une version allégée", () => {
  beforeEach(() => {
    diagRequest.mockClear();
    vi.stubGlobal("location", { href: "https://banc.test/" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("compte les octets reçus quand le navigateur les donne", async () => {
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([{ encodedBodySize: 21_000 } as unknown as PerformanceEntry]);
    expect((await bytesCounted("gzip")).slice(0, 2)).toEqual([21_000, SEGMENT_BYTES]);
  });

  it("n'en compte jamais la taille dépliée quand il ne les donne pas", async () => {
    vi.spyOn(performance, "getEntriesByName").mockReturnValue([]);
    expect((await bytesCounted("br"))[0]).toBe(Math.round(LIST.length / 10));
  });

  it("compte telle quelle une liste envoyée sans compression", async () => {
    expect((await bytesCounted(null))[0]).toBe(LIST.length);
  });

  it("une préparation abandonnée coupe ses téléchargements", async () => {
    let cut = false;
    vi.stubGlobal(
      "fetch",
      (_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) => signal!.addEventListener("abort", () => ((cut = true), reject(new DOMException("coupé", "AbortError")))))
    );
    const abort = new AbortController();
    const opening = LightSession.open("https://banc.test/main.m3u8", 0, { signal: abort.signal });
    abort.abort();
    await expect(opening).rejects.toThrow("coupé");
    expect(cut).toBe(true);
  });
});
