// Banc de fidélité des MP4 fragmentés — sauté sans FMP4_FILES.
//
// Notre lecteur contre ffprobe, paquet par paquet : mêmes octets, mêmes instants, mêmes images clés, dans l'ordre de
// chaque piste ; puis dix sauts par l'index, chacun devant rendre une image clé à l'instant demandé ou avant.
//
// FMP4_FILES : un chemin par ligne. À côté de chacun, `<fichier>.csv` :
//   ffprobe -v error -show_entries packet=stream_index,pts_time,size,pos,flags -of csv=p=0 film.mp4 > film.mp4.csv
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { MemoryByteSource } from "@lumen/engine/byteSource";
import { createSampleReader, openMediaFile } from "@lumen/engine/mediaFile";
import { clusterOffsetForTime } from "@lumen/engine/matroska";

const files = process.env.FMP4_FILES ? readFileSync(process.env.FMP4_FILES, "utf8").split("\n").filter(Boolean) : [];

it.skipIf(files.length === 0)("vide", () => {});
for (const path of files) {
  it(path, { timeout: 60_000 }, async () => {
    const bytes = new Uint8Array(readFileSync(path));
    const source = new MemoryByteSource(bytes);
    const file = await openMediaFile(source);
    const reader = createSampleReader(source, file, file.firstClusterOffset!);
    const streams = new Map<number, { at: number; size: number; pos: number; key: boolean }[]>();
    for (const line of readFileSync(`${path}.csv`, "utf8").split("\n").filter(Boolean)) {
      const [stream, at, size, pos, flags] = line.split(",");
      const track = file.tracks[Number(stream)].number;
      if (!streams.has(track)) streams.set(track, []);
      streams.get(track)!.push({ at: Number(at), size: Number(size), pos: Number(pos), key: flags.startsWith("K") });
    }
    // Le PCM est réuni par dixième de seconde : seuls ses octets, mis bout à bout, se comparent.
    const pcm = new Map<number, Uint8Array[]>();
    const seen = new Map<number, number>();
    const shift = new Map<number, number>();
    let lead = 0;
    const reached = new Map<number, number>();
    for (let s = await reader.next(); s; s = await reader.next()) {
      const track = file.tracks.find((t) => t.number === s.trackNumber)!;
      if (track.type !== "video" && track.type !== "audio") continue;
      reached.set(track.number, s.timestampUs / 1e6);
      if (reached.size === streams.size) lead = Math.max(lead, Math.max(...reached.values()) - Math.min(...reached.values()));
      if (track.codecId.startsWith("A_PCM")) {
        pcm.set(track.number, [...(pcm.get(track.number) ?? []), s.data]);
        continue;
      }
      const i = seen.get(track.number) ?? 0;
      const want = streams.get(track.number)![i];
      seen.set(track.number, i + 1);
      const where = `piste ${track.number}, paquet ${i}`;
      expect(Buffer.compare(s.data, bytes.subarray(want.pos, want.pos + want.size)), where).toBe(0);
      // ffprobe décale d'une image les compositions négatives sans liste de montage ; la norme, et la lecture d'un MP4
      // ordinaire ici, non. L'écart d'une piste doit rester le même du début à la fin, et il est affiché.
      if (!shift.has(track.number)) shift.set(track.number, want.at - s.timestampUs / 1e6);
      expect(Math.abs(s.timestampUs / 1e6 + shift.get(track.number)! - want.at), where).toBeLessThan(0.00001);
      if (track.type === "video") expect(s.isKey, where).toBe(want.key);
    }
    for (const [number, packets] of streams) {
      const joined = pcm.get(number);
      if (joined) expect(Buffer.compare(Buffer.concat(joined), Buffer.concat(packets.map((p) => bytes.subarray(p.pos, p.pos + p.size))))).toBe(0);
      else expect(seen.get(number)).toBe(packets.length);
    }
    const video = file.tracks.find((t) => t.type === "video")!.number;
    const begin = Math.min(...streams.get(video)!.map((p) => p.at));
    const end = Math.max(...streams.get(video)!.map((p) => p.at));
    let worst = 0;
    if (file.cues.length > 0) {
      for (let k = 1; k <= 10; k++) {
        const target = begin + ((end - begin) * k) / 11;
        reader.seekTo(clusterOffsetForTime(file, target * 1e6, video)!);
        let first = await reader.next();
        while (first && !(first.trackNumber === video && first.isKey)) first = await reader.next();
        expect(first!.timestampUs / 1e6).toBeLessThanOrEqual(target + 0.001);
        worst = Math.max(worst, target - first!.timestampUs / 1e6);
      }
    }
    console.log(JSON.stringify({ file: path.split("/").pop(), duration: file.durationSeconds, cues: file.cues.length, codecs: file.tracks.map((t) => t.codecId).join(" "), packets: [...seen.values(), ...[...pcm.values()].map((p) => p.length)], shifts: [...shift.values()].map((x) => +x.toFixed(6)), maxLeadS: +lead.toFixed(3), worstSeekS: +worst.toFixed(3) }));
  });
}
