// Le verre qui répond au doigt : la pilule gonfle à l'appui, s'étire vers le doigt qui glisse, et revient sur un ressort (30/12/2026).
//
// Le geste de Laterna, réécrit : ce qu'on y observe, pas son code. Trois règles en viennent, chacune pour un défaut vu :
// - **le clic natif n'est jamais remplacé** quand il tombe juste : `play()`, le plein écran et l'image dans l'image exigent un geste
//   du spectateur, qu'un clic synthétique ne porte pas ;
// - **le ressort est joué par le compositeur** (`element.animate` sur des images clés précalculées) : aucun calcul par image sur le
//   fil principal, qui nourrit déjà le moteur ;
// - **rien ne bouge en mouvement réduit** : le bouton s'allume et le clic part, c'est tout.

export interface Spring {
  /** Durée d'une oscillation, en secondes. */
  response: number;
  /** 1 : sans rebond ; en dessous, un dépassement. */
  damping: number;
}

export const GESTURE_SPRING: Spring = { response: 0.45, damping: 0.8 };
export const MENU_SPRING: Spring = { response: 0.34, damping: 0.72 };

/**
 * Les positions successives d'un ressort de 0 à 1, à 60 images par seconde, intégrées au 1/120 s. S'arrête quand il est posé (moins
 * de 0,1 % de l'écart, vitesse sous 1 %) ou à 2,5 s. `velocity` : la vitesse de départ, en écarts par seconde.
 */
export function springFrames({ response, damping }: Spring, velocity = 0): number[] {
  const k = (2 * Math.PI / response) ** 2;
  const c = (4 * Math.PI * damping) / response;
  let x = 0;
  let v = velocity;
  const frames = [0];
  const dt = 1 / 120;
  for (let step = 1; step <= 300; step++) {
    v += (k * (1 - x) - c * v) * dt;
    x += v * dt;
    if (step % 2 === 0) frames.push(x);
    if (Math.abs(1 - x) < 0.001 && Math.abs(v) < 0.01) break;
  }
  frames[frames.length - 1] = 1;
  return frames;
}

export const reducedMotion = (): boolean => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

const EASE_PRESS = "cubic-bezier(0.2, 0.9, 0.3, 1.25)";
/** Le doigt peut s'éloigner jusque-là du verre sans annuler. */
const KEEP_PX = 24;

interface Pull {
  dx: number;
  dy: number;
  long: number;
  angle: number;
}

/** Le tirage du doigt : ce qui dépasse des demi-ronds des bouts d'une pilule (glisser d'un bouton à l'autre ne tire pas). */
function pull(rect: DOMRect, x: number, y: number, strength: number, onlyOutside: boolean): Pull {
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const half = Math.max(0, (rect.width - rect.height) / 2);
  let px = x - cx;
  const py = y - cy;
  px = Math.sign(px) * Math.max(0, Math.abs(px) - half);
  let r = Math.hypot(px, py);
  if (onlyOutside) {
    const outX = Math.max(0, Math.abs(x - cx) - rect.width / 2);
    const outY = Math.max(0, Math.abs(y - cy) - rect.height / 2);
    r = Math.hypot(outX, outY);
  }
  if (r < 0.5) return { dx: 0, dy: 0, long: 1, angle: 0 };
  const shift = 12 * strength * (1 - Math.exp(-r / 60));
  const stretch = 14 * strength * (1 - Math.exp(-r / 80));
  const angle = Math.atan2(py, px);
  const size = Math.max(rect.width, rect.height);
  return { dx: Math.cos(angle) * shift, dy: Math.sin(angle) * shift, long: 1 + stretch / size, angle };
}

const shape = (p: Pull, swell: number) => {
  const squeeze = 1 / Math.sqrt(p.long);
  return `translate(${p.dx.toFixed(2)}px, ${p.dy.toFixed(2)}px) rotate(${p.angle}rad) scale(${(p.long * swell).toFixed(4)}, ${(squeeze * swell).toFixed(4)}) rotate(${-p.angle}rad)`;
};

