// La bascule fluide : quand préparer, passer, revenir — et ce que rend un lecteur à deux sources.
import { describe, expect, it } from "vitest";
import type { LinkMeasure } from "../src/support/slowLink";
import { FluidPolicy, MAX_STAY_S, MIN_STAY_S, STAGE_SECONDS, EARLY_TRY_S, RAISE_AFTER_S, REST_WHEN_STOPPED_S, emptyInS, firstLighter, overtaken, readLink, recentBps, runningLate, starving, sustainedBps, switchLeadS, unseenBps, unseenLimitS, type FluidAction, type FluidTick, type Prepared, type SegmentFlow } from "../src/engine/fluidPolicy";
import { soundAsked } from "../src/engine/fluidSwitch";
import { ReadAbandoned } from "../src/engine/byteSource";
import { DualReader } from "../src/engine/dualReader";
import type { LightSession } from "../src/engine/lightSession";
import type { RemuxPlan, Remuxer } from "../src/engine/remuxer";

const NEED = 20e6;
const LIGHT = 4e6;

/** Un film de dix minutes sur un lien donné, une demi-seconde à la fois. */
function play(link: (t: number) => number, { start = 25, seconds = 600, openS = 6 } = {}) {
  const policy = new FluidPolicy(NEED);
  let [lead, source, prepared, readyAt, frozen] = [start, "original" as "original" | "light", "none" as Prepared, 0, 0];
  const done: { t: number; action: FluidAction; lead: number }[] = [];
  let recent: number[] = [];
  for (let t = 0; t < seconds; t += 0.5) {
    const cost = source === "light" ? LIGHT : NEED;
    lead = Math.min(source === "light" ? 60 : 30, lead + (0.5 * link(t)) / cost) - 0.5;
    if (lead < 0) {
      frozen += -lead;
      lead = 0;
    }
    recent = [...recent, link(t)].slice(-30);
    const linkBps = recent.reduce((a, b) => a + b, 0) / recent.length;
    if (prepared === "running" && t >= readyAt) prepared = "ready";
    const tick = { now: t, leadS: lead, linkBps: linkBps < 1e4 ? null : linkBps, prepared, lightBps: LIGHT };
    const action = source === "light" ? policy.light(tick) : policy.original(tick);
    if (action === "none") continue;
    done.push({ t, action, lead });
    if (action === "prepare" || action === "lower") [prepared, readyAt] = ["running", t + openS];
    if (action === "cancel") prepared = "none";
    if (action === "switch" || action === "reload") {
      [source, prepared] = ["light", "none"];
      policy.switchedToLight(t);
    }
    if (action === "stage") {
      const tookS = (STAGE_SECONDS * NEED) / link(t);
      if (FluidPolicy.carries(STAGE_SECONDS, tookS)) {
        source = "original";
        policy.switchedToOriginal(t);
      } else policy.stageFailed(t);
    }
  }
  return { done, frozen, source, of: (a: FluidAction) => done.filter((d) => d.action === a) };
}

