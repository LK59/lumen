import type { ByteSource, HttpByteSource } from "./byteSource";

/**
 * Le même fichier, lu par petites demandes et sans rien changer à la lecture du film : un sous-titre en images de vingt kilo-octets
 * n'a pas à emmener avec lui le mégaoctet de vidéo où il est rangé, ni les six suivants lus d'avance.
 */
const PIECE = 32 * 1024;
const KEPT = 12;

export class ThriftySource implements ByteSource {
  private readonly pieces = new Map<number, Promise<Uint8Array>>();
  constructor(private readonly source: HttpByteSource) {}

  get size(): number {
    return this.source.size;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const end = Math.min(this.size, offset + length);
    if (end <= offset) return new Uint8Array();
    const out = new Uint8Array(end - offset);
    const [first, last] = [Math.floor(offset / PIECE), Math.floor((end - 1) / PIECE)];
    const parts = await Promise.all(Array.from({ length: last - first + 1 }, (_, i) => this.piece(first + i)));
    parts.forEach((part, i) => {
      const at = (first + i) * PIECE;
      const from = Math.max(offset, at);
      out.set(part.subarray(from - at, Math.min(end, at + part.length) - at), from - offset);
    });
    return out;
  }

  private piece(index: number): Promise<Uint8Array> {
    const known = this.pieces.get(index);
    if (known) return known;
    const from = index * PIECE;
    const asked = this.source.readExactly(from, Math.min(this.size, from + PIECE) - 1);
    this.pieces.set(index, asked);
    asked.catch(() => this.pieces.delete(index));
    while (this.pieces.size > KEPT) this.pieces.delete(this.pieces.keys().next().value!);
    return asked;
  }

  close(): void {
    // La source appartient au lecteur.
  }
}