/**
 * Pose le geste sur toute surface `[data-liquid]` de `root` (délégation : une écoute pour tout l'élément). Le bouton visé reçoit
 * `data-lit` le temps de l'appui. `data-liquid="menu"` : ni gonflement, étiré seulement quand le doigt sort de ses bords.
 */
export function attachLiquid(root: ShadowRoot | HTMLElement, signal: AbortSignal): void {
  root.addEventListener(
    "pointerdown",
    (event) => {
      const e = event as PointerEvent;
      if (e.button !== 0) return;
      const target = e.target as Element | null;
      const surface = target?.closest<HTMLElement>("[data-liquid]");
      if (!surface) return;
      const lit = target?.closest<HTMLElement>("button, [role=slider]");
      lit?.setAttribute("data-lit", "");
      const menu = surface.dataset.liquid === "menu";
      const still = reducedMotion();
      const rect = surface.getBoundingClientRect();
      const swell = menu || still ? 1 : Math.min(1.12, 1 + 10 / Math.max(rect.width, rect.height));
      const strength = menu ? 0.6 : 1;
      let last: Pull = { dx: 0, dy: 0, long: 1, angle: 0 };
      let lastX = e.clientX;
      let lastY = e.clientY;
      let lastT = e.timeStamp;
      let vx = 0;
      let vy = 0;
      surface.getAnimations().forEach((a) => a.cancel());
      surface.style.willChange = "transform";
      if (!still && swell !== 1) surface.animate([{ transform: "none" }, { transform: shape(last, swell) }], { duration: 130, easing: EASE_PRESS, fill: "forwards" });

      const move = (m: PointerEvent) => {
        if (m.pointerId !== e.pointerId || still) return;
        const dt = Math.max(1, m.timeStamp - lastT);
        vx = (m.clientX - lastX) / dt;
        vy = (m.clientY - lastY) / dt;
        lastX = m.clientX;
        lastY = m.clientY;
        lastT = m.timeStamp;
        last = pull(rect, m.clientX, m.clientY, strength, menu);
        surface.getAnimations().forEach((a) => a.cancel());
        surface.style.transform = shape(last, swell);
        const outside = m.clientX < rect.left - KEEP_PX || m.clientX > rect.right + KEEP_PX || m.clientY < rect.top - KEEP_PX || m.clientY > rect.bottom + KEEP_PX;
        if (outside) lit?.removeAttribute("data-lit");
      };
      const end = (u: PointerEvent) => {
        if (u.pointerId !== e.pointerId) return;
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", end);
        window.removeEventListener("pointercancel", end);
        lit?.removeAttribute("data-lit");
        const from = surface.style.transform || shape(last, swell);
        surface.style.transform = "";
        if (still) {
          surface.style.willChange = "";
          return;
        }
        // Le retour part avec la vitesse du doigt, bornée : un geste vif rebondit de l'autre côté, un geste lent se pose.
        const speed = Math.min(12, Math.hypot(vx, vy) * 4);
        const frames = springFrames(GESTURE_SPRING, speed);
        const keyframes = frames.map((t) => {
          const p: Pull = { dx: last.dx * (1 - t), dy: last.dy * (1 - t), long: 1 + (last.long - 1) * (1 - t), angle: last.angle };
          return { transform: shape(p, 1 + (swell - 1) * (1 - t)) };
        });
        keyframes[0] = { transform: from };
        const anim = surface.animate(keyframes, { duration: (frames.length - 1) * (1000 / 60), easing: "linear" });
        anim.onfinish = () => (surface.style.willChange = "");
      };
      window.addEventListener("pointermove", move, { signal });
      window.addEventListener("pointerup", end, { signal });
      window.addEventListener("pointercancel", end, { signal });
    },
    { signal }
  );
}