describe("quand passer en allégée (FluidPolicy)", () => {
  it("une scène lourde ne presse pas une avance encore longue : une chute se prépare à la même heure", () => {
    const preparedAt = (sceneBps?: number) => {
      const policy = new FluidPolicy(NEED);
      for (let now = 0; now < 60; now += 0.5) {
        // La moyenne de quinze secondes redescend peu à peu.
        const tick = { now, leadS: 30 - now / 2, linkBps: 60e6 - now * 4e6, sceneBps, prepared: "none" as Prepared, lightBps: LIGHT };
        if (policy.original(tick) === "prepare") return now;
      }
      return null;
    };
    expect(preparedAt()).not.toBeNull();
    expect(preparedAt(40e6)).toBe(preparedAt());
  });

  it("un bon lien ne prépare rien", () => {
    expect(play(() => 60e6).done).toEqual([]);
  });

  it("un lien trop lent : préparée tôt, prise tard, sans arrêt", () => {
    const { of, frozen } = play(() => 10e6);
    expect(of("prepare")).toHaveLength(1);
    expect(of("switch")).toHaveLength(1);
    expect(of("switch")[0].t - of("prepare")[0].t).toBeGreaterThan(5);
    expect(of("switch")[0].lead).toBeGreaterThan(5);
    expect(frozen).toBe(0);
  });

  it("le lien se remet avant la bascule : la préparation est rendue, l'original n'a jamais cessé", () => {
    const { of, source, frozen } = play((t) => (t < 14 ? 15e6 : 60e6));
    expect(of("cancel").length).toBe(of("prepare").length);
    expect(of("switch")).toEqual([]);
    expect(source).toBe("original");
    expect(frozen).toBe(0);
  });

  it("le lien se remet après : retour à l'original, une seule fois", () => {
    const { of, source, frozen } = play((t) => (t < 60 ? 8e6 : 60e6));
    expect(of("switch")).toHaveLength(1);
    expect(of("stage")).toHaveLength(1);
    expect(source).toBe("original");
    expect(frozen).toBe(0);
  });

  it("un lien en dents de scie ne fait pas la navette : l'attente double", () => {
    const { of, frozen } = play((t) => (Math.floor(t / 60) % 2 === 0 ? 6e6 : 60e6), { seconds: 1800 });
    expect(of("switch").length + of("reload").length).toBeLessThanOrEqual(6);
    expect(frozen).toBeLessThan(1);
  });

  it("le retour se juge sans le démarrage de la connexion, mais l'ensemble doit aller plus vite que la lecture", () => {
    expect(FluidPolicy.carries(8, 7)).toBe(false);
    expect(FluidPolicy.carries(8, 7, { seconds: 2, tookS: 2.6 })).toBe(true);
    expect(FluidPolicy.carries(8, 9, { seconds: 2, tookS: 5 })).toBe(false);
    // Pas assez lu après le premier morceau : il ne reste rien à juger.
    expect(FluidPolicy.carries(5, 4.5, { seconds: 4, tookS: 4.4 })).toBe(false);
  });
  it("un essai manqué de peu n'allonge pas l'attente du suivant ; un échec franc, si", () => {
    const good = { leadS: 30, linkBps: NEED * 2, lightBps: LIGHT, prepared: "none" as const };
    const next = (near: boolean) => {
      const policy = new FluidPolicy(NEED);
      policy.switchedToLight(0);
      for (const t of [40, 100, 200]) policy.stageFailed(t, near);
      for (let t = 200; ; t += 1) if (policy.light({ ...good, now: t }) === "stage") return t - 200;
    };
    expect(next(true)).toBe(40);
    expect(next(false)).toBe(135);
  });
  it("une mesure basse sur une avance qui reste pleine : la préparation est rendue, sans en refaire une aussitôt", () => {
    const policy = new FluidPolicy(NEED);
    const seen: string[] = [];
    let prepared: Prepared = "none";
    for (let now = 0; now < 60; now += 0.5) {
      const action = policy.original({ now, leadS: 30, linkBps: 5e6, prepared, lightBps: LIGHT });
      if (action === "none") continue;
      seen.push(action);
      prepared = action === "prepare" ? "ready" : "none";
    }
    expect(seen).toEqual(["prepare", "cancel"]);
  });

  it("un film très lourd ne garde que huit secondes : pleine, son avance rend aussi la préparation", () => {
    const seen = (fullLeadS: number | undefined) => {
      const policy = new FluidPolicy(NEED);
      for (let now = 0; now < 60; now += 0.5) if (policy.original({ now, leadS: 8, fullLeadS, linkBps: 5e6, prepared: "ready", lightBps: LIGHT }) === "cancel") return now;
      return null;
    };
    expect(seen(8.5)).toBe(30);
    expect(seen(undefined)).toBeNull();
  });

  it("le lien continue de tomber : une plus légère se prépare, la première reste en secours", () => {
    const policy = new FluidPolicy(NEED);
    const at = (now: number, leadS: number, prepared: Prepared, spare: boolean) => policy.original({ now, leadS, linkBps: 3e6, prepared, spare, lightBps: LIGHT });
    at(0, 24, "ready", false);
    expect(at(4, 24, "ready", false)).toBe("lower");
    expect(at(5, 20, "running", true)).toBe("none");
    expect(at(8, 9, "running", true)).toBe("none");
    expect(at(9, 8, "running", true)).toBe("spare");
    // Trop peu d'avance pour en refaire une : la version prête est prise.
    expect(at(13, 14, "ready", true)).toBe("none");
    expect(at(14, 12, "ready", true)).toBe("switch");
  });

  it("une mesure haute au milieu d'une chute ne retient pas la bascule", () => {
    const policy = new FluidPolicy(NEED);
    let lead = 20;
    let took: number | null = null;
    for (let now = 0; now < 20 && took === null; now += 0.5) {
      lead -= 0.5;
      // Une mesure sur quatre dépasse le besoin : jamais trois secondes de lenteur de suite.
      if (policy.original({ now, leadS: lead, linkBps: (now * 2) % 4 === 0 ? 25e6 : 6e6, prepared: "ready", lightBps: LIGHT }) === "switch") took = lead;
    }
    expect(took).toBeGreaterThan(11);
  });

  it("un saut sur un bon lien, une version encore prête : l'original se recharge, rien ne bascule", () => {
    const policy = new FluidPolicy(NEED);
    const seen = [0, 0.4, 3, 8, 11, 14].map((leadS, i) => policy.original({ now: i, leadS, linkBps: 60e6, prepared: "ready", lightBps: LIGHT }));
    expect(new Set(seen)).toEqual(new Set(["none"]));
  });

  it("à l'arrêt, sans rien recevoir, une version prête recharge la position", () => {
    const tick = { now: 0, leadS: 0, linkBps: null, prepared: "ready" as const, lightBps: LIGHT };
    expect(new FluidPolicy(NEED).original(tick)).toBe("reload");
    expect(new FluidPolicy(NEED).original({ ...tick, leadS: 10 })).toBe("none");
  });

  it("une coupure : la version allégée se demande avant que l'avance soit vide, jamais sur un saut qui se charge", () => {
    const silent = (lead: (t: number) => number) => {
      const policy = new FluidPolicy(NEED);
      for (let t = 0; t < 40; t += 0.5) if (policy.original({ now: t, leadS: lead(t), linkBps: null, prepared: "none", lightBps: null }) === "prepare") return t;
      return null;
    };
    expect(silent((t) => 30 - t)).toBe(15);
    // Un saut se charge en quelques secondes ; huit sans rien, ce n'en est plus un.
    expect(silent((t) => (t < 7 ? 0 : 20))).toBeNull();
    expect(silent(() => 30)).toBeNull();
  });

  it("une avance toujours courte et un lien qui s'effondre : préparée en une seconde ; un creux n'y suffit pas", () => {
    const policy = new FluidPolicy(64e6);
    const at = (now: number, leadS: number, linkBps: number, quiet = false) => policy.original({ now, leadS, linkBps, quiet, prepared: "none", lightBps: null });
    // Le tampon plein monte et descend : rien.
    for (let t = 0; t < 10; t += 0.5) expect(at(t, t % 2 === 0 ? 8 : 7, 90e6)).toBe("none");
    expect(at(10, 7, 5e6)).toBe("none");
    expect(at(10.5, 6.5, 5e6)).toBe("none");
    expect(at(11, 6, 5e6)).toBe("prepare");
    // Assez pour tenir : la règle des trois secondes demeure.
    const mild = new FluidPolicy(64e6);
    const seen = [0, 1, 2, 3].map((now) => mild.original({ now, leadS: 8 - now * 0.4, linkBps: 40e6, prepared: "none", lightBps: null }));
    expect(seen).toEqual(["none", "none", "none", "prepare"]);
  });

  it("l'ouverture : une mesure basse et une avance qui monte ne préparent rien", () => {
    const policy = new FluidPolicy(NEED);
    const seen = Array.from({ length: 16 }, (_, i) => policy.original({ now: i / 2, leadS: 1 + i / 2, linkBps: 14e6, prepared: "none", lightBps: null }));
    expect(new Set(seen)).toEqual(new Set(["none"]));
  });

  it("plus rien n'arrive alors que la moyenne est encore haute : préparée quand l'avance courte fond", () => {
    const policy = new FluidPolicy(64e6);
    const at = (now: number, leadS: number, quiet: boolean) => policy.original({ now, leadS, linkBps: 90e6, lowBps: 90e6, quiet, prepared: "none", lightBps: null });
    for (let t = 0; t < 8; t += 0.5) expect(at(t, 7, false)).toBe("none");
    expect([8, 8.5, 9].map((now) => at(now, 14.5 - now, true))).toEqual(["none", "none", "prepare"]);
    // À l'ouverture ou après un saut, une mesure basse ne presse rien ; un silence qui dure, si (chute à 15 s du début, 28/12/2026).
    const fresh = (quiet: boolean) => {
      const policy = new FluidPolicy(64e6);
      return [0, 0.5, 1, 1.5, 2].map((now) => policy.original({ now, leadS: 4 - now, linkBps: 90e6, lowBps: 5e6, quiet, prepared: "none", lightBps: null }));
    };
    expect(new Set(fresh(false))).toEqual(new Set(["none"]));
    expect(fresh(true).slice(0, 3)).toEqual(["none", "none", "prepare"]);
  });

  it("un tampon plein ne demande rien : ni silence du lien, ni bascule", () => {
    const run = (prepared: Prepared, idle: boolean) => {
      const policy = new FluidPolicy(NEED);
      return Array.from({ length: 16 }, (_, i) => policy.original({ now: i / 2, leadS: 14 - i / 2, linkBps: null, idle, prepared, lightBps: LIGHT }));
    };
    expect(new Set([...run("none", true), ...run("ready", true)])).toEqual(new Set(["none"]));
    expect(run("none", false)).toContain("prepare");
    expect(run("ready", false)).toContain("switch");
  });

  it("une version prête n'est pas prise sur une avance courte qui respire, si le lien est bon", () => {
    const policy = new FluidPolicy(64e6);
    const seen = Array.from({ length: 20 }, (_, i) => policy.original({ now: i / 2, leadS: 8 - (i % 4) / 2, linkBps: 90e6, prepared: "ready", lightBps: LIGHT }));
    expect(seen).not.toContain("switch");
  });

  it("le lien se lit au plus bas de sa moyenne et de ses dernières secondes", () => {
    const m = (mbps: number, receivingMs: number) => ({ bytes: (mbps * 1e6 * receivingMs) / 8000, receivingMs });
    expect(readLink(m(34, 9000), m(5, 4000)).bps).toBeCloseTo(5e6);
    expect(readLink(m(5, 9000), m(60, 4000)).bps).toBeCloseTo(5e6);
    // Reçu en un éclair : un lien rapide, pas un silence.
    expect(readLink(m(400, 2400), m(400, 100))).toEqual({ bps: 400e6, quiet: false });
    expect(readLink(m(34, 9000), m(0, 0))).toEqual({ bps: 34e6, quiet: true });
    expect(readLink(null, null)).toEqual({ bps: null, quiet: false });
  });

  it("un lien devenu très lent se mesure ; presque rien d'arrivé reste un silence", () => {
    const got = (bytes: number, receivingMs: number) => ({ bytes, receivingMs }) as LinkMeasure;
    const before = got(20e6, 9000);
    // 0,5 puis 0,3 Mb/s pendant quatre secondes, sous les 256 Kio qu'on exigeait.
    expect(readLink(before, got(250_000, 4000))).toEqual({ bps: 500_000, quiet: false });
    expect(readLink(before, got(150_000, 4000)).bps).toBeCloseTo(300_000);
    expect(readLink(before, got(40_000, 4000)).quiet).toBe(true);
    // Quelques octets d'un coup : trop bref pour en dire quoi que ce soit.
    expect(readLink(before, got(100_000, 100)).bps).toBeCloseTo((20e6 * 8) / 9);
  });
  it("un segment qui ne passera pas à temps cède à une version plus légère, si elle arrive avant lui", () => {
    // 3 s à 12 Mb/s sur un lien de 2 : dix-huit secondes ; la version à 1,5 arrive en six.
    expect(overtaken(2e6, 3, 12e6, 1.5e6, 1)).toBe(true);
    // Presque là : l'attendre coûte moins.
    expect(overtaken(2e6, 3, 12e6, 1.5e6, 13)).toBe(false);
    expect(overtaken(2e6, 3, 2.5e6, 1.5e6, 0)).toBe(false);
    expect(overtaken(20e6, 3, 12e6, 1.5e6, 9)).toBe(false);
    expect(overtaken(2e6, 3, 12e6, null, 1)).toBe(false);
    expect(overtaken(null, 3, 12e6, 1.5e6, 1)).toBe(false);
  });
  it("les calculs : l'avance qui fond, et le temps du premier segment", () => {
    expect(emptyInS(10, 10e6, 20e6)).toBe(20);
    expect(emptyInS(10, 20e6, 20e6)).toBe(Infinity);
    expect(switchLeadS(1e6, 4e6)).toBe(18);
    expect(switchLeadS(20e6, 1e6)).toBe(12);
    expect(MIN_STAY_S).toBeLessThan(MAX_STAY_S);
  });
});

