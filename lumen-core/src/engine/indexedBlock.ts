// Un bloc Matroska lu seul, là où l'index le place (CueClusterPosition + CueRelativePosition), sans lire la grappe qui
// le contient : une image de sous-titres après un saut au milieu de sa réplique (pgs/blocks.ts), une réplique de texte
// commencée avant l'endroit d'où la lecture reprend (subtitleLookback.ts).
import type { ByteSource } from "./byteSource";
import { forEachChild, readElementHeader, readUint, UNREADABLE } from "./ebml";
import { parseBlock, strippedHeadersOf, type CuePoint, type MatroskaFile, type MediaSample } from "./matroska";
import { ID } from "./matroskaIds";

/** Un seul bloc, là où l'index le dit — sans lire la grappe, qui pèse des mégaoctets d'image. */
export async function readIndexedBlock(source: ByteSource, file: MatroskaFile, cue: CuePoint, maxBytes: number): Promise<MediaSample | null> {
  if (cue.blockOffset === undefined) return null;
  const cluster = await readElementHeader(source, cue.clusterOffset);
  if (!cluster || cluster === UNREADABLE || cluster.id !== ID.Cluster) return null;
  const element = await readElementHeader(source, cluster.offset + cue.blockOffset);
  if (!element || element === UNREADABLE || element.size === null || element.size > maxBytes) return null;
  let data: Uint8Array | null = null;
  let ticks: number | null = null;
  if (element.id === ID.SimpleBlock) data = await source.read(element.offset, element.size);
  else if (element.id === ID.BlockGroup) {
    await forEachChild(source, element.offset, element.offset + element.size, async (child) => {
      if (child.size === null) return "stop";
      if (child.id === ID.Block) data = await source.read(child.offset, child.size);
      if (child.id === ID.BlockDuration) ticks = readUint(await source.read(child.offset, Math.min(8, child.size)));
      return "continue";
    });
  }
  if (!data) return null;
  const sample = parseBlock(data, 0, file.timestampScaleNs, element.id === ID.SimpleBlock, true, strippedHeadersOf(file))[0];
  if (!sample || sample.trackNumber !== cue.track) return null;
  return {
    ...sample,
    data: sample.data.slice(),
    // L'heure de l'index est celle du bloc : la grappe n'a pas à être lue pour la connaître.
    timestampUs: cue.timeUs,
    durationUs: ticks === null ? null : Math.round((ticks * file.timestampScaleNs) / 1000),
  };
}
