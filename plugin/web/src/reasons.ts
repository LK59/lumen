import type { ErrorCode } from "../../../lumen-core/src/index";

/**
 * Le motif d'un refus ou d'un arrêt, en anglais, d'après le code que le moteur lui donne. Les messages de la console et
 * du relevé des lectures sont en anglais, sauf celui-là, qui arrivait tel que le moteur l'écrit : en français. La phrase
 * d'origine suit, elle porte le détail (codec, réponse du serveur) et c'est elle que les anciens relevés contiennent.
 */
const ENGLISH: Record<ErrorCode, string> = {
  "container-unsupported": "not an MKV, WebM, MP4 or MOV file this player can read",
  "container-invalid": "the file is damaged",
  "no-video": "the file has no video track",
  "video-unsupported": "this browser cannot play this video format",
  "dolby-vision-unsupported": "this browser cannot play this Dolby Vision file",
  "audio-unsupported": "this audio track cannot be played or converted here",
  "audio-encoder-missing": "this browser cannot convert the sound (is the page served over https?)",
  "audio-conversion-failed": "converting the sound failed",
  "media-source-missing": "this browser has no Media Source support",
  "media-refused": "the browser refused the data",
  "image-not-kept": "the browser accepts the picture and keeps none of it",
  "decode-failed": "the browser failed to decode the file",
  "source-lost": "the browser closed the video source",
  "playback-stuck": "playback stopped moving forward",
  "unreadable-zone": "part of the file is damaged",
  "sound-ends-early": "the sound ends before the picture",
  "no-index": "the file has no index",
  "range-unsupported": "the server does not serve byte ranges",
  "file-missing": "the server cannot find the file",
  "file-changed": "the file changed during playback",
  "server-refused": "the server refused the file",
  "session-ended": "the session has ended",
  network: "the network does not answer",
  aborted: "the opening was cancelled",
  unknown: "unexpected error",
};

/** « this browser cannot play this video format [video-unsupported] - <la phrase du moteur> ». */
export function explain(code: ErrorCode, message: string): string {
  return `${ENGLISH[code]} [${code}] - ${message}`;
}
