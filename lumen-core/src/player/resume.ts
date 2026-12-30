// La reprise : où le spectateur en était, gardé sur l'appareil (30/12/2026).
//
// Par défaut dans `localStorage`, qui peut manquer (navigation privée de Safari, page dans un cadre sans accès) : alors rien n'est gardé
// et rien n'échoue. Un hôte qui garde la position ailleurs (son serveur) donne son `ResumeStore`.

export interface ResumeStore {
  get(key: string): number | null;
  set(key: string, seconds: number): void;
  delete(key: string): void;
}

const PREFIX = "lumen:resume:";
/** Au-delà, assez peu de film reste pour que la reprise soit une gêne : le générique, le plus souvent. */
export const RESUME_FORGET_RATIO = 0.95;
/** En deçà, recommencer au début est ce qu'on attend. */
export const RESUME_MIN_SECONDS = 10;

export const localResume: ResumeStore = {
  get(key) {
    try {
      const raw = globalThis.localStorage?.getItem(PREFIX + key);
      const seconds = raw === null || raw === undefined ? NaN : Number(raw);
      return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
    } catch {
      return null;
    }
  },
  set(key, seconds) {
    try {
      globalThis.localStorage?.setItem(PREFIX + key, String(Math.floor(seconds)));
    } catch {
      /* plein, ou interdit : la reprise n'est qu'un confort */
    }
  },
  delete(key) {
    try {
      globalThis.localStorage?.removeItem(PREFIX + key);
    } catch {
      /* idem */
    }
  },
};

/** Ce que la reprise doit faire de cette position : la garder, l'oublier (presque fini, ou à peine commencé). */
export function resumeDecision(seconds: number, duration: number): "keep" | "forget" {
  if (!Number.isFinite(seconds) || seconds < RESUME_MIN_SECONDS) return "forget";
  if (Number.isFinite(duration) && duration > 0 && seconds >= duration * RESUME_FORGET_RATIO) return "forget";
  return "keep";
}

/** Petits réglages du spectateur gardés d'un film à l'autre (volume, voix claire) ; même tolérance que la reprise. */
export function readSetting(name: string): string | null {
  try {
    return globalThis.localStorage?.getItem(`lumen:${name}`) ?? null;
  } catch {
    return null;
  }
}

export function writeSetting(name: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(`lumen:${name}`, value);
  } catch {
    /* sans effet */
  }
}
