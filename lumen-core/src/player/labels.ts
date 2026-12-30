// Les noms des pistes, dans la langue du lecteur (30/12/2026).
//
// La forme est celle des menus de Laterna, réécrite ici : « langue — codec remarquable — canaux » pour le son, « langue — type » pour
// les sous-titres. Ce qu'elle tait est voulu : les codecs ordinaires (AAC, Dolby Digital, Dolby Digital+) ne disent rien au spectateur et
// allongeaient le libellé jusqu'à le couper sur un téléphone ; les canaux ne sont nommés que lorsque leur nombre ne laisse pas de doute
// (cinq canaux sont un 5.0 dans un fichier, un 4.1 dans un autre). Un crochet avec le titre brut n'apparaît que si deux pistes
// s'afficheraient pareil : deux mixages anglais 5.1 d'un même film sont deux masters différents, et le spectateur doit pouvoir choisir.
import type { PlayerTrack } from "../index";

/** Les mots que les libellés emploient, remplaçables avec les autres textes de l'élément. */
export interface LabelWords {
  unknownLanguage: string;
  forced: string;
  hearingImpaired: string;
  imageSubtitle: string;
  /** `{n}` : le rang de la piste, depuis 1. */
  track: string;
}

// Les codes bibliographiques d'ISO 639-2 que Matroska emploie souvent (`fre`, `ger`) et qu'Intl ne reconnaît pas toujours ; les codes
// terminologiques (`fra`, `deu`, `eng`) passent tels quels par `Intl.DisplayNames`.
const BIBLIOGRAPHIC: Record<string, string> = {
  fre: "fr", ger: "de", chi: "zh", cze: "cs", dut: "nl", gre: "el", per: "fa", rum: "ro", slo: "sk", alb: "sq", arm: "hy", baq: "eu",
  bur: "my", geo: "ka", ice: "is", mac: "mk", mao: "mi", may: "ms", wel: "cy", tib: "bo",
};

const UNDETERMINED = new Set(["und", "mis", "zxx", "mul", ""]);

const names = new Map<string, Intl.DisplayNames | null>();
function displayNames(locale: string): Intl.DisplayNames | null {
  if (!names.has(locale)) {
    try {
      names.set(locale, new Intl.DisplayNames([locale], { type: "language" }));
    } catch {
      names.set(locale, null);
    }
  }
  return names.get(locale) ?? null;
}

/** « Anglais », « Français (Canada) » : la langue d'une piste dans celle du lecteur, ou `null` si elle n'est pas dite. */
export function languageName(tag: string | null, locale: string): string | null {
  const clean = (tag ?? "").trim().replace(/_/g, "-");
  const [base, ...rest] = clean.toLowerCase().split("-");
  if (UNDETERMINED.has(base)) return null;
  const code = [BIBLIOGRAPHIC[base] ?? base, ...rest].join("-");
  let name: string | undefined;
  try {
    name = displayNames(locale)?.of(code);
  } catch {
    name = undefined;
  }
  // Intl rend le code lui-même quand il ne le connaît pas : un code brut dit encore quelque chose, mieux que rien.
  const shown = name && name.toLowerCase() !== code.toLowerCase() ? name : clean;
  return shown.charAt(0).toLocaleUpperCase(locale) + shown.slice(1);
}

/** Le codec nommé seulement s'il distingue la piste ; `null` pour AAC, AC-3, E-AC-3 et ce qui ressemble à tout le monde. */
function remarkableCodec(codecId: string): string | null {
  if (codecId === "A_TRUEHD" || codecId === "A_MLP") return "TrueHD";
  if (codecId.startsWith("A_DTS")) return "DTS";
  if (codecId === "A_FLAC") return "FLAC";
  if (codecId.startsWith("A_PCM")) return "PCM";
  if (codecId === "A_OPUS") return "Opus";
  return null;
}

const CHANNELS: Record<number, string> = { 1: "1.0", 2: "2.0", 6: "5.1", 8: "7.1" };

/** Ajoute le titre brut aux libellés qui se répètent, et seulement à eux. */
function disambiguate(labels: string[], tracks: readonly PlayerTrack[], words: LabelWords): string[] {
  const count = new Map<string, number>();
  for (const label of labels) count.set(label, (count.get(label) ?? 0) + 1);
  return labels.map((label, i) => {
    if ((count.get(label) ?? 0) < 2) return label;
    const title = tracks[i].name?.trim();
    return `${label} [${title || words.track.replace("{n}", String(i + 1))}]`;
  });
}

export function audioLabels(tracks: readonly PlayerTrack[], locale: string, words: LabelWords): string[] {
  const labels = tracks.map((track) => {
    const parts = [languageName(track.language, locale) ?? track.name?.trim() ?? words.unknownLanguage];
    const codec = remarkableCodec(track.codecId);
    if (codec) parts.push(codec);
    const channels = CHANNELS[track.channels ?? 0];
    if (channels) parts.push(channels);
    return parts.join(" — ");
  });
  return disambiguate(labels, tracks, words);
}

export function subtitleLabels(tracks: readonly PlayerTrack[], locale: string, words: LabelWords, images: ReadonlySet<number>): string[] {
  const labels = tracks.map((track) => {
    const parts = [languageName(track.language, locale) ?? track.name?.trim() ?? words.unknownLanguage];
    // Le type vient des drapeaux, pas du titre : la moitié des pistes n'ont pas de titre du tout.
    if (track.isForced) parts.push(words.forced);
    else if (track.isHearingImpaired) parts.push(words.hearingImpaired);
    if (images.has(track.number)) parts.push(words.imageSubtitle);
    return parts.join(" — ");
  });
  return disambiguate(labels, tracks, words);
}
