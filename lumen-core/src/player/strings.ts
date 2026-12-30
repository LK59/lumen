// Les textes de l'élément, en quatre langues, remplaçables un à un par `element.strings = { … }` (30/12/2026).
//
// L'anglais par défaut : l'élément sert hors de France. Les codes d'erreur du moteur ont chacun leur phrase ; sa propre phrase (en
// français, pour un journal) n'est jamais montrée au spectateur.
import type { ErrorCode } from "../index";

export interface PlayerStrings {
  play: string;
  pause: string;
  replay: string;
  back: string;
  forward: string;
  /** `{s}` : le nombre de secondes. */
  backBy: string;
  forwardBy: string;
  mute: string;
  unmute: string;
  volume: string;
  audio: string;
  subtitles: string;
  settings: string;
  fullscreen: string;
  exitFullscreen: string;
  pip: string;
  exitPip: string;
  close: string;
  seek: string;
  /** `{t}` : position, `{d}` : durée. */
  seekValue: string;
  /** `{t}` : l'heure de fin. */
  endsAt: string;
  off: string;
  none: string;
  speed: string;
  normal: string;
  dialogue: string;
  dialogueHint: string;
  dialogueOff: string;
  dialogueOn: string;
  dialogueStrong: string;
  dialogueUnavailable: string;
  subtitleSize: string;
  subtitleOffset: string;
  /** `{s}` : le décalage signé, en secondes. */
  subtitleOffsetValue: string;
  smaller: string;
  larger: string;
  earlier: string;
  later: string;
  reset: string;
  onScreen: string;
  hideOnScreen: string;
  loading: string;
  switching: string;
  retry: string;
  errorTitle: string;
  handedOver: string;
  notPlayableHere: string;
  unknownLanguage: string;
  forced: string;
  hearingImpaired: string;
  imageSubtitle: string;
  track: string;
  player: string;
  errors: Partial<Record<ErrorCode, string>> & { default: string };
  warnings: { noIndexSeek: string; noIndexAudio: string; audioTrackRefused: string };
}

const en: PlayerStrings = {
  play: "Play",
  pause: "Pause",
  replay: "Play again",
  back: "Back",
  forward: "Forward",
  backBy: "Back {s} seconds",
  forwardBy: "Forward {s} seconds",
  mute: "Mute",
  unmute: "Unmute",
  volume: "Volume",
  audio: "Audio",
  subtitles: "Subtitles",
  settings: "More",
  fullscreen: "Full screen",
  exitFullscreen: "Exit full screen",
  pip: "Picture in picture",
  exitPip: "Exit picture in picture",
  close: "Close",
  seek: "Seek",
  seekValue: "{t} of {d}",
  endsAt: "ends at {t}",
  off: "Off",
  none: "None",
  speed: "Speed",
  normal: "Normal",
  dialogue: "Clear voices",
  dialogueHint: "Brings dialogue forward and evens out loud scenes",
  dialogueOff: "Off",
  dialogueOn: "On",
  dialogueStrong: "Strong",
  dialogueUnavailable: "Not available for this audio track",
  subtitleSize: "Size",
  subtitleOffset: "Timing",
  subtitleOffsetValue: "{s} s",
  smaller: "Smaller",
  larger: "Larger",
  earlier: "Earlier",
  later: "Later",
  reset: "Reset",
  onScreen: "On screen",
  hideOnScreen: "Hide on screen",
  loading: "Loading",
  switching: "Switching",
  retry: "Try again",
  errorTitle: "This video cannot be played",
  handedOver: "Opening in another player",
  notPlayableHere: "not playable here",
  unknownLanguage: "Unknown",
  forced: "Forced",
  hearingImpaired: "SDH",
  imageSubtitle: "Image",
  track: "Track {n}",
  player: "Video player",
  errors: {
    default: "Something went wrong during playback.",
    network: "The connection was lost. Check your network and try again.",
    "session-ended": "Your session has ended. Sign in again to continue.",
    "file-missing": "This file is no longer available.",
    "range-unsupported": "The server does not allow streaming this file.",
    "server-refused": "The server refused to send this file.",
    "container-unsupported": "This file format is not supported in this browser.",
    "container-invalid": "This file appears to be damaged.",
    "video-unsupported": "This browser cannot play this video format.",
    "dolby-vision-unsupported": "This browser cannot play this Dolby Vision video.",
    "audio-unsupported": "This audio track cannot be played here.",
    "audio-encoder-missing": "This browser cannot convert the sound of this file. A secure (https) page is required.",
    "audio-conversion-failed": "The sound of this file could not be converted.",
    "media-source-missing": "This browser does not support streaming video.",
    "no-video": "This file has no video.",
    "unreadable-zone": "Part of this file is damaged.",
    "file-changed": "The file changed during playback.",
  },
  warnings: {
    noIndexSeek: "This file has no index: seeking is not possible.",
    noIndexAudio: "This file has no index: the audio track cannot be changed.",
    audioTrackRefused: "That audio track could not be opened. The previous one goes on.",
  },
};

