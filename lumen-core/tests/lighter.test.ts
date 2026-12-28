// Les paliers de la version allégée : débit, son, largeur.
import { describe, expect, it } from "vitest";
import { LIGHTER_FLOOR_BPS, lighterAudioBps, lighterMaxWidth, mbps, nextHeavier, nextLighter, stepMbps } from "../src/engine/lighter";

describe("le palier demandé", () => {
  it("le premier : la moitié du débit mesuré, jamais sous 1,5 Mb/s", () => {
    expect(nextLighter(10_000_000, 16_000_000, null)).toEqual({ targetBps: 5_000_000, tier: 1 });
    expect(nextLighter(null, 16_000_000, null)).toEqual({ targetBps: LIGHTER_FLOOR_BPS, tier: 1 });
    expect(nextLighter(200_000, 20_000_000, null)?.targetBps).toBe(LIGHTER_FLOOR_BPS);
  });

  it("les suivants : la moitié jusqu'à 1,5, puis les paliers fixes sous 80 % du débit ; au plus bas, plus rien", () => {
    const first = nextLighter(10_000_000, 16_000_000, null)!;
    expect(nextLighter(8_000_000, 5_000_000, first)).toEqual({ targetBps: 2_500_000, tier: 2 });
    const after = (measured: number | null, from: number) => nextLighter(measured, 20e6, { targetBps: from, tier: 2 })?.targetBps ?? null;
    expect([after(2_000_000, 2_500_000), after(1_300_000, 2_500_000), after(800_000, 1_500_000), after(500_000, 1_500_000)]).toEqual([1_500_000, 1_000_000, 600_000, 350_000]);
    expect([after(100_000, 1_500_000), after(null, 1_500_000), after(null, 600_000), after(300_000, 350_000)]).toEqual([350_000, 1_000_000, 350_000, null]);
  });

  it("remonter : mêmes marges, un palier nettement meilleur ou rien, jamais au ras de l'original", () => {
    const up = (measured: number | null, from: number, need: number | null = 20_000_000) => nextHeavier(measured, need, { targetBps: from, tier: 3 })?.targetBps ?? null;
    expect([up(800_000, 350_000), up(1_300_000, 600_000), up(2_000_000, 1_000_000), up(6_000_000, 1_500_000)]).toEqual([600_000, 1_000_000, 1_500_000, 3_000_000]);
    // Entre 1,9 et 3 Mbit/s, la moitié ferait moins que 1,5 : c'est le palier fixe.
    expect(up(2_900_000, 350_000)).toBe(1_500_000);
    // À peine mieux (1,5 → 2,2), pas assez de marge (0,7 pour 0,6), ou déjà au mieux : on reste.
    expect([up(4_500_000, 1_500_000), up(700_000, 350_000), up(1_000_000, 600_000), up(null, 350_000)]).toEqual([null, null, null, null]);
    // Le lien porte l'original : la montée s'arrête à 70 % de son besoin.
    expect(up(100_000_000, 1_500_000, 10_000_000)).toBe(7_000_000);
    expect(up(100_000_000, 350_000, 1_200_000)).toBe(600_000);
    expect(up(100_000_000, 7_000_000, 10_000_000)).toBeNull();
    expect(nextHeavier(8_000_000, 20_000_000, null)).toBeNull();
    expect(nextHeavier(2_000_000, 20_000_000, { targetBps: 350_000, tier: 1 })?.tier).toBe(1);
  });

  it("toujours sous le besoin du fichier", () => {
    expect(nextLighter(300_000, 1_200_000, null)).toBeNull();
    expect(nextLighter(300_000, null, null)?.targetBps).toBe(LIGHTER_FLOOR_BPS);
  });

  it("son, largeur et relevés de chaque palier", () => {
    expect([1_500_000, 1_000_000, 600_000, 350_000].map(lighterAudioBps)).toEqual([null, 128_000, 96_000, 64_000]);
    expect([6_000_000, 1_500_000, 1_000_000, 600_000, 350_000].map(lighterMaxWidth)).toEqual([1920, 1280, 854, 640, 426]);
    expect([350_000, 1_000_000, 2_460_000].map(stepMbps)).toEqual([0.35, 1, 2.5]);
    expect([350_000, 4_200_000, 64_000_000, null].map(mbps)).toEqual(["0.35", "4.2", "64", "?"]);
  });
});
