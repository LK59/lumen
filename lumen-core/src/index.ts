// L'API publique de lumen-core : ce qu'un hôte (page de test, pont jellyfin-web) a le droit d'importer.
//
// Petite exprès. Tout le reste de `engine/` peut changer de forme d'une version à l'autre ; ce qui est
// nommé ici est le contrat. Un hôte qui a besoin d'autre chose le demande ici plutôt que d'aller le
// chercher dans un fichier interne.

// --- ce que l'hôte fournit au moteur -------------------------------------------------------------
export { configureHost, type LumenHost, type LinkShaper } from "./host";

// --- ouvrir un fichier et le lire ----------------------------------------------------------------
// `probePlaybackPath` ouvre l'adresse, lit l'en-tête et décide ; elle rejette avec un motif nommé quand
// ce chemin ne porte pas le fichier (à l'hôte de passer la main à un autre lecteur). `start(video)`
// rend le `RemuxPlayback` : pistes, sous-titres, sauts, changement de piste, `destroy`.
export { probePlaybackPath, RemuxPlayback, type RemuxPlaybackOptions, type PathProbe } from "./engine/remuxPlayback";
export type { PlayerTrack } from "./engine/playerTrack";
export type { PlayerWarning } from "./engine/playerWarning";
export type { DialogueMode } from "./engine/dialogueEnhance";
export type { TrackPreferences } from "./support/trackPreferences";
export { NetworkUnavailable, SessionEnded } from "./engine/byteSource";
// Le code d'une erreur, à lire à la place de sa phrase : le quatrième argument de `onError`, et `errorCode(refus)` pour ce que
// `probePlaybackPath` ou `start` rejettent.
export { errorCode, type ErrorCode } from "./engine/errorCode";
// Un AAC à PCE copié tel quel que le navigateur refuse avant la première image : l'hôte le demande ici à
// chaque panne d'ouverture (vrai une fois, le refus est gardé) et rouvre, la piste est alors décodée ;
// à la première image, il dit que la copie a tenu. Sans ces deux appels, ce refus n'était qu'une panne.
export { takePceCopyRefusal, notePceCopyWorked } from "./engine/aacPceProbe";

// --- changer de source quand le lien faiblit ---------------------------------------------------
// Une lecture ouverte avec `fluid: true` peut passer, sans changer de lecteur, à une version allégée que
// l'hôte demande au serveur (`FluidHost.negotiate`), puis revenir au fichier. L'hôte crée un `FluidSwitch`
// par `RemuxPlayback`, le démarre, et le ferme avec lui. Une version qui ne conviendra jamais à ce lecteur se
// refuse par `LightUnfit` : elle n'est alors demandée qu'une fois. `SoundTooHeavy`, quand seul le son d'origine ne tient
// pas : la même version est redemandée aussitôt avec un son AAC.
export { FluidSwitch, LightUnfit, SoundTooHeavy, type FluidHost, type FluidLive, type FluidState, type Negotiated, type TrackChange } from "./engine/fluidSwitch";
export { lighterAudioBps, lighterMaxWidth, type LighterStep, type FluidLog } from "./engine/lighter";
// Safari ne supporte pas qu'un tampon change de codec de son : l'hôte doit le savoir pour ne pas demander une version perdue d'avance.
export { isWebKit } from "./support/webkitEngine";
export { diagBegin, diagEnd, diagLinkMeasure } from "./engine/playbackDiagnosis";

// --- sous-titres dans un fichier à part ----------------------------------------------------------
export { ExternalSubtitleTrack, type ExternalSubtitleSource } from "./engine/externalSubtitles";

// --- ce que le moteur dit de lui-même ------------------------------------------------------------
// Le journal d'une ouverture (en mémoire, borné) et l'état du réseau vu par les requêtes du fichier.
export { traceText, traceRecent, traceElapsed } from "./engine/trace";
export { subscribeNetworkTrouble, networkUnstable } from "./support/networkTrouble";

// --- facultatif ----------------------------------------------------------------------------------
// Télécharger d'avance, hors de tout film, les décodeurs WebAssembly qu'un premier film attendrait.
export { warmPlayerDecoders } from "./engine/decoderWarmup";
// Lire d'avance l'en-tête et l'index d'un fichier que le spectateur regarde sans l'avoir encore lancé.
export { scheduleHeaderWarmup, type HeaderWarmupFile } from "./support/headerWarmup";
