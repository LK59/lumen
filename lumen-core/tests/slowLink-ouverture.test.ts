// Le débit du lien pendant une ouverture : des morceaux demandés ensemble arrivent ensemble.
import { describe, expect, it } from "vitest";
import { LinkMeter, slowLinkVerdict } from "@lumen/support/slowLink";

describe("une ouverture depuis le début, six morceaux à la fois (24/12/2026)", () => {
  const MIB = 1024 * 1024;
  /** Un lien partagé à parts égales : l'en-tête et l'index d'abord, puis six morceaux d'un coup. */
  async function openingAt(linkBps: number, seconds: number, expected: boolean) {
    let now = 0;
    const meter = new LinkMeter(() => now);
    const batch = (count: number) => {
      const requests = Array.from({ length: count }, () => meter.open(expected ? MIB : undefined));
      for (const r of requests) r.headers();
      return requests;
    };
    const first = batch(2);
    const firstDone = (2 * MIB * 8 * 1000) / linkBps;
    if (firstDone > seconds * 1000) {
      now = seconds * 1000;
      return meter.measure();
    }
    now = firstDone;
    for (const r of first) {
      r.received(MIB);
      r.end();
    }
    batch(6);
    now = seconds * 1000;
    return meter.measure();
  }

  it("un lien à 79 % du besoin n'est pas pris pour un lien très lent", async () => {
    const measure = await openingAt(5_500_000, 11, true);
    expect(slowLinkVerdict(measure, 7_000_000)).toBeNull();
    // Sans la taille attendue (l'ancien calcul, et celui d'hls.js) : la même mesure qu'avant.
    const plain = await openingAt(5_500_000, 11, false);
    expect(plain).toEqual({ bytes: 2 * MIB, receivingMs: 11_000 });
    expect(slowLinkVerdict(plain, 7_000_000)).not.toBeNull();
  });

  it("un lien vraiment lent reste jugé lent", async () => {
    const measure = await openingAt(1_700_000, 11, true);
    expect(slowLinkVerdict(measure, 8_000_000)).not.toBeNull();
  });

  it("un lien qui se tait après sa première rafale retombe : jamais plus que ce qui a pu arriver", async () => {
    const measure = await openingAt(5_500_000, 30, true);
    expect(measure.bps).toBeCloseTo((8 * MIB * 8) / 30, -1);
    expect(slowLinkVerdict(measure, 7_000_000)).not.toBeNull();
  });
});
