import { afterEach, describe, expect, it, vi } from "vitest";
import { importServed } from "../src/support/servedModule";

/** Le décodeur chargé sur le fil principal par l'adresse du worker (build.mjs, `oneAddress`). */
const url = new URL("https://app.test/assets/truehd-wasm-abc.mjs");
const refusal = new TypeError("Failed to fetch dynamically imported module");
const refused = async () => Promise.reject(new TypeError("morceau refusé"));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("importServed", () => {
  it("importe l'adresse elle-même, sans rien relire", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const load = vi.fn(async () => ({ default: "décodeur" }));
    const emitted = vi.fn();
    expect((await importServed(url, emitted, load)).default).toBe("décodeur");
    expect(load.mock.calls).toEqual([[url.href]]);
    expect(emitted).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();
  });

  it("prend le morceau de l'empaqueteur avant de relire l'adresse, qui peut rendre une page en 200", async () => {
    const fetched = vi.fn(async () => new Response("<!doctype html>"));
    vi.stubGlobal("fetch", fetched);
    const load = vi.fn(async () => Promise.reject(refusal));
    expect((await importServed(url, async () => ({ default: "morceau" }), load)).default).toBe("morceau");
    expect(load).toHaveBeenCalledTimes(1);
    expect(fetched).not.toHaveBeenCalled();
  });

  it("refusé pour son type, relit les mêmes octets et les importe en JavaScript", async () => {
    const bytes = new TextEncoder().encode("export default 42;");
    vi.stubGlobal("fetch", async () => new Response(bytes, { headers: { "content-type": "application/octet-stream" } }));
    const made = vi.spyOn(URL, "createObjectURL");
    const revoked = vi.spyOn(URL, "revokeObjectURL");
    // Servi sans empaqueteur, le « morceau » est cette même adresse, refusée de nouveau.
    const emitted = async () => Promise.reject(new TypeError("même adresse"));
    const load = vi.fn(async (href: string) => {
      if (href === url.href) throw refusal;
      return { default: 42 };
    });
    expect((await importServed(url, emitted, load)).default).toBe(42);
    const blob = made.mock.calls[0][0] as Blob;
    expect(blob.type).toBe("text/javascript");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(revoked).toHaveBeenCalledWith(load.mock.calls[1][0]);
  });

  it.each([
    ["sans morceau", false as const, async () => new Response("", { status: 404 })],
    ["fichier absent", refused, async () => new Response("", { status: 404 })],
    ["réseau coupé", refused, async () => Promise.reject(new TypeError("network"))],
    ["copie refusée aussi", refused, async () => new Response("export default 42;")],
  ])("rend le premier refus, qui nomme l'adresse (%s)", async (_, emitted, fetched) => {
    vi.stubGlobal("fetch", fetched);
    await expect(importServed(url, emitted, async () => Promise.reject(refusal))).rejects.toBe(refusal);
  });
});