const fr: PlayerStrings = {
  play: "Lecture",
  pause: "Pause",
  replay: "Revoir",
  back: "Retour",
  forward: "Avancer",
  backBy: "Reculer de {s} secondes",
  forwardBy: "Avancer de {s} secondes",
  mute: "Couper le son",
  unmute: "Rétablir le son",
  volume: "Volume",
  audio: "Audio",
  subtitles: "Sous-titres",
  settings: "Plus",
  fullscreen: "Plein écran",
  exitFullscreen: "Quitter le plein écran",
  pip: "Image dans l’image",
  exitPip: "Quitter l’image dans l’image",
  close: "Fermer",
  seek: "Position",
  seekValue: "{t} sur {d}",
  endsAt: "fin à {t}",
  off: "Désactivé",
  none: "Aucun",
  speed: "Vitesse",
  normal: "Normale",
  dialogue: "Voix claire",
  dialogueHint: "Met les dialogues en avant et adoucit les scènes fortes",
  dialogueOff: "Désactivée",
  dialogueOn: "Activée",
  dialogueStrong: "Renforcée",
  dialogueUnavailable: "Sans effet sur cette piste audio",
  subtitleSize: "Taille",
  subtitleOffset: "Décalage",
  subtitleOffsetValue: "{s} s",
  smaller: "Plus petit",
  larger: "Plus grand",
  earlier: "Plus tôt",
  later: "Plus tard",
  reset: "Rétablir",
  onScreen: "À l’écran",
  hideOnScreen: "Masquer « À l’écran »",
  loading: "Chargement",
  switching: "Changement en cours",
  retry: "Réessayer",
  errorTitle: "Cette vidéo ne peut pas être lue",
  handedOver: "Ouverture dans un autre lecteur",
  notPlayableHere: "illisible ici",
  unknownLanguage: "Inconnue",
  forced: "Forcés",
  hearingImpaired: "Malentendants",
  imageSubtitle: "Image",
  track: "Piste {n}",
  player: "Lecteur vidéo",
  errors: {
    default: "La lecture a rencontré un problème.",
    network: "La connexion a été perdue. Vérifiez le réseau et réessayez.",
    "session-ended": "Votre session a pris fin. Reconnectez-vous pour continuer.",
    "file-missing": "Ce fichier n’est plus disponible.",
    "range-unsupported": "Le serveur ne permet pas de lire ce fichier en continu.",
    "server-refused": "Le serveur a refusé d’envoyer ce fichier.",
    "container-unsupported": "Ce format de fichier n’est pas pris en charge par ce navigateur.",
    "container-invalid": "Ce fichier semble abîmé.",
    "video-unsupported": "Ce navigateur ne lit pas ce format vidéo.",
    "dolby-vision-unsupported": "Ce navigateur ne lit pas cette vidéo Dolby Vision.",
    "audio-unsupported": "Cette piste audio ne peut pas être lue ici.",
    "audio-encoder-missing": "Ce navigateur ne peut pas convertir le son de ce fichier. Une page sécurisée (https) est nécessaire.",
    "audio-conversion-failed": "Le son de ce fichier n’a pas pu être converti.",
    "media-source-missing": "Ce navigateur ne prend pas en charge la lecture en continu.",
    "no-video": "Ce fichier ne contient pas de vidéo.",
    "unreadable-zone": "Une partie de ce fichier est abîmée.",
    "file-changed": "Le fichier a changé pendant la lecture.",
  },
  warnings: {
    noIndexSeek: "Ce fichier n’a pas d’index : impossible de s’y déplacer.",
    noIndexAudio: "Ce fichier n’a pas d’index : la piste audio ne peut pas changer.",
    audioTrackRefused: "Cette piste audio n’a pas pu s’ouvrir. La précédente continue.",
  },
};