/** Des segments de 3 s, chacun venu en tant de secondes, à un débit donné (Mb/s) ; `waitS` : celui en route. */
const flow = (took: number[], mbps = 1, waitS = 0): SegmentFlow => ({
  arrivals: took.map((tookS) => ({ durationS: 3, tookS, bps: (mbps * 1e6 * 3) / tookS, receivingBps: mbps * 2e6 })),
  waitS,
});

describe("d'une version allégée à l'autre", () => {
  const playing = (over: Partial<FluidTick>): FluidTick => ({ now: 100, leadS: 14, linkBps: 1e6, prepared: "none", lightBps: 1.5e6, ...over });
  const started = () => {
    const policy = new FluidPolicy(NEED);
    policy.switchedToLight(0);
    return policy;
  };
  /** L'avis de la règle quand la même situation dure trois secondes : une montée ne part pas sur un seul regard. */
  const held = (policy: FluidPolicy, over: Partial<FluidTick> & { now: number }): FluidAction => {
    for (let now = over.now - 3; now < over.now; now += 0.5) policy.light(playing({ ...over, now }));
    return policy.light(playing(over));
  };

  it("en retard : deux segments de suite plus lents que leur durée, ou un seul qui n'en finit pas ; un creux n'y suffit pas", () => {
    expect(runningLate(flow([2, 3.2, 3.4]))).toBe(true);
    expect(runningLate(flow([3.4, 2]))).toBe(false);
    expect(runningLate(flow([2, 3.4]))).toBe(false);
    expect(runningLate(flow([2], 1, 6))).toBe(false);
    expect(runningLate(flow([2], 1, 6.5))).toBe(true);
    // Après un saut, l'encodeur repart : le premier segment l'attend, lui.
    expect(runningLate({ ...flow([], 1, 8), restarting: true })).toBe(false);
    expect(runningLate({ ...flow([], 1, 12.5), restarting: true })).toBe(true);
    // Le film presque arrêté : quatre secondes suffisent.
    expect([runningLate(flow([2], 1, 4.5), 4), runningLate(flow([2], 1, 4.5), 5), runningLate(flow([2], 1, 4), 0)]).toEqual([true, false, false]);
  });

  it("descend sur la lecture honnête, même quand la meilleure mesure dit que tout va bien", () => {
    expect(started().light(playing({ linkBps: 8e6, flow: flow([4, 4]) }))).toBe("lower");
    // Avec de l'avance, un lien juste sous le palier ne coûte encore rien.
    expect(started().light(playing({ leadS: 16, flow: flow([4, 4]) }))).toBe("none");
    expect(started().light(playing({ linkBps: 0.5e6, flow: flow([2, 2]) }))).toBe("none");
  });

  it("la version plus légère se prend quand l'avance fond, tout de suite à l'arrêt, et se rend si le lien s'est remis", () => {
    const at = (leadS: number, took: number[]) => started().light(playing({ prepared: "ready", leadS, flow: flow(took) }));
    expect([at(14, [4, 4]), at(12, [4, 4]), at(0.5, [4, 4])]).toEqual(["none", "switch", "reload"]);
    expect([at(11, [4, 2]), at(8, [4, 2]), at(15, [4, 2])]).toEqual(["none", "switch", "cancel"]);
  });

  it("le débit pour descendre est celui du dernier segment, ou de celui qui ne vient pas ; pour monter, la médiane de trois", () => {
    expect(recentBps(flow([1, 4]), 1.5e6)).toBeCloseTo(0.75e6);
    expect(recentBps(flow([1], 1, 9), 1.5e6)).toBeCloseTo(0.5e6);
    // Rien n'en est arrivé : 12 Mb/s attendus depuis 6 s ne prouvent pas 6 Mb/s.
    expect(recentBps(flow([], 1, 6), 12e6)).toBe(3e6);
    expect(recentBps(flow([]), 12e6)).toBeNull();
    expect(sustainedBps(flow([1, 1]))).toBeNull();
    expect(sustainedBps({ waitS: 0, arrivals: [2, 90, 3].map((m) => ({ durationS: 3, tookS: 1, bps: 1, receivingBps: m * 1e6 })) })).toBe(3e6);
    // Le segment en route tarde déjà : les trois d'avant ne disent plus rien.
    expect([sustainedBps(flow([1, 1, 1], 1, 2.5)), sustainedBps(flow([1, 1, 1], 1, 3.5))]).toEqual([2e6, null]);
  });

  it("ni montée ni essai de l'original pendant que le segment en route tarde, quoi que disent les précédents", () => {
    const at = (waitS: number, over: Partial<FluidTick> = {}) => held(started(), { now: MIN_STAY_S, linkBps: 60e6, lightBps: 0.35e6, flow: flow([1, 1, 1], 1, waitS), ...over });
    expect([at(1), at(4)]).toEqual(["stage", "none"]);
    expect([at(1, { linkBps: 1e6 }), at(4, { linkBps: 1e6 })]).toEqual(["raise", "none"]);
  });

  it("un silence plus long que six morceaux au débit du film prépare avant quinze secondes d'avance ; un film léger attend davantage", () => {
    const asked = (needBps: number) => {
      const policy = new FluidPolicy(needBps);
      for (let now = 0; now < 40; now += 0.5) {
        const [linkBps, leadS] = [60e6, Math.max(0, 28 - now)];
        if (policy.original({ now, leadS, linkBps, lowBps: linkBps, quiet: true, prepared: "none", lightBps: null }) === "prepare") return leadS;
      }
      return null;
    };
    expect(asked(20e6)).toBeGreaterThanOrEqual(24);
    // 5 Mb/s : six morceaux font dix secondes de film, et autant d'attente.
    expect(asked(5e6)).toBeLessThanOrEqual(15);
  });

  it("monte vingt secondes après le dernier changement, avec de l'avance, et seulement si le lien porte nettement mieux", () => {
    const at = (over: Partial<FluidTick>) => held(started(), { now: RAISE_AFTER_S, lightBps: 0.35e6, flow: flow([1, 1, 1]), ...over });
    expect(at({})).toBe("raise");
    // Au plus bas palier, trois segments arrivent en un tiers de seconde : un pic ne suffit pas.
    expect(started().light(playing({ now: RAISE_AFTER_S, lightBps: 0.35e6, flow: flow([0.1, 0.1, 0.1]) }))).toBe("none");
    expect(at({ now: RAISE_AFTER_S - 1 })).toBe("none");
    expect(at({ leadS: 11 })).toBe("none");
    expect(at({ flow: flow([1, 1]) })).toBe("none");
    expect(at({ lightBps: 1.5e6 })).toBe("none");
  });

  it("le lien porte l'original : c'est lui qu'on essaie, et une montée ne repousse pas son heure", () => {
    const best = { linkBps: 60e6, lightBps: 0.35e6, flow: flow([1, 1, 1], 5) };
    expect(started().light(playing({ now: 30, ...best }))).toBe("none");
    expect(started().light(playing({ now: MIN_STAY_S, ...best }))).toBe("stage");
    const policy = started();
    policy.switchedToLight(30, true);
    expect(policy.light(playing({ now: MIN_STAY_S, ...best }))).toBe("stage");
    // Un essai raté le renvoie loin : en attendant, on monte.
    for (let i = 0; i < 4; i++) policy.stageFailed(50);
    expect(held(policy, { now: 80, ...best })).toBe("raise");
  });

  it("l'avance aussitôt refaite : l'original s'essaie dès quinze secondes, une fois ; un essai raté rend l'attente habituelle", () => {
    const easy = { leadS: 26, linkBps: 60e6, lightBps: 1.5e6, flow: flow([0.5, 0.5, 0.5], 5) };
    expect(started().light(playing({ now: EARLY_TRY_S - 1, ...easy }))).not.toBe("stage");
    expect(started().light(playing({ now: EARLY_TRY_S, ...easy }))).toBe("stage");
    const policy = started();
    policy.stageFailed(EARLY_TRY_S);
    expect(policy.light(playing({ now: EARLY_TRY_S + 5, ...easy }))).not.toBe("stage");
  });

  it("plus aucun palier au-dessus, et des segments trop courts pour montrer tout le lien : l'original s'essaie quand même", () => {
    // Film de 20 Mb/s, version à 15 qui arrive cinq fois plus vite qu'elle ne se joue, lien mesuré à 9.
    const top = { linkBps: 9e6, lightBps: 15e6, now: MIN_STAY_S };
    expect(started().light(playing({ ...top, flow: flow([0.6, 0.6, 0.6], 15) }))).toBe("stage");
    expect(started().light(playing({ ...top, flow: flow([2, 2, 2], 15) }))).not.toBe("stage");
  });

  it("une rechute dans les quatre-vingt-dix secondes double l'attente avant de remonter ; une montée tenue, non", () => {
    const next = (fallAt: number) => {
      const policy = started();
      policy.switchedToLight(30, true);
      policy.switchedToLight(fallAt);
      for (let now = fallAt; ; now += 1) if (policy.light(playing({ now, lightBps: 0.35e6, flow: flow([1, 1, 1]) })) === "raise") return now - fallAt;
    };
    expect(next(60)).toBe(2 * RAISE_AFTER_S);
    expect(next(95)).toBe(2 * RAISE_AFTER_S);
    expect(next(125)).toBe(RAISE_AFTER_S);
  });

  it("un retour à l'original efface les montées ratées d'avant, s'il a tenu trois minutes", () => {
    const after = (fallAt: number) => {
      const policy = started();
      for (let i = 0; i < 3; i++) policy.raiseFailed(10);
      policy.switchedToOriginal(50);
      policy.switchedToLight(fallAt);
      return held(policy, { now: fallAt + RAISE_AFTER_S, lightBps: 0.35e6, flow: flow([1, 1, 1]) });
    };
    expect([after(60), after(229), after(230)]).toEqual(["none", "none", "raise"]);
  });

  it("des segments de six secondes : cinq pour en recevoir un n'est pas un lien lent, treize si", () => {
    const at = (waitS: number, durationS: number) => runningLate({ arrivals: [{ durationS, tookS: 5, bps: 1e6, receivingBps: 1e6 }], waitS });
    expect([at(8, 6), at(13, 6), at(7, 3)]).toEqual([false, true, true]);
  });

  it("un film de moins de 3 Mb/s : la première version passe sous 1,5, qui ne l'allégerait pas", () => {
    expect(firstLighter(1.6e6, 2.2e6, null)?.targetBps).toBe(1e6);
    expect(firstLighter(0.9e6, 2.2e6, null)?.targetBps).toBe(0.6e6);
    expect(firstLighter(0.9e6, 4e6, null)?.targetBps).toBe(1.5e6);
  });

  it("une préparation rendue sur une avance pleine : si elle fond ensuite, une autre se demande sans attendre trente secondes", () => {
    const policy = new FluidPolicy(NEED);
    let [now, prepared, lead] = [0, "ready" as Prepared, 30];
    for (; prepared !== "none"; now += 0.5) if (policy.original({ now, leadS: lead, linkBps: 5e6, prepared, lightBps: LIGHT }) === "cancel") prepared = "none";
    const cancelledAt = now;
    let asked: FluidAction = "none";
    for (; asked === "none" && lead > 0; now += 0.5) {
      lead -= 0.4;
      asked = policy.original({ now, leadS: lead, linkBps: 5e6, prepared, lightBps: LIGHT });
      if (lead > 20) expect(asked).toBe("none");
    }
    expect(asked).toBe("prepare");
    expect(now - cancelledAt).toBeLessThan(20);
  });

  it("une montée prête se prend tant qu'il reste de l'avance, et se rend si la version qui joue peine déjà", () => {
    const at = (leadS: number, took: number[], prepared: Prepared = "ready") => started().light(playing({ raising: true, prepared, leadS, flow: flow(took) }));
    expect([at(14, [1, 1]), at(6, [1, 1]), at(14, [1, 1], "running"), at(14, [4, 4]), at(14, [4, 4], "running")]).toEqual(["switch", "none", "none", "cancel", "cancel"]);
  });

  it("avant d'avoir rien joué, 1,5 reste le plancher : moins si le segment à 1,5 ne passe pas, ou si le film s'arrête sur un lien trop lent", () => {
    const from = (targetBps: number | null, how: { proven?: boolean; starved?: boolean } = {}) =>
      firstLighter(0.5e6, NEED, targetBps === null ? null : { targetBps, tier: 1 }, how)?.targetBps ?? null;
    expect([from(null), from(4.5e6), from(4.5e6, { proven: true }), from(1.5e6)]).toEqual([1.5e6, 1.5e6, 1.5e6, null]);
    expect(from(1.5e6, { proven: true })).toBe(0.35e6);
    expect([from(null, { starved: true }), from(4.5e6, { starved: true }), from(1.5e6, { starved: true })]).toEqual([0.35e6, 0.35e6, 0.35e6]);
    expect(firstLighter(0.5e6, NEED, null, { starved: true })?.tier).toBe(1);
    expect([starving(4, 1e6), starving(5, 1e6), starving(1, 1.3e6), starving(0, null)]).toEqual([true, false, false, false]);
  });

  it("une réouverture qui n'a encore rien joué : préparée après huit secondes sur un lien faible ou muet, jamais sur un bon", () => {
    const asked = (linkBps: number | null, over: Partial<FluidTick> = {}) => {
      const policy = new FluidPolicy(NEED);
      for (let now = 0; now < 30; now += 0.5) if (policy.original({ now, leadS: 0, linkBps, lowBps: linkBps, prepared: "none", lightBps: null, ...over }) === "prepare") return now;
      return null;
    };
    expect([asked(0.3e6), asked(null)]).toEqual([8, 8]);
    expect([asked(60e6), asked(null, { idle: true })]).toEqual([null, null]);
  });

  it("un segment dont rien n'arrive borne le lien : entre quatre et six secondes selon son poids", () => {
    expect([0.35e6, 1.5e6, 2e6, 12e6].map((bps) => unseenLimitS(bps * 3))).toEqual([4, 4, 5, 6]);
    expect([unseenBps(6e6, 5), unseenBps(36e6, 6)]).toEqual([1.2e6, 3e6]);
  });

  it("rien ne se reçoit depuis trois secondes, avant même que l'avance soit installée : la version prête se prend", () => {
    const run = (quiet: boolean) => {
      const policy = new FluidPolicy(NEED);
      return Array.from({ length: 12 }, (_, i) => policy.original({ now: i / 2, leadS: 6 - i / 2, linkBps: 60e6, lowBps: 60e6, quiet, prepared: "ready", lightBps: LIGHT }));
    };
    expect(run(true)).toContain("switch");
    expect(new Set(run(false))).toEqual(new Set(["none"]));
  });

  it("une préparation perdue sur une panne, le film arrêté, se redemande tout de suite", () => {
    const again = (restS?: number) => {
      const policy = new FluidPolicy(NEED);
      policy.prepareFailed(0, restS);
      return Array.from({ length: 40 }, (_, now) => policy.original({ now, leadS: 0, linkBps: 0.5e6, prepared: "none", lightBps: null })).indexOf("prepare");
    };
    expect(again(REST_WHEN_STOPPED_S)).toBe(3);
    // Un film arrêté dont rien n'a été perdu : l'hôte décide (`urgent`), pas cette règle.
    expect(again()).toBe(-1);
  });
});

