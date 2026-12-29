import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { errorCode, withCode } from "../src/engine/errorCode";
import { HttpByteSource, NetworkUnavailable, ReadAbandoned, SessionEnded, isNetworkFailure } from "../src/engine/byteSource";
import { openMediaFile } from "../src/engine/mediaFile";
import { choosePlaybackPath } from "../src/engine/pathSelector";
import { UnreadableZone } from "../src/engine/unreadableZone";

/**
 * Le code de chaque erreur dite à l'hôte : posé où elle naît, sans rien changer à sa phrase. Les phrases sont vérifiées
 * ici au caractère près : les journaux groupent par elles.
 */
const memory = (bytes: Uint8Array) => ({ size: bytes.length, read: async (at: number, n: number) => bytes.slice(at, at + n), close() {} });
const rejected = (promise: Promise<unknown>) => promise.then(() => expect.unreachable(), (error: unknown) => error as Error);

afterEach(() => vi.unstubAllGlobals());

describe("le code d'une erreur", () => {
  it("s'ajoute sans toucher à l'erreur : même phrase, même nom, rien de plus à l'énumérer", () => {
    const error = withCode("network", new Error("phrase"));
    expect([error.message, error.name, Object.keys(error)]).toEqual(["phrase", "Error", []]);
    expect(errorCode(error)).toBe("network");
  });

  it("ne prend pas pour sien le code d'un DOMException, ni un mot inconnu", () => {
    expect(errorCode(new DOMException("plein", "QuotaExceededError"))).toBe("unknown");
    expect(errorCode(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("unknown");
    expect(errorCode(Object.assign(new Error("x"), { code: "toString" }))).toBe("unknown");
    expect(errorCode("une phrase", "media-refused")).toBe("media-refused");
  });

  it("accompagne les erreurs nommées", () => {
    expect(errorCode(new NetworkUnavailable("x"))).toBe("network");
    expect(errorCode(new SessionEnded())).toBe("session-ended");
    expect(errorCode(new ReadAbandoned())).toBe("aborted");
    expect(errorCode(new UnreadableZone(1, 2, 3))).toBe("unreadable-zone");
  });

  it("un fichier qui n'est pas un film", async () => {
    const error = await rejected(openMediaFile(memory(new Uint8Array(4096)) as never));
    expect(error.message).toBe("Ce fichier n'est pas un conteneur Matroska.");
    expect(errorCode(error)).toBe("container-unsupported");
  });

  it("un refus de chemin garde sa phrase et dit lequel", async () => {
    const track = (codecId: string) => ({ number: 1, type: "video", codecId, codecPrivate: new Uint8Array([1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0]) }) as never;
    const ask = (video: string, audio: string | null) =>
      rejected(choosePlaybackPath({ file: { tracks: [] }, source: memory(new Uint8Array(1)), videoTrack: track(video), audioTrack: audio ? track(audio) : null, dimensions: {} } as never));
    const video = await ask("V_VP9", null);
    expect(video.message).toBe("Aucun chemin de lecture disponible pour ce fichier. remux : vidéo V_VP9 non remultiplexable");
    expect(errorCode(video)).toBe("video-unsupported");
    const audio = await ask("V_MPEG4/ISO/AVC", "A_MPEG/L2");
    expect(audio.message).toBe("Aucun chemin de lecture disponible pour ce fichier. remux : audio A_MPEG/L2 : aucun décodeur, ni ici ni dans le navigateur");
    expect(errorCode(audio)).toBe("audio-unsupported");
  });

  it.each([
    [404, "file-missing"],
    [403, "server-refused"],
    [200, "range-unsupported"],
  ])("un serveur qui répond %i sans dire la taille : %s", async (status, code) => {
    vi.stubGlobal("fetch", async () => new Response(null, { status }));
    expect(errorCode(await rejected(HttpByteSource.open("/film")))).toBe(code);
  });

  it("un serveur qui refuse les plages reste une coupure pour le moteur, et son code le distingue", () => {
    const error = new NetworkUnavailable("Plage inaccessible : …", "server-refused");
    expect(isNetworkFailure(error)).toBe(true);
    expect(errorCode(error)).toBe("server-refused");
  });

  it("chaque panne dite par `onError` porte un code", () => {
    const root = "src/engine";
    const calls = readdirSync(root).filter((name) => name.endsWith(".ts")).flatMap((name) => {
      const text = readFileSync(`${root}/${name}`, "utf8");
      return [...text.matchAll(/(?:callbacks|options)\.onError\(([\s\S]*?)\);\n/g)].map((m) => m[1]);
    });
    expect(calls.length).toBe(11);
    for (const call of calls) expect(call).toMatch(/(?:"[a-z-]+"|codeOf\(error\)|errorCode\(error(?:, "[a-z-]+")?\))\s*$/);
  });
});
