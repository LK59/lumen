// Le code de chaque erreur que le moteur dit à son hôte (29/12/2026).
//
// Les motifs sont des phrases en français, et le restent : les journaux les groupent au caractère près. Mais un
// hôte qui n'est pas Laterna n'avait que ces phrases pour décider quoi faire, et devait les comparer mot à mot.
// Le code dit la même chose à une machine : il ne change plus une fois publié, et la phrase garde le détail.
//
// Il est posé là où l'erreur naît, jamais deviné depuis la phrase. Non énumérable : un journal ou un test qui
// recopie les champs d'une erreur voit ce qu'il voyait avant.

/**
 * Pourquoi le moteur refuse un fichier, ou s'arrête. Publié : un code peut s'ajouter, jamais changer de nom ni de sens.
 */
export type ErrorCode =
  /** Ni Matroska ni MP4, ou un MP4 d'une forme que ce lecteur ne lit pas (fragmenté). Un autre lecteur. */
  | "container-unsupported"
  /** Le conteneur est abîmé, ou annonce des tailles impossibles. Un autre lecteur. */
  | "container-invalid"
  /** Le fichier n'a pas de piste vidéo. */
  | "no-video"
  /** Ce navigateur ne lit pas ce codec vidéo. Un autre lecteur. */
  | "video-unsupported"
  /** Du Dolby Vision sans couche de base, sur un navigateur qui n'en lit pas. Un autre lecteur. */
  | "dolby-vision-unsupported"
  /** Cette piste audio ne se copie ni ne se convertit ici. Une autre piste, ou un autre lecteur. */
  | "audio-unsupported"
  /** Le son est à convertir et ce navigateur ne sait pas l'encoder (souvent : page hors `https:`). Un autre lecteur. */
  | "audio-encoder-missing"
  /** La conversion du son a échoué : décodeur non chargé (politique de sécurité, réseau), ou flux refusé. Un autre lecteur. */
  | "audio-conversion-failed"
  /** Le navigateur n'a pas MediaSource. Un autre lecteur. */
  | "media-source-missing"
  /** Le navigateur a refusé des données qu'il disait accepter. Rouvrir au même endroit, puis un autre lecteur. */
  | "media-refused"
  /**
   * Le navigateur accepte l'image sans erreur et n'en garde rien, deux fois de suite. Rouvrir la même image ferait de même :
   * un autre lecteur, avec une image ré-encodée.
   */
  | "image-not-kept"
  /** Le décodeur vidéo ou audio du navigateur a échoué. Rouvrir au même endroit, puis un autre lecteur. */
  | "decode-failed"
  /** Le système a repris la source, d'ordinaire page cachée. Rouvrir au même endroit. */
  | "source-lost"
  /** La lecture n'avance plus malgré les reprises du moteur. Rouvrir au même endroit. */
  | "playback-stuck"
  /** Des octets abîmés dans le fichier : rouvrir retombe dessus. Un autre lecteur. */
  | "unreadable-zone"
  /** Le son s'arrête avant l'image et ne peut pas être complété ici. Un autre lecteur. */
  | "sound-ends-early"
  /** Fichier sans index : la lecture ne peut pas reprendre à cet endroit. Un autre lecteur. */
  | "no-index"
  /** Le serveur ne sert pas de plages d'octets (`Range`). À corriger sur le serveur. */
  | "range-unsupported"
  /** Le serveur dit que le fichier n'existe pas ou plus. */
  | "file-missing"
  /** Le fichier a changé pendant la lecture. Rouvrir. */
  | "file-changed"
  /** Le serveur répond, et refuse (403, 500…). */
  | "server-refused"
  /** L'accès a pris fin : renvoyer à la connexion. */
  | "session-ended"
  /** Le réseau ne répond pas. Rien à reprocher au fichier : proposer de réessayer. */
  | "network"
  /** La lecture a été abandonnée par l'hôte lui-même : rien à faire. */
  | "aborted"
  /** Rien de plus précis n'est connu : le motif dit ce qu'il y a à savoir. */
  | "unknown";

const CODES: Record<ErrorCode, true> = {
  "container-unsupported": true,
  "container-invalid": true,
  "no-video": true,
  "video-unsupported": true,
  "dolby-vision-unsupported": true,
  "audio-unsupported": true,
  "audio-encoder-missing": true,
  "audio-conversion-failed": true,
  "media-source-missing": true,
  "media-refused": true,
  "image-not-kept": true,
  "decode-failed": true,
  "source-lost": true,
  "playback-stuck": true,
  "unreadable-zone": true,
  "sound-ends-early": true,
  "no-index": true,
  "range-unsupported": true,
  "file-missing": true,
  "file-changed": true,
  "server-refused": true,
  "session-ended": true,
  network: true,
  aborted: true,
  unknown: true,
};

/** Pose son code sur une erreur, et la rend. Ne touche ni à son message ni à son nom. */
export function withCode<E>(code: ErrorCode, error: E): E {
  try {
    if (error instanceof Error) Object.defineProperty(error, "code", { value: code, configurable: true, writable: true, enumerable: false });
  } catch {
    /* une erreur figée garde son motif : le code n'est qu'un ajout */
  }
  return error;
}

/**
 * Le code d'une erreur du moteur ; `otherwise` quand elle n'en porte pas (une erreur du navigateur, d'ordinaire).
 * Un `DOMException` porte un `code` à lui, un nombre : seuls les nôtres sont reconnus.
 */
export function errorCode(error: unknown, otherwise: ErrorCode = "unknown"): ErrorCode {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && Object.hasOwn(CODES, code) ? (code as ErrorCode) : otherwise;
}
