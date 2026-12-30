// Les icônes de l'élément : tracés de Lucide (licence ISC, voir THIRD-PARTY-NOTICES.md), grille 24, trait 2.
//
// Trait 2 et non 1,75 : à 1,75 et 20 px, les pilules de verre paraissaient vides sur une image claire (relevé dans Laterna). Écrites en
// ligne plutôt que chargées : l'élément n'a aucune dépendance et doit s'afficher dès son premier rendu, hors ligne compris.

/*! Icons from Lucide (https://lucide.dev), ISC License, Copyright (c) Lucide Icons and Contributors; some derived from Feather, MIT License, Copyright (c) 2013-present Cole Bemis. */

const svg = (body: string, extra = "") =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"${extra}>${body}</svg>`;

const SPEAKER = '<path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z"/>';

export const ICONS = {
  play: svg('<path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/>', ' class="filled"'),
  pause: svg('<rect x="14" y="3" width="5" height="18" rx="1"/><rect x="5" y="3" width="5" height="18" rx="1"/>', ' class="filled"'),
  /** La flèche seule : elle tourne autour du nombre, qui reste immobile (voir `skip`). */
  back: '<path class="arrow" d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path class="arrow" d="M3 3v5h5"/>',
  forward: '<path class="arrow" d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path class="arrow" d="M21 3v5h-5"/>',
  audio: svg('<path d="M2 10v3"/><path d="M6 6v11"/><path d="M10 3v18"/><path d="M14 8v7"/><path d="M18 5v13"/><path d="M22 10v3"/>'),
  captions: svg('<rect width="18" height="14" x="3" y="5" rx="2" ry="2"/><path d="M7 15h4M15 15h2M7 11h2M13 11h4"/>'),
  more: svg('<circle cx="12" cy="12" r="1"/><circle cx="12" cy="5" r="1"/><circle cx="12" cy="19" r="1"/>'),
  maximize: svg('<path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/>'),
  minimize: svg('<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>'),
  pip: svg('<path d="M21 9V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v10c0 1.1.9 2 2 2h4"/><rect width="10" height="7" x="12" y="13" rx="2"/>'),
  volume: svg(`${SPEAKER}<path d="M16 9a5 5 0 0 1 0 6"/><path d="M19.364 18.364a9 9 0 0 0 0-12.728"/>`, ' class="on"'),
  muted: svg(`${SPEAKER}<line x1="22" x2="16" y1="9" y2="15"/><line x1="16" x2="22" y1="9" y2="15"/>`, ' class="off"'),
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  people: svg('<path d="M18 21a8 8 0 0 0-16 0"/><circle cx="10" cy="8" r="5"/><path d="M22 20c0-3.37-2-6.5-4-8a5 5 0 0 0-.45-8.3"/>'),
  check: svg('<path d="M20 6 9 17l-5-5"/>', ' class="check"'),
  arrowLeft: svg('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>'),
  chevronRight: svg('<path d="m9 18 6-6-6-6"/>'),
  speech: svg('<path d="M8.8 20v-4.1l1.9.2a2.3 2.3 0 0 0 2.164-2.1V8.3A5.37 5.37 0 0 0 2 8.25c0 2.8.656 3.054 1 4.55a5.77 5.77 0 0 1 .029 2.758L2 20"/><path d="M19.8 17.8a7.5 7.5 0 0 0 .003-10.603"/><path d="M17 15a3.5 3.5 0 0 0-.025-4.975"/>'),
  gauge: svg('<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>'),
  type: svg('<path d="M12 4v16"/><path d="M4 7V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v2"/><path d="M9 20h6"/>'),
  loader: svg('<path d="M21 12a9 9 0 1 1-6.219-8.56"/>'),
  alert: svg('<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>'),
} as const;

/** Les boutons ±N : la flèche de Lucide et le nombre dessiné dans le même repère, pour qu'il reste centré à toute taille. */
export function skipIcon(direction: "back" | "forward", seconds: number): string {
  return svg(
    `<g class="spin">${ICONS[direction]}</g><text x="12" y="15.3" text-anchor="middle" font-size="9.6" font-weight="700" letter-spacing="-0.3" fill="currentColor" stroke="none">${seconds}</text>`
  );
}
