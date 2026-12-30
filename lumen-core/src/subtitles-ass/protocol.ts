// Ce que le fil principal et le worker de rendu ASS se disent. Un seul fichier pour les deux côtés : un message mal
// formé se voit à la vérification des types, pas à l'écran.

/** Un bloc Matroska tel que libass le reçoit (`ass_process_chunk`) : le texte du bloc, son instant et sa durée en ms. */
export type Chunk = [data: string, startMs: number, durationMs: number];

export type ToWorker =
  | {
      type: "init";
      /** La glue emscripten de JASSUB, chargée par `import()` dans le worker. */
      glueUrl: string;
      wasmUrl: string;
      /** Le module déjà compilé par une ouverture précédente : la reconstruction du lecteur ne recompile rien. */
      module: WebAssembly.Module | null;
      /** Le canevas de la page, transféré ; absent, le worker dessine chez lui et envoie chaque image (`frame`). */
      canvas?: OffscreenCanvas;
      /** La police de repli, sous le nom de famille que libass prendra quand une police manque. */
      fallbackFont: { family: string; data: Uint8Array };
      /** Les plafonds des caches de libass : glyphes (nombre) et images (Mio). */
      glyphLimit: number;
      bitmapLimitMiB: number;
      /** Force le dessin en canevas 2D, sans WebGL (voir `useWebGL` dans index.ts). */
      canvas2d: boolean;
    }
  | { type: "fonts"; fonts: { name: string; data: Uint8Array }[] }
  /** Une piste neuve : l'en-tête seul (piste du conteneur) ou le fichier entier (fichier à part). */
  | { type: "track"; content: string }
  | { type: "chunks"; chunks: Chunk[] }
  /** Plus aucune piste : le canevas se vide. */
  | { type: "drop" }
  | { type: "resize"; width: number; height: number; videoWidth: number; videoHeight: number }
  /** Dessiner l'instant `seconds` (horloge ASS) ; `force` redessine même si libass dit que rien n'a changé. */
  | { type: "render"; id: number; seconds: number; force: boolean }
  | { type: "colorspace"; matrix: string | null; fullRange: boolean | null };

export type FromWorker =
  | { type: "ready"; renderer: string; module: WebAssembly.Module | null }
  | { type: "track"; ok: boolean; events: number }
  | { type: "fonts"; added: number }
  /**
   * L'image dessinée, posée par le fil principal sur un canevas `bitmaprenderer` : le chemin de WebKit. Un canevas de la
   * page transféré au worker (`transferControlToOffscreen`) n'y montrait pas sa première image avant le dessin suivant
   * (page minimale, 30/12/2026) ; une image envoyée paraît du premier coup. Pas ailleurs : elle coûte, dans Chromium et
   * Firefox sans carte graphique, 2 à 6 ms par image changée au lieu de 0,3 à 0,4 (et 50 à 67 ms au lieu de 28 à 43 sur
   * le karaoké chargé du banc).
   */
  | { type: "frame"; bitmap: ImageBitmap }
  | { type: "rendered"; id: number; seconds: number; ms: number; libassMs: number; images: number; changed: boolean; events: number; heapBytes: number }
  | { type: "failed"; code: "load" | "memory" | "render"; message: string };
