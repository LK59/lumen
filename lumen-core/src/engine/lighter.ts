/** La version allégée à demander au serveur quand le lien ne porte plus l'original (repris de Laterna, `slowLinkPolicy.ts`). */

/**
 * Le plus bas palier d'une première bascule : 1,5 Mb/s. En dessous, on n'arrive que par une descente prouvée (`LOW_STEPS_BPS`) :
 * un creux du lien ne mène pas au 240p.
 */
export const LIGHTER_FLOOR_BPS = 1_500_000;

/** Les paliers fixes des liens très faibles, image et son compris : 720p, 480p, 360p, 240p. Au-dessus, le débit reste libre. */
export const LOW_STEPS_BPS = [LIGHTER_FLOOR_BPS, 1_000_000, 600_000, 350_000] as const;
export const LOWEST_STEP_BPS = LOW_STEPS_BPS[LOW_STEPS_BPS.length - 1];
/**
 * La part du débit mesuré qu'un palier fixe peut prendre. La moitié laisserait trop d'image sur un lien déjà faible ; le pire
 * segment pèse 1,34 fois la moyenne, que l'avance absorbe. À 0,75, un lien de 0,8 tombait en 240p au moindre écart.
 */
export const LOW_STEP_SHARE = 0.8;

/**
 * Le débit du son d'un palier sous 1,5 Mb/s, en stéréo **AAC** — `null` au-dessus : le serveur choisit. Jamais d'AC-3 : ré-encodé
 * en stéréo par Jellyfin, il sort 6 dB plus fort et sature, là où l'AAC reste à 0,4-1,7 dB de l'original (six films, 28/12/2026).
 */
export function lighterAudioBps(targetBps: number): number | null {
  if (targetBps >= LIGHTER_FLOOR_BPS) return null;
  return targetBps >= 1_000_000 ? 128_000 : targetBps >= 600_000 ? 96_000 : 64_000;
}

/** Le débit d'un palier pour un relevé, en Mb/s : 0,35 ne s'y écrit pas 0,4. */
export function stepMbps(targetBps: number): number {
  return targetBps < LIGHTER_FLOOR_BPS ? Math.round(targetBps / 1e4) / 100 : Math.round(targetBps / 1e5) / 10;
}

/** Un palier : le débit demandé, et son rang (1 = le premier). */
export interface LighterStep {
  targetBps: number;
  tier: number;
}

/** Ce que la bascule dit de ses choix, à qui veut le garder. */
export interface FluidLog {
  note(text: string): void;
}

/**
 * Le palier suivant — ou `null` quand il n'y en a plus. Le premier vaut la moitié du débit mesuré, jamais moins de 1,5 Mb/s : un
 * tampon qui se remplit tout juste au rythme de la lecture ne se remplit jamais.
 *
 * Les suivants : la moitié du plus bas du précédent et du mesuré tant que cela fait 1,5 Mb/s ; en dessous, le plus haut palier
 * fixe sous le précédent et sous 80 % du débit mesuré, sinon le plus bas. Toujours sous le besoin du fichier, sinon il
 * n'allégerait rien.
 */
export function nextLighter(measuredBps: number | null | undefined, needBps: number | null | undefined, previous?: LighterStep | null): LighterStep | null {
  const measured = typeof measuredBps === "number" && Number.isFinite(measuredBps) && measuredBps > 0 ? measuredBps : null;
  let target: number;
  if (previous) {
    if (previous.targetBps <= LOWEST_STEP_BPS) return null;
    const half = Math.min(previous.targetBps, measured ?? Infinity) / 2;
    target =
      half >= LIGHTER_FLOOR_BPS
        ? half
        : (LOW_STEPS_BPS.find((step) => step < previous.targetBps && (measured === null || step <= measured * LOW_STEP_SHARE)) ?? LOWEST_STEP_BPS);
  } else {
    target = Math.max(LIGHTER_FLOOR_BPS, measured !== null ? measured / 2 : 0);
  }
  if (target >= LIGHTER_FLOOR_BPS) target = Math.round(target / 100_000) * 100_000;
  if (typeof needBps === "number" && Number.isFinite(needBps) && needBps > 0 && target >= needBps) return null;
  return { targetBps: target, tier: (previous?.tier ?? 0) + 1 };
}

/** Un palier de plus doit se voir : sous ce rapport, le passage coûterait plus que l'image n'y gagne. */
export const HEAVIER_GAIN = 1.5;
/** Une version allégée ne dépasse pas cette part du besoin : au-delà, c'est l'original qu'il faut essayer. */
export const HEAVIER_NEED_SHARE = 0.7;

/**
 * Le palier de montée, quand le lien porte nettement mieux que `current` — ou `null`.
 *
 * Mêmes marges qu'à la descente : la moitié du débit mesuré tant que cela fait 1,5 Mbit/s, sinon le plus haut palier fixe sous
 * 80 %. `measuredBps` doit être soutenu (la médiane de plusieurs segments), pas une rafale. Quand essayer
 * l'original plutôt que monter, c'est à `FluidPolicy` de le dire.
 */
export function nextHeavier(measuredBps: number | null | undefined, needBps: number | null | undefined, current: LighterStep | null | undefined): LighterStep | null {
  if (!current || typeof measuredBps !== "number" || !Number.isFinite(measuredBps) || measuredBps <= 0) return null;
  const cap = typeof needBps === "number" && Number.isFinite(needBps) && needBps > 0 ? needBps * HEAVIER_NEED_SHARE : Infinity;
  const half = Math.floor(Math.min(measuredBps / 2, cap) / 100_000) * 100_000;
  const target = half >= LIGHTER_FLOOR_BPS ? half : LOW_STEPS_BPS.find((step) => step <= measuredBps * LOW_STEP_SHARE && step <= cap);
  if (target === undefined || target < current.targetBps * HEAVIER_GAIN) return null;
  return { targetBps: target, tier: Math.max(1, current.tier - 1) };
}

/** « 4.2 », « 0.35 » : un débit lisible au journal. */
export function mbps(bps: number | null | undefined): string {
  if (typeof bps !== "number" || !Number.isFinite(bps)) return "?";
  const value = bps / 1e6;
  return value < 1 ? value.toFixed(2) : value < 10 ? value.toFixed(1) : String(Math.round(value));
}

/**
 * La largeur demandée, en H.264 : sous 6 Mb/s, une image en 720p se voit mieux qu'un 1080p trop comprimé ; sous 1,5, 480p à
 * 1 Mb/s, 360p à 600 kb/s, 240p en dessous.
 */
export function lighterMaxWidth(targetBps: number): number {
  if (targetBps < LIGHTER_FLOOR_BPS) return targetBps >= 1_000_000 ? 854 : targetBps >= 600_000 ? 640 : 426;
  return targetBps < 6_000_000 ? 1280 : 1920;
}