const es: PlayerStrings = {
  play: "Reproducir",
  pause: "Pausa",
  replay: "Volver a ver",
  back: "Volver",
  forward: "Avanzar",
  backBy: "Retroceder {s} segundos",
  forwardBy: "Avanzar {s} segundos",
  mute: "Silenciar",
  unmute: "Activar sonido",
  volume: "Volumen",
  audio: "Audio",
  subtitles: "Subtítulos",
  settings: "Más",
  fullscreen: "Pantalla completa",
  exitFullscreen: "Salir de pantalla completa",
  pip: "Imagen en imagen",
  exitPip: "Salir de imagen en imagen",
  close: "Cerrar",
  seek: "Posición",
  seekValue: "{t} de {d}",
  endsAt: "termina a las {t}",
  off: "Desactivado",
  none: "Ninguno",
  speed: "Velocidad",
  normal: "Normal",
  dialogue: "Voces claras",
  dialogueHint: "Destaca los diálogos y suaviza las escenas fuertes",
  dialogueOff: "Desactivado",
  dialogueOn: "Activado",
  dialogueStrong: "Reforzado",
  dialogueUnavailable: "Sin efecto en esta pista de audio",
  subtitleSize: "Tamaño",
  subtitleOffset: "Sincronía",
  subtitleOffsetValue: "{s} s",
  smaller: "Más pequeño",
  larger: "Más grande",
  earlier: "Antes",
  later: "Después",
  reset: "Restablecer",
  onScreen: "En pantalla",
  hideOnScreen: "Ocultar «En pantalla»",
  loading: "Cargando",
  switching: "Cambiando",
  retry: "Reintentar",
  errorTitle: "No se puede reproducir este vídeo",
  handedOver: "Abriendo en otro reproductor",
  notPlayableHere: "no reproducible aquí",
  unknownLanguage: "Desconocido",
  forced: "Forzados",
  hearingImpaired: "Para sordos",
  imageSubtitle: "Imagen",
  track: "Pista {n}",
  player: "Reproductor de vídeo",
  errors: {
    default: "Hubo un problema durante la reproducción.",
    network: "Se perdió la conexión. Comprueba la red y vuelve a intentarlo.",
    "session-ended": "Tu sesión ha terminado. Inicia sesión de nuevo para continuar.",
    "file-missing": "Este archivo ya no está disponible.",
    "range-unsupported": "El servidor no permite reproducir este archivo en streaming.",
    "server-refused": "El servidor se negó a enviar este archivo.",
    "container-unsupported": "Este navegador no admite este formato de archivo.",
    "container-invalid": "Este archivo parece dañado.",
    "video-unsupported": "Este navegador no puede reproducir este formato de vídeo.",
    "dolby-vision-unsupported": "Este navegador no puede reproducir este vídeo Dolby Vision.",
    "audio-unsupported": "Esta pista de audio no se puede reproducir aquí.",
    "audio-encoder-missing": "Este navegador no puede convertir el sonido de este archivo. Se necesita una página segura (https).",
    "audio-conversion-failed": "No se pudo convertir el sonido de este archivo.",
    "media-source-missing": "Este navegador no admite la reproducción en streaming.",
    "no-video": "Este archivo no contiene vídeo.",
    "unreadable-zone": "Una parte de este archivo está dañada.",
    "file-changed": "El archivo cambió durante la reproducción.",
  },
  warnings: {
    noIndexSeek: "Este archivo no tiene índice: no se puede saltar.",
    noIndexAudio: "Este archivo no tiene índice: no se puede cambiar la pista de audio.",
    audioTrackRefused: "No se pudo abrir esa pista de audio. Sigue la anterior.",
  },
};