it("le son demandé garde le codec du tampon, et n'est dit copié que s'il l'est", () => {
  expect(soundAsked({ mime: 'audio/mp4; codecs="ec-3"', copied: true })).toEqual({ codec: "eac3", copied: true });
  expect(soundAsked({ mime: 'audio/mp4; codecs="ac-3"', copied: true })).toEqual({ codec: "ac3", copied: true });
  expect(soundAsked({ mime: 'audio/mp4; codecs="mp4a.40.2"', copied: false })).toEqual({ codec: "aac", copied: false });
  expect(soundAsked({ mime: null, copied: true })).toBeNull();
});

/** Segments de 3 s ; l'original a une image clé toutes les 5 s et rend 5 s par morceau. */
function reader() {
  const delay = 0.08;
  let [at, start] = [0, 0];
  const asked: number[] = [];
  const original = {
    seekable: true,
    seekTo: (s: number) => void (at = Math.floor(s / 5) * 5),
    nextSegment: async () => {
      start = at;
      at += 5;
      return { video: [new Uint8Array(100)], audio: null, subtitles: [], endSeconds: at };
    },
    diagnostics: () => ({ segmentStartSeconds: start, presentationDelaySeconds: delay }),
    settleDelay: () => {},
    keyframeAfter: (s: number) => (Math.floor(s / 5) + 1) * 5,
    keyframeAtOrBefore: (s: number) => Math.floor(s / 5) * 5,
    abandonReads: () => {},
    stopAhead: false,
    stoppedShort: false,
  };
  const segments = Array.from({ length: 100 }, (_, i) => ({ at: i * 3, duration: 3 }));
  const session = {
    segments,
    video: { mime: "video/mp4", timescale: 1000 },
    audio: null,
    init: () => new Uint8Array(1),
    warm: (i: number) => void asked.push(i),
    abandon: () => {},
    chunk: async (i: number) => ({ bytes: new Uint8Array([i]), start: i * 3 + delay, end: i * 3 + 3 + delay }),
  };
  const dual = new DualReader(original as unknown as Remuxer, { audioInit: null, videoInit: new Uint8Array() } as unknown as RemuxPlan);
  return { dual, session: session as unknown as LightSession, asked };
}

