// La feuille de style de `<lumen-player>`, posée dans son shadow DOM (30/12/2026).
//
// Le dessin est celui du lecteur de Laterna, relevé valeur par valeur et réécrit ici. Ce qui n'est pas évident et vient d'un défaut vu :
// - **le fondu est porté par chaque pilule, jamais par leur conteneur** : un parent à opacité inférieure à 1 isole le `backdrop-filter`,
//   et le verre n'a plus rien à flouter ;
// - **le flou est retiré une fois les commandes cachées** (après le fondu) : sinon il est recalculé à chaque image de la vidéo ;
// - **pas d'ombre floue sur une grande surface** : les menus ont une ombre courte (une ombre de 24 px coûtait 6 ms par image) ;
// - **les tailles suivent le cadre, pas la fenêtre** (`container-type`) : l'élément est posé dans une page, rarement en plein écran.
// Tout ce qui se règle de l'extérieur passe par les variables `--lumen-*` ; les autres valeurs sont le dessin.

export const STYLES = /* css */ `
:host {
  --_accent: var(--lumen-accent, #fff);
  --_text: var(--lumen-text, #fff);
  --_dim: var(--lumen-text-dim, rgb(255 255 255 / .7));
  --_faint: rgb(255 255 255 / .5);
  --_glass: var(--lumen-glass, linear-gradient(160deg, rgb(255 255 255 / .20), rgb(255 255 255 / .04) 45%, rgb(255 255 255 / .09)), rgb(18 18 22 / .32));
  --_blur: var(--lumen-glass-blur, blur(20px) saturate(1.6));
  --_edge: inset 0 1px 1px rgb(255 255 255 / .45), inset 0 -1px 1px rgb(255 255 255 / .10), inset 0 0 0 1px var(--lumen-glass-border, rgb(255 255 255 / .14));
  --_lit: inset 0 0 0 999px rgb(255 255 255 / .14);
  --_out: cubic-bezier(0.22, 1, 0.36, 1);
  --_gutter: 16px;
  --_safe-l: env(safe-area-inset-left, 0px);
  --_safe-r: env(safe-area-inset-right, 0px);
  --_bottom-edge: max(1.5rem, calc(env(safe-area-inset-bottom, 0px) + .5rem));
  --_btn: 40px;
  --_solo: 48px;
  --_sub-scale: 1;
  --_lift: 0px;
  display: block;
  position: relative;
  aspect-ratio: 16 / 9;
  background: var(--lumen-backdrop, #000);
  color: var(--_text);
  font-family: var(--lumen-font, "Inter", system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", sans-serif);
  font-size: 14px;
  line-height: 1.4;
  overflow: hidden;
  container-type: size;
  container-name: lumen;
  -webkit-tap-highlight-color: transparent;
  user-select: none;
  -webkit-user-select: none;
  isolation: isolate;
}
:host([hidden]) { display: none; }
:host(:fullscreen) { aspect-ratio: auto; width: 100%; height: 100%; }
* { box-sizing: border-box; }
button { font: inherit; color: inherit; background: none; border: 0; padding: 0; margin: 0; cursor: pointer; -webkit-tap-highlight-color: transparent; }
svg { display: block; width: 22px; height: 22px; filter: drop-shadow(0 1px 1.5px rgb(0 0 0 / .35)); }
svg.filled { fill: currentColor; stroke-width: 0; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

@container lumen (min-width: 640px) { .controls { --_gutter: 24px; } }
@container lumen (min-width: 1024px) { .controls { --_gutter: 32px; } }
@media (pointer: coarse) { :host { --_btn: 44px; --_solo: 52px; } }

/* --- image ------------------------------------------------------------------------------------- */
.stage { position: absolute; inset: 0; }
video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; display: block; background: transparent; }
video::-webkit-media-controls { display: none !important; }

/* --- sous-titres texte -------------------------------------------------------------------------- */
.subs { position: absolute; inset: 0; z-index: 1; pointer-events: none; }
/* Une replique posee en haut, entre les boutons, passait sous le degrade du haut des commandes et paraissait grise :
   elle monte au-dessus d'elles (elle ne recouvre aucun bouton, layout() l'a placee a cote ; un menu ouvert l'efface). */
.subs:has(> .line.flip) { z-index: 3; }
.line {
  position: absolute; left: 0; right: 0; padding: 0 32px; display: flex; justify-content: center; text-align: center;
  bottom: calc(max(12px, 6.5cqh) + env(safe-area-inset-bottom, 0px));
  transform: translateY(calc(-1 * var(--_lift)));
  transition: transform 200ms var(--_out);
}
.line.top { bottom: auto; top: max(12px, 6.5cqh); transform: translateY(var(--_lift-top, 0px)); }
.line[hidden] { display: none; }
.line p {
  margin: 0; max-width: 56rem; white-space: pre-line;
  font-family: var(--lumen-subtitle-font, var(--lumen-font, "Outfit", "Inter", system-ui, sans-serif));
  font-weight: 500; letter-spacing: -0.02em; line-height: 1.375;
  color: var(--lumen-subtitle-color, #fff);
  text-shadow: var(--lumen-subtitle-shadow, 0 2px 6px rgb(0 0 0 / .9), 0 0 2px rgb(0 0 0 / 1));
  /* Jamais sous 12 px, même au plus petit réglage dans un petit cadre (8 px auparavant : 358 × 201 à 75 % donnait 9 px). */
  font-size: clamp(max(12px, calc(9.75px * var(--_sub-scale))), min(calc(var(--_sub-scale) * (6.45px + 2.8275cqh)), calc(var(--_sub-scale) * (7.35px + 1.71cqw))), calc(48px * var(--_sub-scale)));
  /* Réduite seulement quand elle ne tient pas entre les commandes du bas et le trio (voir layout()) ; la ligne du haut jamais. */
  transform: scale(var(--_fit, 1)); transform-origin: 50% 100%; transition: transform 200ms var(--_out);
}
.line.top p { transform: none; }
/* Pas de place sous le trio, commandes affichées : la réplique passe en haut le temps qu'elles restent (voir layout()). */
.line.flip { bottom: auto; top: max(12px, 6.5cqh); transform: translateY(var(--_lift-top, 0px)); }
.line.flip p { transform-origin: 50% 0; }
/* Ni sous le trio ni en haut à 12 px au moins, commandes affichées : cachée le temps qu'elles restent (voir layout()). */
.line { transition: transform 200ms var(--_out), opacity 200ms ease-out; }
.line.veiled { opacity: 0; }

/* --- le calque des commandes -------------------------------------------------------------------- */
.controls { position: absolute; inset: 0; z-index: 2; }
.controls.over { display: none; }
.controls.hidden.playing { cursor: none; }
.chrome { position: absolute; inset: 0; pointer-events: none; }
.chrome > * { pointer-events: auto; }
.controls.hidden .chrome > * { pointer-events: none; }
.grad { position: absolute; left: 0; right: 0; pointer-events: none !important; }
.grad.top { top: 0; height: 140px; background: linear-gradient(to bottom, rgb(0 0 0 / .55), transparent); }
.grad.bottom { bottom: 0; height: 180px; background: linear-gradient(to top, rgb(0 0 0 / .6), rgb(0 0 0 / .25) 50%, transparent); }
@container lumen (min-width: 1024px) { .grad.top { height: 180px; } .grad.bottom { height: 240px; } }

/* Le fondu : sur chaque élément, jamais sur le conteneur ; le flou part après lui. */
.fade { transition: opacity 300ms ease-out, backdrop-filter 0s, -webkit-backdrop-filter 0s; }
.controls.hidden .fade { opacity: 0; }
.controls.hidden .glass { backdrop-filter: none; -webkit-backdrop-filter: none; transition: opacity 300ms ease-out, backdrop-filter 0s 300ms, -webkit-backdrop-filter 0s 300ms; }

.row-x { padding-left: calc(var(--_gutter) + var(--_safe-l)); padding-right: calc(var(--_gutter) + var(--_safe-r)); }
.top {
  position: absolute; top: 0; left: 0; right: 0; display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding-top: max(1rem, calc(env(safe-area-inset-top, 0px) + 1rem)); padding-bottom: 16px;
  transition: translate 260ms var(--_out);
}
.top .left { display: flex; align-items: center; gap: 16px; }
.controls.hidden .top { translate: 0 -4px; }
.bottom {
  position: absolute; bottom: 0; left: 0; right: 0; display: flex; flex-direction: column; gap: 12px;
  padding-top: 16px; padding-bottom: var(--_bottom-edge);
  transition: translate 260ms var(--_out);
}
.controls.hidden .bottom { translate: 0 4px; }
.bottom .line1 { display: flex; align-items: flex-end; gap: 12px; }
/* À droite même sans titre (le titre caché ne la pousse plus) : le menu, ancré sur son coin droit, débordait du cadre à gauche. */
.bottom .line1 .actions { margin-left: auto; }
.title {
  flex: 1; min-width: 0; padding-bottom: 2px; margin: 0;
  font-size: clamp(20px, 2.4cqw, 30px); font-weight: 600; letter-spacing: -0.01em; line-height: 1.2;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  text-shadow: 0 1px 2px rgb(0 0 0 / .35), 0 0 12px rgb(0 0 0 / .25);
}

/* --- le verre ----------------------------------------------------------------------------------- */
.glass {
  background: var(--_glass);
  backdrop-filter: var(--_blur); -webkit-backdrop-filter: var(--_blur);
  box-shadow: var(--_edge), 0 8px 24px rgb(0 0 0 / .28);
}
.pill { display: inline-flex; align-items: center; gap: 4px; padding: 4px; border-radius: 999px; position: relative; touch-action: none; }
/* La prise élargie de 12 px du geste liquide, sous le contenu (z-index: -1, dans le contexte que crée le verre) : au-dessus, elle
   recouvrait les lignes des menus et le curseur du volume, qu'aucune vraie souris n'atteignait plus (un clic de script, lui, ne
   passe pas par le test d'impact, d'où un défaut resté invisible aux premières captures). */
[data-liquid]::before { content: ""; position: absolute; inset: -12px; border-radius: inherit; z-index: -1; }
.pill .btn, .solo {
  position: relative; display: inline-grid; place-items: center; width: var(--_btn); height: var(--_btn); border-radius: 999px;
  color: rgb(255 255 255 / .92); transition: background-color 150ms ease-out;
}
.solo { width: var(--_solo); height: var(--_solo); border-radius: 999px; }
.solo svg { width: 24px; height: 24px; }
@media (hover: hover) { .pill .btn:hover { background: rgb(255 255 255 / .10); } }
.pill .btn[aria-expanded="true"] { background: rgb(255 255 255 / .18); }
.pill .btn[data-lit] { background: rgb(255 255 255 / .16); }
.solo[data-lit], .center .glass[data-lit] { box-shadow: var(--_edge), var(--_lit), 0 8px 24px rgb(0 0 0 / .28); }
/* Un réglage actif (sous-titres affichés, image dans l'image) : un point sous l'icône, pas un fond. */
.btn[data-active]::after { content: ""; position: absolute; left: 50%; bottom: 5px; width: 4px; height: 4px; margin-left: -2px; border-radius: 50%; background: rgb(255 255 255 / .95); }
@media (prefers-reduced-motion: reduce) { .pill .btn:active, .solo:active, .center button:active { transform: scale(.94); } }
button:focus-visible, [role="slider"]:focus-visible, [tabindex]:focus-visible { outline: 2px solid rgb(255 255 255 / .8); outline-offset: 2px; }
.btn.hide, .solo.hide { display: none; }
.pill:not(:has(.btn:not(.hide))) { display: none; }

/* --- le trio central ---------------------------------------------------------------------------- */
.center { position: absolute; left: 50%; top: 50%; translate: -50% -50%; display: flex; align-items: center; gap: 36px; }
@container lumen (min-width: 640px) { .center { gap: 48px; } }
@container lumen (max-width: 379px) { .center { gap: 24px; } }
.center button { display: grid; place-items: center; border-radius: 999px; color: rgb(255 255 255 / .95); position: relative; }
.center .skip { width: 48px; height: 48px; }
.center .main { width: 64px; height: 64px; }
.center .skip svg { width: 26px; height: 26px; overflow: visible; }
.center .main svg { width: 30px; height: 30px; }
/* Le triangle décalé de 2 px : son centre optique n'est pas celui de sa boîte. */
.center .main .icon-swap > svg:first-child { translate: 2px 0; }
@container lumen (min-width: 640px) {
  .center .skip { width: 56px; height: 56px; } .center .main { width: 72px; height: 72px; } .center .skip svg { width: 30px; height: 30px; }
}
.spin { transform-box: view-box; transform-origin: 50% 50%; }
.controls.busy .center .main::after {
  content: ""; position: absolute; inset: -5px; border-radius: 50%; border: 2px solid rgb(255 255 255 / .18); border-top-color: rgb(255 255 255 / .95);
  animation: lumen-turn .85s linear infinite, lumen-in 160ms ease-out both; animation-delay: 0s, 150ms;
}
.burst {
  position: absolute; left: 50%; bottom: 100%; margin-bottom: 16px; translate: -50% 0; font-size: 15px; font-weight: 600;
  color: rgb(255 255 255 / .95); font-variant-numeric: tabular-nums; text-shadow: 0 1px 3px rgb(0 0 0 / .5); pointer-events: none;
  animation: lumen-rise 120ms ease-out both;
}
.burst[hidden] { display: none; }

/* --- volume ------------------------------------------------------------------------------------- */
.volume { flex-direction: row-reverse; }
.volume input { width: 5.75rem; margin: 0 12px 0 8px; height: 20px; accent-color: var(--_accent); touch-action: none; transition: width 200ms ease-out, opacity 150ms ease-out, margin 200ms ease-out; }
@media (hover: hover) and (pointer: fine) {
  .volume:not(:hover):not(:focus-within) input { width: 0; opacity: 0; margin: 0; }
}
/* Au doigt, le bouton muet seul, comme le lecteur de Laterna sur iPhone : le téléphone a ses touches de volume, et un curseur
   de 92 px au bord de l'écran se prenait pour un glissement de la barre ou un geste du système. ↑/↓ au clavier restent. */
@media (hover: none) and (pointer: coarse) { .volume input { display: none; } }
.volume.fixed input { display: none; }
.icon-swap { display: inline-grid; }
.icon-swap > svg { grid-area: 1 / 1; transition: opacity 200ms ease-out, transform 360ms cubic-bezier(0.34, 1.56, 0.64, 1); }
.icon-swap > svg.away { opacity: 0; transform: scale(.55) rotate(-25deg); }

/* --- barre de progression ----------------------------------------------------------------------- */
.seekrow { display: flex; align-items: center; gap: 12px; }
.time { min-width: 2.75rem; font-size: 12px; color: var(--_dim); font-variant-numeric: tabular-nums; font-feature-settings: "tnum" 1; text-shadow: 0 1px 2px rgb(0 0 0 / .35); }
.time.left { text-align: left; }
.remaining { position: relative; text-align: right; }
.ends { position: absolute; right: 0; top: 100%; margin-top: 1px; font-size: 11px; color: var(--_faint); white-space: nowrap; font-variant-numeric: tabular-nums; }
@container lumen (min-width: 640px) { .time { font-size: 13px; } .ends { font-size: 12px; } }
.seek { position: relative; flex: 1; height: 24px; cursor: pointer; touch-action: none; color: var(--_accent); border-radius: 999px; }
.seek:focus-visible { outline: 2px solid rgb(255 255 255 / .6); outline-offset: 4px; }
.rail {
  position: absolute; left: 0; right: 0; top: 50%; height: 12px; translate: 0 -50%; scale: 1 .6667; border-radius: 999px; overflow: hidden;
  background: rgb(255 255 255 / .2); box-shadow: 0 1px 3px rgb(0 0 0 / .4), 0 0 0 .5px rgb(0 0 0 / .15);
  /* 8 px au repos, 12 sous le pointeur : par l'échelle et non la hauteur, pour ne pas relancer la mise en page à chaque image. */
  transition: scale 260ms cubic-bezier(0.33, 1, 0.68, 1);
}
.seek:hover .rail, .seek.dragging .rail, .seek:focus-visible .rail { scale: 1 1; }
.buffered, .played { position: absolute; left: 0; top: 0; bottom: 0; width: 0; }
.buffered { background: rgb(255 255 255 / .35); }
.played { background: currentColor; }
.bubble {
  position: absolute; bottom: 100%; margin-bottom: 8px; translate: -50% 0; padding: 3px 7px; border-radius: 6px;
  background: #000; box-shadow: 0 0 0 1px rgb(255 255 255 / .2), 0 20px 25px -5px rgb(0 0 0 / .4);
  font-size: 11px; font-variant-numeric: tabular-nums; color: #fff; white-space: nowrap; pointer-events: none;
}
.bubble[hidden] { display: none; }

/* --- menus -------------------------------------------------------------------------------------- */
.menu {
  position: absolute; z-index: 3; width: 288px; max-width: calc(100% - 2rem); border-radius: 22px; overflow: hidden;
  display: flex; flex-direction: column; color: #fff;
  background: var(--lumen-menu-bg, var(--_glass)); backdrop-filter: var(--_blur); -webkit-backdrop-filter: var(--_blur);
  box-shadow: var(--_edge), 0 6px 14px rgb(0 0 0 / .25);
  touch-action: none; transform-origin: 100% 100%;
}
.menu[hidden] { display: none; }
.menu .head { display: flex; align-items: center; gap: .6rem; padding: .8rem 1rem .45rem; font-size: 15px; font-weight: 700; }
.menu .head svg { width: 20px; height: 20px; }
.menu .list { overflow-y: auto; overflow-x: hidden; overscroll-behavior: contain; padding-bottom: 6px; touch-action: pan-y; }
.menu .item {
  display: flex; width: 100%; align-items: flex-start; gap: 8px; padding: 8px 12px; min-height: 44px; text-align: left; font-size: 14px; color: #fff;
}
@media (hover: hover) { .menu .item:hover { background: rgb(255 255 255 / .10); } }
.menu .item:focus-visible { outline: none; background: rgb(255 255 255 / .14); }
.menu .item[aria-checked="true"] { font-weight: 600; }
.menu .item .check { width: 16px; height: 16px; stroke-width: 2.5; flex: none; margin-top: 2px; visibility: hidden; filter: none; }
.menu .item[aria-checked="true"] .check { visibility: visible; color: var(--_accent); }
.menu .item .label { flex: 1; min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.menu .item .aside { margin-left: 8px; font-size: 12px; color: var(--_faint); font-variant-numeric: tabular-nums; white-space: nowrap; }
.menu .item[aria-disabled="true"] { color: rgb(255 255 255 / .45); }
.menu .door { align-items: center; justify-content: space-between; gap: 12px; }
.menu .door .label { display: flex; align-items: center; gap: 8px; }
.menu .door .label svg, .menu .door > svg { width: 16px; height: 16px; filter: none; }
.menu .door > svg { width: 14px; height: 14px; color: var(--_faint); flex: none; }
.menu .back { display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 12px; min-height: 40px; font-size: 14px; color: rgb(255 255 255 / .7); border-bottom: 1px solid rgb(255 255 255 / .1); }
.menu .back svg { width: 14px; height: 14px; filter: none; }
.menu .sep { border-top: 1px solid rgb(255 255 255 / .1); margin: 4px 0; }
.menu .note { padding: 8px 12px; font-size: 12px; color: rgb(255 255 255 / .6); }
.menu .stepper { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; min-height: 44px; font-size: 14px; }
.menu .stepper .ctl { display: flex; align-items: center; gap: 4px; }
.menu .stepper button { border-radius: 4px; background: rgb(255 255 255 / .1); padding: 4px 8px; font-size: 12px; min-width: 32px; min-height: 28px; }
@media (hover: hover) { .menu .stepper button:hover { background: rgb(255 255 255 / .2); } }
.menu .stepper output { width: 3.25rem; text-align: center; font-size: 12px; color: var(--_dim); font-variant-numeric: tabular-nums; }
.menu .group { padding: 8px 12px; }
.menu .group-title { font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: rgb(255 255 255 / .4); margin-bottom: 6px; }
.menu .chips { display: flex; flex-wrap: wrap; gap: 6px; }
.menu .chip { border-radius: 999px; padding: 4px 10px; font-size: 12px; background: rgb(255 255 255 / .1); color: var(--_dim); }
.menu .chip[aria-checked="true"] { background: var(--_accent); color: #0a0a0c; }
@media (hover: hover) { .menu .chip:not([aria-checked="true"]):hover { background: rgb(255 255 255 / .2); } }
.menu-cover { opacity: 0; transition: opacity 90ms; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }

/* --- « À l'écran » ------------------------------------------------------------------------------ */
.onscreen { position: absolute; left: 0; right: 0; display: flex; align-items: flex-end; gap: 8px; }
.onscreen[hidden] { display: none; }
.onscreen .toggle { width: 40px; height: 40px; flex: none; }
.onscreen .toggle svg { width: 20px; height: 20px; transition: opacity 220ms ease-out, transform 320ms var(--_out); }
.onscreen .toggle .icon-swap > svg.away { opacity: 0; transform: rotate(90deg) scale(.6); }
.onscreen .body { min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.onscreen .body[hidden] { display: none; }
.onscreen .label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: .16em; line-height: 1; color: rgb(255 255 255 / .6); padding-left: 4px; }
.onscreen .people { display: flex; gap: 8px; overflow-x: auto; scrollbar-width: none; padding-block: 2px; max-width: min(100%, 64rem); scroll-snap-type: x mandatory; }
.onscreen .people::-webkit-scrollbar { display: none; }
.person {
  display: inline-flex; align-items: center; gap: 8px; padding: 4px 14px 4px 4px; border-radius: 999px; flex: none; scroll-snap-align: start;
  color: #fff; text-decoration: none; text-align: left;
  background: var(--_glass); backdrop-filter: var(--_blur); -webkit-backdrop-filter: var(--_blur); box-shadow: var(--_edge);
  animation: lumen-slide 360ms var(--_out) both;
}
.person .face { width: 32px; height: 32px; border-radius: 50%; background: rgb(255 255 255 / .15); object-fit: cover; display: grid; place-items: center; font-size: 11px; font-weight: 600; color: rgb(255 255 255 / .8); flex: none; }
.person .name { font-size: 13px; font-weight: 600; line-height: 1.25; display: block; white-space: nowrap; }
.person .role { font-size: 11px; color: rgb(255 255 255 / .6); display: block; white-space: nowrap; }
@container lumen (max-width: 640px) { .person .name { font-size: 12px; } }

/* --- attente ------------------------------------------------------------------------------------ */
.thread { position: absolute; top: 0; left: 0; right: 0; height: 2px; z-index: 4; overflow: hidden; background: rgb(255 255 255 / .1); pointer-events: none; animation: lumen-in 160ms ease-out 150ms both; }
.thread::after { content: ""; position: absolute; inset: 0; background: var(--_accent); transform-origin: 0 50%; animation: lumen-thread 1.4s cubic-bezier(0.65, 0, 0.35, 1) infinite; }
.thread[hidden], .wheel[hidden] { display: none; }
.wheel { position: absolute; left: 50%; top: 50%; translate: -50% -50%; z-index: 4; color: rgb(255 255 255 / .8); pointer-events: none; animation: lumen-in 160ms ease-out 150ms both; }
.wheel svg { width: 40px; height: 40px; animation: lumen-turn 1s linear infinite; }

/* --- erreur ------------------------------------------------------------------------------------- */
.error {
  position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 16px;
  padding: 0 24px; text-align: center; background: rgb(0 0 0 / .7);
}
.error[hidden] { display: none; }
.error svg { width: 32px; height: 32px; color: #f87171; }
.error h2 { margin: 0; font-size: 17px; font-weight: 600; }
.error p { margin: 0; max-width: 32rem; font-size: 14px; color: #f87171; }
.error .actions { display: flex; gap: 12px; }
.error button { border-radius: 8px; padding: 8px 16px; font-size: 14px; font-weight: 600; }
.error .primary { background: #fff; color: #0a0a0c; box-shadow: 0 0 0 1px rgb(255 255 255 / .06), 0 12px 32px -12px rgb(0 0 0 / .7); }
.error .ghost { background: rgb(255 255 255 / .08); color: #e2e8f0; }
.notice {
  position: absolute; z-index: 4; top: max(4.5rem, calc(env(safe-area-inset-top, 0px) + 4.5rem)); left: 50%; translate: -50% 0; max-width: calc(100% - 2rem);
  border-radius: 999px; padding: 6px 14px; font-size: 12px; color: #fcd34d; background: rgb(0 0 0 / .8); box-shadow: 0 0 0 1px rgb(255 255 255 / .1);
}
.notice[hidden] { display: none; }

/* --- cadre bas (320 px et moins) ----------------------------------------------------------------- */
/* Posé dans une page de téléphone tenu debout, le lecteur fait 358 × 201 : aux tailles du plein écran (rangée du haut 84 px, du
   bas 124 px), la pilule d'actions recouvrait le bouton lecture et le +10 s. Tout se resserre, et le trio monte entre les deux
   rangées. Laterna, toujours en plein écran, ne rencontre pas ce cas ; en plein écran ou en pleine fenêtre, rien ne change. */
@container lumen (max-height: 320px) {
  .controls { --_btn: 34px; --_solo: 38px; --_gutter: 12px; }
  .top { padding-top: max(10px, calc(env(safe-area-inset-top, 0px) + 6px)); padding-bottom: 8px; }
  .bottom { gap: 6px; padding-top: 8px; padding-bottom: max(10px, calc(env(safe-area-inset-bottom, 0px) + 6px)); }
  .pill { padding: 3px; gap: 2px; }
  .solo svg, .pill .btn svg { width: 20px; height: 20px; }
  .title { font-size: 16px; }
  .center { top: 42%; gap: 20px; }
  .center .skip { width: 38px; height: 38px; }
  .center .main { width: 48px; height: 48px; }
  .center .skip svg { width: 22px; height: 22px; }
  .center .main svg { width: 24px; height: 24px; }
}

@keyframes lumen-turn { to { rotate: 360deg; } }
@keyframes lumen-in { from { opacity: 0; } to { opacity: 1; } }
@keyframes lumen-rise { from { opacity: 0; translate: -50% 4px; } to { opacity: 1; translate: -50% 0; } }
@keyframes lumen-slide { from { opacity: 0; transform: translateX(-16px); } to { opacity: 1; transform: none; } }
@keyframes lumen-thread { 0% { transform: translateX(-100%) scaleX(.35); } 50% { transform: translateX(20%) scaleX(.6); } 100% { transform: translateX(120%) scaleX(.35); } }

@media (prefers-reduced-motion: reduce) {
  .top, .bottom, .line, .line p, .rail, .icon-swap > svg, .person { transition: none !important; animation: none !important; }
}
@media (prefers-reduced-transparency: reduce) {
  .glass, .menu, .person { background: rgb(28 28 32 / .96); backdrop-filter: none; -webkit-backdrop-filter: none; }
}
`;