const de: PlayerStrings = {
  play: "Abspielen",
  pause: "Pause",
  replay: "Erneut ansehen",
  back: "Zurück",
  forward: "Vor",
  backBy: "{s} Sekunden zurück",
  forwardBy: "{s} Sekunden vor",
  mute: "Stummschalten",
  unmute: "Ton an",
  volume: "Lautstärke",
  audio: "Audio",
  subtitles: "Untertitel",
  settings: "Mehr",
  fullscreen: "Vollbild",
  exitFullscreen: "Vollbild beenden",
  pip: "Bild im Bild",
  exitPip: "Bild im Bild beenden",
  close: "Schließen",
  seek: "Position",
  seekValue: "{t} von {d}",
  endsAt: "endet um {t}",
  off: "Aus",
  none: "Keine",
  speed: "Geschwindigkeit",
  normal: "Normal",
  dialogue: "Klare Stimmen",
  dialogueHint: "Hebt Dialoge hervor und dämpft laute Szenen",
  dialogueOff: "Aus",
  dialogueOn: "An",
  dialogueStrong: "Verstärkt",
  dialogueUnavailable: "Für diese Tonspur nicht verfügbar",
  subtitleSize: "Größe",
  subtitleOffset: "Versatz",
  subtitleOffsetValue: "{s} s",
  smaller: "Kleiner",
  larger: "Größer",
  earlier: "Früher",
  later: "Später",
  reset: "Zurücksetzen",
  onScreen: "Im Bild",
  hideOnScreen: "„Im Bild“ ausblenden",
  loading: "Wird geladen",
  switching: "Wird umgeschaltet",
  retry: "Erneut versuchen",
  errorTitle: "Dieses Video kann nicht abgespielt werden",
  handedOver: "Wird in einem anderen Player geöffnet",
  notPlayableHere: "hier nicht abspielbar",
  unknownLanguage: "Unbekannt",
  forced: "Erzwungen",
  hearingImpaired: "Hörgeschädigte",
  imageSubtitle: "Bild",
  track: "Spur {n}",
  player: "Videoplayer",
  errors: {
    default: "Bei der Wiedergabe ist ein Problem aufgetreten.",
    network: "Die Verbindung wurde unterbrochen. Prüfen Sie das Netzwerk und versuchen Sie es erneut.",
    "session-ended": "Ihre Sitzung ist abgelaufen. Melden Sie sich erneut an.",
    "file-missing": "Diese Datei ist nicht mehr verfügbar.",
    "range-unsupported": "Der Server erlaubt kein Streaming dieser Datei.",
    "server-refused": "Der Server hat die Datei verweigert.",
    "container-unsupported": "Dieses Dateiformat wird von diesem Browser nicht unterstützt.",
    "container-invalid": "Diese Datei scheint beschädigt zu sein.",
    "video-unsupported": "Dieser Browser kann dieses Videoformat nicht abspielen.",
    "dolby-vision-unsupported": "Dieser Browser kann dieses Dolby-Vision-Video nicht abspielen.",
    "audio-unsupported": "Diese Tonspur kann hier nicht abgespielt werden.",
    "audio-encoder-missing": "Dieser Browser kann den Ton dieser Datei nicht umwandeln. Eine sichere Seite (https) ist nötig.",
    "audio-conversion-failed": "Der Ton dieser Datei konnte nicht umgewandelt werden.",
    "media-source-missing": "Dieser Browser unterstützt kein Video-Streaming.",
    "no-video": "Diese Datei enthält kein Video.",
    "unreadable-zone": "Ein Teil dieser Datei ist beschädigt.",
    "file-changed": "Die Datei hat sich während der Wiedergabe geändert.",
  },
  warnings: {
    noIndexSeek: "Diese Datei hat keinen Index: Springen ist nicht möglich.",
    noIndexAudio: "Diese Datei hat keinen Index: Die Tonspur kann nicht gewechselt werden.",
    audioTrackRefused: "Diese Tonspur konnte nicht geöffnet werden. Die vorherige läuft weiter.",
  },
};

export const STRINGS: Record<"en" | "fr" | "es" | "de", PlayerStrings> = { en, fr, es, de };

/** La langue demandée, ou la plus proche des quatre ; l'anglais sinon. */
export function stringsFor(lang: string | null | undefined, overrides?: Partial<PlayerStrings>): PlayerStrings {
  const base = (lang ?? "").toLowerCase().split("-")[0] as keyof typeof STRINGS;
  const chosen = STRINGS[base] ?? en;
  if (!overrides) return chosen;
  return {
    ...chosen,
    ...overrides,
    errors: { ...chosen.errors, ...overrides.errors },
    warnings: { ...chosen.warnings, ...overrides.warnings },
  };
}