describe("un lecteur, deux sources (DualReader)", () => {
  it("se raccorde au dernier segment qui commence dans l'avance, et refuse s'il est trop près de la tête", async () => {
    const { dual, session } = reader();
    expect(dual.joinIndex(session, { head: 20, image: 31, sound: 31 })).toBe(10);
    expect(dual.joinIndex(session, { head: 29, image: 31, sound: 31 })).toBeNull();
    expect(dual.toLight(session, { head: 20, image: 31, sound: 31 })?.at).toBe(30);
    expect(dual.active).toBe("light");
    expect((await dual.nextSegment())?.video[0]).toEqual(new Uint8Array([10]));
    expect((await dual.nextSegment())?.video[0]).toEqual(new Uint8Array([11]));
  });

  it("un saut pendant une version allégée reste dedans, et le segment d'avant n'avance plus rien", async () => {
    const { dual, session } = reader();
    dual.toLight(session, { head: 20, image: 31, sound: null });
    const late = dual.nextSegment();
    dual.seekTo(100);
    await expect(late).rejects.toBeInstanceOf(ReadAbandoned);
    expect((await dual.nextSegment())?.video[0]).toEqual(new Uint8Array([33]));
    expect(dual.keyframeAtOrBefore(100)).toBe(99);
  });

  it("l'élagage épargne l'image clé de la source qui a rempli chaque instant", () => {
    const { dual, session } = reader();
    dual.toLight(session, { head: 20, image: 31, sound: null });
    expect(dual.keyframeAtOrBefore(28)).toBe(25);
    expect(dual.keyframeAtOrBefore(35)).toBe(33);
  });

  it("dit quelle version est à l'écran, pas celle qui se charge : le raccord précède l'image de plusieurs secondes", async () => {
    const { dual, session } = reader();
    dual.toLight(session, { head: 20, image: 31, sound: null });
    expect(dual.active).toBe("light");
    expect(dual.sessionAt(20)).toBeNull();
    expect(dual.sessionAt(30)).toBe(session);
    const lower = { ...session } as LightSession;
    dual.toLight(lower, { head: 31, image: 40, sound: null });
    expect(dual.sessionAt(34)).toBe(session);
    expect(dual.sessionAt(39)).toBe(lower);
    await dual.stage(41, (seconds) => seconds >= 8);
    // Le banc n'a pas d'en-tête à rendre ; la source, elle, a déjà changé.
    expect(() => dual.toOriginal({ head: 40, image: 48, sound: null })).toThrow("en-tête");
    expect(dual.active).toBe("original");
    expect(dual.sessionAt(41)).toBe(lower);
    expect(dual.sessionAt(46)).toBeNull();
  });

  it("l'original préparé à côté ne se rejoint que lorsqu'il tombe dans l'avance ; un saut l'efface", async () => {
    const { dual, session } = reader();
    dual.toLight(session, { head: 20, image: 31, sound: null });
    expect(await dual.stage(37, (seconds) => seconds >= 8)).toBe(true);
    expect(dual.stagedAt).toBe(40);
    expect(dual.originalFits({ head: 33, image: 36, sound: null })).toBe(false);
    expect(dual.originalFits({ head: 33, image: 48, sound: null })).toBe(true);
    expect(dual.originalFits({ head: 41, image: 48, sound: null })).toBe(false);
    dual.seekTo(200);
    expect(dual.stagedAt).toBeNull();
    expect(dual.active).toBe("light");
  });
});
