import type { Remuxer } from "./remuxer";

/**
 * Ce que `MseSource` demande à qui lui tend les morceaux : le remultiplexeur du fichier, ou `DualReader`, qui sait
 * passer du fichier à une version allégée.
 */
export type SegmentReader = Pick<
  Remuxer,
  | "nextSegment"
  | "seekTo"
  | "seekable"
  | "keyframeAtOrBefore"
  | "keyframeAfter"
  | "resumeAfterByte"
  | "prepareSeek"
  | "abandonReads"
  | "stopAhead"
  | "stoppedShort"
  | "diagnostics"
  | "copiedSoundMissing"
  | "missingSoundFillable"
  | "rememberMissingSound"
  | "openingSettled"
  | "seekSettled"
  | "networkSinceSeek"
  | "networkSilentMs"
>;
