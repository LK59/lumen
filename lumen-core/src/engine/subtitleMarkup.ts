/**
 * Le balisage d'une ligne de sous-titre, retiré — pour les deux façons d'en obtenir une.
 *
 * SubRip et WebVTT portent des balises à chevrons : `<i>`, `<b>`, `<font color="…">`, le
 * `<v Locuteur>` de VTT, et ses repères de karaoké `<00:00:01.000>`. Un lecteur qui dessine ses
 * lignes lui-même dans un paragraphe les afficherait telles quelles — c'était le cas des pistes
 * *internes* au Matroska, tandis que les fichiers posés à côté du film, eux, étaient nettoyés
 * depuis toujours. Deux chemins vers le même écran, un seul qui nettoyait : sur un film, dont les
 * quatre pistes sont du SubRip interne, une réplique en italique s'affichait entourée de ses
 * balises.
 *
 * Un module à soi plutôt qu'une fonction de plus dans `engine.ts`, et ce n'est pas du rangement :
 * `externalSubtitles.ts` n'empruntait au moteur que des *types*, effacés à la compilation. Lui
 * faire importer une valeur y attache le module entier à l'exécution — que les tests des lecteurs
 * remplacent d'un bloc, si bien que le nettoyage devenait `undefined` et qu'un fichier de
 * sous-titres parfaitement valide était rapporté comme indisponible. Une fonction partagée doit
 * pouvoir être partagée sans traîner le moteur derrière elle.
 *
 * Le découpage est volontairement large — tout ce qui tient entre chevrons. Une réplique qui
 * contiendrait « 5 < 10 » et un « > » plus loin y perdrait son milieu ; c'est le comportement des
 * fichiers externes depuis le début, personne ne l'a jamais rencontré, et le resserrer ferait
 * réapparaître les repères de karaoké que ce même découpage retire.
 */
export function stripSubtitleMarkup(text: string, options: { allBraces?: boolean } = {}): string {
  // La position voulue par le fichier, seule chose gardée des blocs d'override : voir
  // `subtitlePlacement`. Le reste — italique, couleur, karaoké — part.
  const align = /\\an([1-9])/i.exec(spansText(text, delimitedSpans(text, "{", "}")))?.[1];
  const withoutTags = withoutSpans(text, delimitedSpans(text, "<", ">"));
  // Les blocs d'override ASS, `{\an8}`, `{\i1}` : ils apparaissaient à l'écran, glissés dans
  // des pistes SubRip (sous-titres forcés d'une série, 22/09/2026). Seuls ceux qui commencent
  // par une barre oblique, dans du SubRip — une accolade peut y être du texte. Dans l'ASS, toute
  // accolade est un bloc (les commentaires aussi).
  const clean = withoutSpans(withoutTags, delimitedSpans(withoutTags, "{", "}", options.allBraces ? undefined : "\\"));
  // Rien à placer quand il ne reste rien à dire : une réplique vide doit rester vide, pour être jetée.
  return align && align !== "2" && clean.trim() ? `{\\an${align}}${clean}` : clean;
}

/**
 * Les plages `ouvrant … premier fermant` d'un texte, dans l'ordre — exactement les correspondances
 * de `/<[^>]*>/g`, de `/\{[^}]*\}/g` et, avec `second`, de `/\{\\[^}]*\}/g` — en une seule passe.
 *
 * Ce sont les expressions qu'on employait, et elles étaient quadratiques (audit de sécurité du
 * 10/12/2026, F56) : sur une suite de `<` sans aucun `>`, chaque position de départ parcourait le texte
 * jusqu'au bout avant d'échouer. Un bloc de sous-titre d'un mégaoctet forgé ainsi — rien ne borne un
 * bloc qu'une grappe — gelait l'onglet de quiconque ouvrait le film, sous-titres éteints compris : le
 * remultiplexeur décode toutes les pistes texte. Ici, un ouvrant sans fermant après lui arrête la
 * recherche : aucun ouvrant plus loin n'en trouvera un non plus, et c'est précisément ce que
 * l'expression concluait, une position après l'autre. Le résultat est identique caractère pour
 * caractère (`subtitleMarkup-lineaire.test.ts` le compare aux anciennes expressions).
 */
function delimitedSpans(text: string, open: string, close: string, second?: string): [number, number][] {
  const spans: [number, number][] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(open, from);
    if (start < 0) break;
    if (second !== undefined && text[start + 1] !== second) {
      from = start + 1;
      continue;
    }
    const end = text.indexOf(close, start + (second === undefined ? 1 : 2));
    if (end < 0) break;
    spans.push([start, end + 1]);
    from = end + 1;
  }
  return spans;
}

