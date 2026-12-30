// L'entrée `@lk59/lumen-core/player` : le lecteur sans interface (`LumenPlayer`) et l'élément `<lumen-player>`, enregistré à l'import.
//
// Un fichier à part du moteur (`dist/lumen-player.js`), qui importe `./lumen-core.js` sans l'embarquer : qui ne s'en sert pas ne le
// charge pas, et qui s'en sert ne charge le moteur qu'une fois.
import { defineLumenPlayer, type LumenPlayerElement } from "./element";

export {
  LumenPlayer,
  PLAYBACK_RATES,
  SUBTITLE_OFFSET_RANGE,
  SUBTITLE_SIZE_RANGE,
  type AudioTrackInfo,
  type ExternalSubtitle,
  type FullscreenMode,
  type LumenPlayerOptions,
  type OnScreenPerson,
  type OnScreenSource,
  type PlayerError,
  type PlayerEventName,
  type PlayerEvents,
  type PlayerSource,
  type PlayerState,
  type StyledSubtitleFactory,
  type StyledSubtitleRenderer,
  type SubtitleKind,
  type SubtitleLine,
  type SubtitleTrackInfo,
} from "./controller";
export { LumenPlayerElement, defineLumenPlayer, type HideableControl } from "./element";
export { STRINGS, stringsFor, type PlayerStrings } from "./strings";
export { localResume, type ResumeStore } from "./resume";
export type { LabelWords } from "./labels";

if (typeof customElements !== "undefined") defineLumenPlayer();

// `document.createElement("lumen-player")` typé : sans cela, un projet TypeScript recevait un `HTMLElement` sans `src` ni
// `styledSubtitles`, et devait convertir à la main.
declare global {
  interface HTMLElementTagNameMap {
    "lumen-player": LumenPlayerElement;
  }
}
