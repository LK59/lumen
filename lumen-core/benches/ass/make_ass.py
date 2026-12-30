#!/usr/bin/env python3
# Écrit les pistes ASS des bancs de sous-titres stylés (benches/ass/README.md) : aucune dépendance.
#
#   python3 make_ass.py <dossier>
#
# styled.ass  : deux styles, positions (\pos, \move, \an7/\an9), karaoké (\k, \kf), panneau dessiné (\p), \clip,
#               rotation, flou, \t, une police jointe (DejaVu Serif) et une police absente (repli).
# sync.ass    : une ligne par image à 25 i/s pendant 120 s (3 000 événements) : le numéro de l'image écrit en code-barres
#               de 10 bits, comme celui que la vidéo porte, pour mesurer l'écart image par image.
# long.ass, long.srt : dix répliques de 6 s qui commencent 1,3 s avant une image clé (images clés toutes les 2 s) :
#               un saut au milieu d'une réplique atterrit après son début.
# heavy.ass   : un karaoké chargé (une syllabe par \k, \t et flou, trois couches), 120 s : le coût du rendu.
import sys
from pathlib import Path

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)

HEAD = """[Script Info]
ScriptType: v4.00+
PlayResX: 1280
PlayResY: 720
WrapStyle: 0
ScaledBorderAndShadow: yes
YCbCr Matrix: None

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
{styles}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""


def ts(cs: int) -> str:
    """Un instant en centièmes, au format ASS."""
    h, cs = divmod(cs, 360000)
    m, cs = divmod(cs, 6000)
    s, cs = divmod(cs, 100)
    return f"{h}:{m:02}:{s:02}.{cs:02}"


def line(layer, start_cs, end_cs, style, text, name="", margins=(0, 0, 0)):
    return f"Dialogue: {layer},{ts(start_cs)},{ts(end_cs)},{style},{name},{margins[0]},{margins[1]},{margins[2]},,{text}\n"


# --- styled.ass -------------------------------------------------------------------------------------------------
styles = "\n".join([
    "Style: Dialogue,DejaVu Serif,54,&H00FFFFFF,&H000000FF,&H00101010,&H80000000,0,0,0,0,100,100,0,0,1,3,2,2,60,60,40,1",
    "Style: Sign,DejaVu Serif,44,&H0000E5FF,&H00FF8000,&H00402000,&H00000000,-1,0,0,0,100,100,2,0,1,4,0,8,40,40,30,1",
    "Style: Missing,Police Absente Quelconque,48,&H00FFC0C0,&H000000FF,&H00000000,&H00000000,0,-1,0,0,100,100,0,0,1,2,0,7,40,40,40,1",
])
events = []
for second in range(0, 20, 4):
    base = second * 100
    events.append(line(0, base + 10, base + 380, "Dialogue", f"Deux styles, une police jointe\\N{{\\i1}}seconde {second}{{\\i0}}", name="A"))
    events.append(line(1, base + 20, base + 390, "Sign", "{\\pos(980,110)\\frz-8}PANNEAU NORD"))
    events.append(line(0, base + 20, base + 390, "Sign", "{\\an7\\pos(60,160)\\p1\\c&H303080&\\alpha&H40&}m 0 0 l 360 0 360 120 0 120{\\p0}"))
    events.append(line(2, base + 20, base + 390, "Sign", "{\\an7\\pos(80,190)\\blur2}Texte sur aplat"))
    events.append(line(0, base + 30, base + 380, "Missing", "Police absente : repli"))
    events.append(line(0, base + 50, base + 350, "Sign", "{\\an9\\move(1240,300,900,300)\\clip(900,280,1240,360)}Défile"))
    events.append(line(0, base + 100, base + 390, "Dialogue", "{\\an5\\pos(640,420)\\k40}ka{\\k40}ra{\\kf60}o{\\kf60}ke {\\k50}chan{\\k50}té"))
    events.append(line(0, base + 100, base + 390, "Sign", "{\\an5\\pos(640,560)\\t(0,2000,\\fscx160\\c&H00FF00&)}Transformation"))
(out / "styled.ass").write_text(HEAD.format(styles=styles) + "".join(events), encoding="utf-8")

# --- sync.ass ---------------------------------------------------------------------------------------------------
# Image k (25 i/s) : présente sur [4k - 2, 4k + 2[ centièmes — une demi-image de part et d'autre de son instant, si bien
# qu'un écart de moins d'une demi-image lit encore k, et qu'un écart d'une image lit k ± 1.
styles = "Style: Bar,DejaVu Serif,20,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1"
events = []
for k in range(25 * 120):
    shapes = "".join(f"m {40 * bit} 0 l {40 * bit + 40} 0 {40 * bit + 40} 40 {40 * bit} 40 " for bit in range(10) if k >> bit & 1)
    shapes = shapes or "m 0 0 l 0 0 0 0"
    events.append(line(0, max(0, 4 * k - 2), 4 * k + 2, "Bar", f"{{\\an7\\pos(0,60)\\p1\\bord0\\shad0}}{shapes}{{\\p0}}"))
(out / "sync.ass").write_text(HEAD.format(styles=styles) + "".join(events), encoding="utf-8")

# --- heavy.ass --------------------------------------------------------------------------------------------------
styles = "Style: Kara,DejaVu Serif,46,&H00FFFFFF,&H00FF40FF,&H00200020,&H00000000,-1,0,0,0,100,100,1,0,1,3,1,8,30,30,40,1"
events = []
syllables = ["ki", "ra", "me", "ku", "yo", "zo", "ra", "no", "hi", "ka", "ri"]
for i in range(1200):  # une ligne toutes les 0,1 s, chacune affichée 3 s : ~30 lignes à l'écran, trois couches chacune
    start = i * 10
    text = "".join(f"{{\\kf{12 + (j % 3) * 4}}}{s}" for j, s in enumerate(syllables))
    y = 60 + (i % 10) * 60
    for layer, extra in ((0, "\\blur3\\3c&H600060&"), (1, "\\t(0,1500,\\frz3)"), (2, "")):
        events.append(line(layer, start, start + 300, "Kara", f"{{\\an8\\pos(640,{y}){extra}}}{text}"))
(out / "heavy.ass").write_text(HEAD.format(styles=styles) + "".join(events), encoding="utf-8")
print("ASS écrits dans", out)

# --- long.ass, long.srt -----------------------------------------------------------------------------------------
# Réplique i (1 à 11) : de 10i − 1,3 s à 10i + 4,7 s. Un saut à 10i + 1 s reprend à l'image clé 10i, après son début.
styles = "Style: Long,DejaVu Serif,48,&H00FFFFFF,&H000000FF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,2,0,2,20,20,40,1"
events = []
srt = []
for i in range(1, 12):
    start, end = 1000 * i - 130, 1000 * i + 470
    events.append(line(0, start, end, "Long", f"LIGNE {i}"))
    clock = lambda cs: f"{cs // 360000:02}:{cs // 6000 % 60:02}:{cs // 100 % 60:02},{cs % 100 * 10:03}"
    srt.append(f"{i}\n{clock(start)} --> {clock(end)}\nLIGNE {i}\n")
(out / "long.ass").write_text(HEAD.format(styles=styles) + "".join(events), encoding="utf-8")
(out / "long.srt").write_text("\n".join(srt), encoding="utf-8")