/**
 * Un texte ASS sans ses dessins : ce qui suit un bloc `{\p1}` (ou un autre chiffre non nul) jusqu'au bloc `{\p0}`
 * est une suite de commandes vectorielles (« m 0 0 l 100 0 … »), pas des mots. Elles s'affichaient telles quelles
 * et, deux lignes au plus tenant à l'écran, chassaient la vraie réplique (24/12/2026). `\pos` et `\pbo` ne sont
 * pas suivis d'un chiffre ; dans un bloc, le dernier `\p` l'emporte. Les blocs restent : la position s'y lit.
 */
function withoutDrawings(text: string): string {
  if (!text.includes("\\p")) return text;
  let out = "";
  let at = 0;
  let drawing = false;
  for (const [start, end] of delimitedSpans(text, "{", "}")) {
    if (!drawing) out += text.slice(at, start);
    const block = text.slice(start, end);
    out += block;
    at = end;
    for (const m of block.matchAll(/\\p(\d+)/g)) drawing = Number(m[1]) > 0;
  }
  return drawing ? out : out + text.slice(at);
}

/** Le texte sans ces plages — ce que rendait `replace(expression, "")`. */
function withoutSpans(text: string, spans: readonly [number, number][]): string {
  if (spans.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [start, end] of spans) {
    out += text.slice(at, start);
    at = end;
  }
  return out + text.slice(at);
}

/** Ces plages mises bout à bout — ce que rendait `match(expression)?.join("") ?? ""`. */
function spansText(text: string, spans: readonly [number, number][]): string {
  let out = "";
  for (const [start, end] of spans) out += text.slice(start, end);
  return out;
}

/**
 * Où poser une ligne : en haut quand le fichier le demande (`\an7`, `\an8`, `\an9`), en bas sinon.
 *
 * Les sous-titres forcés qui traduisent un texte à l'image — un panneau, un titre de livre — sont
 * souvent placés en haut, pour ne pas le cacher. `stripSubtitleMarkup` garde cette seule
 * indication, en tête de ligne ; elle est lue ici, au moment de dessiner, et retirée du texte.
 */
export function subtitlePlacement(text: string): { text: string; top: boolean } {
  const match = /^\{\\an([1-9])\}/.exec(text);
  if (!match) return { text, top: false };
  return { text: text.slice(match[0].length), top: ["7", "8", "9"].includes(match[1]) };
}

/** Au plus deux répliques à la fois : au-delà, les lignes couvrent l'image plus qu'elles n'aident. */
export const MAX_SIMULTANEOUS_CUES = 2;

/**
 * Ce qu'on écrit quand plusieurs répliques couvrent le même instant — le seul endroit qui en décide.
 *
 * Deux personnes qui parlent en même temps, ou un panneau traduit pendant un dialogue, sont deux
 * répliques qui se chevauchent. Chaque lecteur n'en montrait qu'une, et pas la même : le premier
 * trouvé pour les pistes du fichier, le dernier commencé pour un fichier à côté (relu le
 * 24/09/2026). Elles s'affichent ensemble, dans l'ordre où elles sont apparues, deux au plus.
 *
 * La place : en haut seulement si toutes le demandent. Un panneau en haut et un dialogue en bas
 * ne peuvent pas être dessinés aux deux endroits par un seul paragraphe ; en bas, les deux restent
 * lisibles, et le dialogue ne monte pas cacher le haut de l'image.
 */
export function simultaneousText(covering: readonly { startSeconds: number; text: string }[]): string | null {
  if (covering.length === 0) return null;
  if (covering.length === 1) return covering[0].text;
  // Le même texte deux fois n'est pas deux répliques : une piste ASS qui superpose des couches, ou
  // un passage relu que quelqu'un aurait gardé en double.
  const seen = new Set<string>();
  const distinct = [...covering]
    .sort((a, b) => a.startSeconds - b.startSeconds)
    .filter((cue) => (seen.has(cue.text) ? false : (seen.add(cue.text), true)));
  const shown = distinct.slice(0, MAX_SIMULTANEOUS_CUES);
  const placed = shown.map((cue) => subtitlePlacement(cue.text));
  const text = placed.map((line) => line.text).join("\n");
  return placed.every((line) => line.top) ? `{\\an8}${text}` : text;
}


