import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { AacCore } from "@lumen/engine/aac/aacCore";

/** Les trames brutes d'un ADTS sans CRC : l'en-tête de 7 octets dit la longueur de chacune. */
function rawFrames(adts: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let at = 0; at + 7 <= adts.length; ) {
    const size = ((adts[at + 3] & 3) << 11) | (adts[at + 4] << 3) | (adts[at + 5] >> 5);
    out.push(adts.slice(at + 7, at + size));
    at += size;
  }
  return out;
}

/** LC, 48 kHz, configuration 3 (centre, puis la paire gauche-droite). */
const ASC = new Uint8Array([0x11, 0x98]);

/**
 * Une trame qui ne porte que le centre, muet : élément SCE 0, gain global 0, aucune bande, puis FIN.
 * C'est ce que laisse une trame abîmée : un élément annoncé par la configuration n'y est pas.
 */
const CENTRE_ONLY = new Uint8Array(
  ("000" + "0000" + "00000000" + "0" + "00" + "0" + "000000" + "0" + "000" + "111")
    .padEnd(32, "0")
    .match(/.{8}/g)!
    .map((b) => parseInt(b, 2))
);

const peak = (pcm: Float32Array, channels: number, c: number) => {
  let max = 0;
  for (let i = c; i < pcm.length; i += channels) max = Math.max(max, Math.abs(pcm[i]));
  return max;
};

describe("le décodeur AAC de FFmpeg, compilé en WebAssembly", () => {
  /**
   * Jusqu'à FFmpeg 7.1.5, les canaux d'un élément absent d'une trame gardaient ce que contenait le
   * tampon : un fragment de son déjà joué, répété à chaque trame. 7.1.6 les rend muets (« zero the
   * output of a missing channel element ») — la seule différence audible entre les deux versions,
   * et seulement sur un flux abîmé (lumen-core/docs/ENGINE.md, 18/12/2026).
   */
  it("rend du silence pour un élément absent, jamais un reste de son", async () => {
    const frames = rawFrames(new Uint8Array(readFileSync("tests/fixtures/aac/trois-canaux.aac")));
    expect(frames.length).toBeGreaterThan(10);
    const core = await AacCore.create(ASC);
    const sound = core.decode(frames);
    expect(sound.channels).toBe(3);
    expect(sound.errors).toBe(0);
    for (const c of [0, 1, 2]) expect(peak(sound.pcm, 3, c)).toBeGreaterThan(0.02);

    const holes = core.decode(Array.from({ length: 4 }, () => CENTRE_ONLY));
    core.close();
    expect(holes.errors).toBe(0);
    expect([...holes.frames]).toEqual([1024, 1024, 1024, 1024]);
    expect(peak(holes.pcm, 3, 0)).toBe(0);
    expect(peak(holes.pcm, 3, 1)).toBe(0);
  });
});
