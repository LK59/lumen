// Une réplique commencée avant l'endroit d'où la lecture reprend : relue seule par l'index après un saut.
//
// fixtures/ass/lookback.mkv : 12 s en 64×64, une image clé toutes les 2 s, une grappe par image clé
// (mkvmerge --cluster-length 1000ms), une piste SubRip et une piste ASS : « COURTE » de 0,5 à 1 s, « LONGUE » de 4,7 à
// 10,7 s. Un saut à 7 s reprend à la grappe de l'image clé de 6 s, après le début de « LONGUE ».
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { openMediaFile } from "@lumen/engine/mediaFile";
import { Remuxer, type TrackedCue } from "@lumen/engine/remuxer";
import { linesBefore, readLines } from "@lumen/engine/subtitleLookback";
import { clusterOffsetForTime } from "@lumen/engine/matroska";
import type { StyledBlock } from "@lumen/engine/styledSubtitles";

const bytes = new Uint8Array(readFileSync(`${__dirname}/fixtures/ass/lookback.mkv`));

/** Une source qui compte ses lectures exactes, comme `HttpByteSource.readExactly` (une requête chacune). */
class CountingSource extends MemoryByteSource {
  exact: [number, number][] = [];
  constructor() {
    super(bytes);
  }
  async readExactly(start: number, end: number): Promise<Uint8Array> {
    this.exact.push([start, end]);
    return (await this.read(start, end - start + 1)).slice();
  }
}

async function afterSeek(seconds: number, before?: (remuxer: Remuxer) => Promise<void>) {
  const source = new CountingSource();
  const file = await openMediaFile(source, "test:lookback");
  const video = file.tracks.find((t) => t.type === "video")!;
  const remuxer = await Remuxer.open(source, file, video, null, { width: 64, height: 64 });
  await before?.(remuxer);
  source.exact = [];
  remuxer.seekTo(seconds);
  const cues: TrackedCue[] = [];
  const styled: StyledBlock[] = [];
  for (let segment = await remuxer.nextSegment(); segment; segment = await remuxer.nextSegment()) {
    cues.push(...segment.subtitles);
    styled.push(...(segment.styled ?? []));
  }
  remuxer.close();
  return { file, source, cues, styled };
}

describe("les répliques commencées avant la reprise", () => {
  it("l'index nomme chaque bloc de sous-titres, sa place et sa durée", async () => {
    const file = await openMediaFile(new MemoryByteSource(bytes), "test:lookback");
    const long = file.cues.filter((cue) => cue.timeUs === 4_700_000);
    expect(long.map((cue) => [cue.durationUs, cue.blockOffset !== undefined])).toEqual([
      [6_000_000, true],
      [6_000_000, true],
    ]);
    // La condition du cas : la réplique est dans une grappe antérieure à celle où le saut reprend.
    expect(long[0].clusterOffset).toBeLessThan(clusterOffsetForTime(file, 7_000_000, 1)!);
  });

  it("un saut au milieu d'une réplique la rend, en texte et en bloc ASS entier", async () => {
    const { cues, styled } = await afterSeek(7);
    // Les deux pistes : SubRip, et le texte de l'ASS pour qui ne dessine pas le style.
    expect(cues.filter((cue) => cue.text === "LONGUE").map((cue) => cue.track).sort()).toEqual([2, 3]);
    expect(styled.map((block) => [block.startMs, block.durationMs, block.data])).toEqual([[4700, 6000, "1,0,Default,,0,0,0,,{\\pos(32,32)}LONGUE"]]);
    // Sur l'horloge du lecteur, comme les autres : elle couvre l'instant du saut.
    const line = cues.find((cue) => cue.text === "LONGUE")!;
    expect(line.startSeconds).toBeLessThan(7);
    expect(line.endSeconds).toBeGreaterThan(7);
  });

  it("deux petites requêtes exactes pour les deux pistes, rien du cache", async () => {
    const { source } = await afterSeek(7);
    expect(source.exact.length).toBeLessThanOrEqual(2);
    expect(source.exact.reduce((sum, [a, b]) => sum + b - a + 1, 0)).toBeLessThanOrEqual(32 << 10);
  });

  it("rien n'est relu quand aucune réplique ne couvre l'instant", async () => {
    expect((await afterSeek(11.5)).source.exact).toEqual([]);
    expect((await afterSeek(3)).source.exact).toEqual([]);
  });

  it("déjà rendue, elle est relue quand même : le lecteur a pu l'oublier (600 répliques au plus)", async () => {
    const read = await afterSeek(7, async (remuxer) => {
      while (await remuxer.nextSegment());
    });
    expect(read.cues.filter((cue) => cue.text === "LONGUE").map((cue) => cue.track).sort()).toEqual([2, 3]);
  });

  it("une réplique finie avant l'instant, ou dans la grappe lue, n'est pas demandée", async () => {
    const file = await openMediaFile(new MemoryByteSource(bytes), "test:lookback");
    const tracks = new Set([2, 3]);
    expect(linesBefore(file, tracks, clusterOffsetForTime(file, 11_000_000, 1)!, 11_000_000)).toEqual([]);
    expect(linesBefore(file, tracks, clusterOffsetForTime(file, 5_000_000, 1)!, 5_000_000)).toEqual([]);
    const wanted = linesBefore(file, tracks, clusterOffsetForTime(file, 7_000_000, 1)!, 7_000_000);
    expect(wanted.map((cue) => cue.track).sort()).toEqual([2, 3]);
    // Lus, gardés seulement s'ils couvrent l'instant.
    expect(await readLines(new MemoryByteSource(bytes), file, wanted, 11_000_000, 3e6)).toEqual([]);
    expect((await readLines(new MemoryByteSource(bytes), file, wanted, 7_000_000, 3e6)).length).toBe(2);
  });
});