/** Une réplique, déjà décodée en texte et placée dans le temps, en secondes. */
export interface SubtitleCue {
  startSeconds: number;
  endSeconds: number;
  text: string;
}

const NAMED_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", lrm: "\u200e", rlm: "\u200f" };

/**
 * Les échappements du WebVTT, rendus en caractères. Jellyfin convertit chaque fichier à côté du film
 * en WebVTT et y échappe `&`, `<` et `>` comme la norme le demande ; le lecteur, qui dessine ses lignes
 * lui-même, les affichait tels quels — un film
 * et sur une série des « &lt;couleur de police=" » (chasse du 18/11/2026). Un `<track>`
 * du navigateur les décode de lui-même ; ici, c'est à nous. Une entité inconnue reste telle quelle.
 */
export function decodeCueEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/**
 * Un bloc WebVTT, rendu en texte. Deux rangements existent : `S_TEXT/WEBVTT` (Matroska) ne met que la réplique dans le bloc ;
 * `D_WEBVTT/…` (WebM, celui qu'écrit ffmpeg) la fait précéder de deux lignes, l'identifiant et les réglages, souvent vides.
 * Laissées, elles s'afficheraient au-dessus de la réplique. Les échappements se décodent après le retrait des balises :
 * un « &lt;b&gt; » est du texte.
 */
function webvttText(raw: string, codecId: string): string {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const said = codecId.startsWith("D_WEBVTT/") ? lines.slice(2) : lines;
  return decodeCueEntities(stripSubtitleMarkup(said.join("\n"))).trim();
}

/**
 * Les sous-titres texte que le lecteur dessine lui-même. ASS et SSA n'y sont que pour leurs mots :
 * le style, la position et les polices embarquées sont laissés, ce qui ne se voit pas sur un
 * dialogue ordinaire et fait d'un panneau placé une ligne en bas comme les autres. Les proposer
 * nettoyés vaut mieux que priver 218 fichiers de leurs sous-titres pour leur mise en forme — voir
 * `subtitleText`.
 */
export const TEXT_SUBTITLE_CODECS = new Set(["S_TEXT/UTF8", "S_TEXT/ASCII", "S_TEXT/ASS", "S_TEXT/SSA", "S_TEXT/WEBVTT", "D_WEBVTT/SUBTITLES", "D_WEBVTT/CAPTIONS"]);

/** Les pistes d'images que le moteur sait dessiner (`imageSubtitles.ts`) : Blu-ray et DVD. Pas le DVB de la télévision. */
export const isImageSubtitleCodec = (codecId: string): boolean => codecId === "S_HDMV/PGS" || isVobSubCodec(codecId);
export const isVobSubCodec = (codecId: string): boolean => codecId === "S_VOBSUB";

/**
 * Le texte affichable d'un bloc de sous-titre.
 *
 * Un bloc SRT est la réplique elle-même, balises comprises : `<i>`, `<b>`, `<font color="…">`.
 * Elles sont retirées, sans quoi le lecteur, qui dessine ses lignes dans un paragraphe, les
 * afficherait — ce que faisaient les quatre pistes SubRip internes d'un film. Un bloc ASS de
 * Matroska porte huit champs avant le texte (ReadOrder, Layer, Style, Name, MarginL, MarginR,
 * MarginV, Effect — la ligne Dialogue d'un fichier .ass en a neuf, mais Matroska en retire les
 * temps et ajoute ReadOrder), d'où le texte pris après la huitième virgule, avec des balises en
 * ligne comme {\i1}. Elles partent aussi : la mise en page est hors de portée, mais
 * jeter la piste pour son style laisserait 218 fichiers de cette bibliothèque sans sous-titres
 * alors que le texte est là.
 *
 * Vivait dans `engine.ts` avec le lecteur canevas, retiré le 24/09/2026 ; le remultiplexeur s'en
 * servait déjà.
 */
export function subtitleText(raw: string, codecId: string): string {
  if (codecId === "S_TEXT/WEBVTT" || codecId.startsWith("D_WEBVTT/")) return webvttText(raw, codecId);
  if (codecId !== "S_TEXT/ASS" && codecId !== "S_TEXT/SSA") {
    return stripSubtitleMarkup(raw).trim();
  }
  const fields = raw.split(",");
  const text = fields.length > 8 ? fields.slice(8).join(",") : raw;
  return stripSubtitleMarkup(withoutDrawings(text).replace(/\\N/gi, "\n").replace(/\\h/gi, " "), { allBraces: true }).trim();
}
