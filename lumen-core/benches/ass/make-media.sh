#!/bin/sh
# Fabrique les fichiers des bancs de sous-titres stylés (benches/ass/README.md), et les images de référence de
# ffmpeg/libass aux instants comparés. Il faut ffmpeg (avec libass, libx264, libx265, libopus), mkvmerge et python3.
#
#   sh benches/ass/make-media.sh <dossier> <police de repli lumen-ass-font.woff2>
#
# Une police libre jointe aux films : DejaVu Serif (licence Bitstream Vera), cherchée dans /usr/share/fonts.
set -eu
OUT=$1
FALLBACK=$2
HERE=$(dirname "$0")
mkdir -p "$OUT/fonts" "$OUT/ref"
python3 "$HERE/make_ass.py" "$OUT"
SERIF=$(fc-match -f '%{file}' 'DejaVu Serif:style=Book')
cp "$SERIF" "$OUT/fonts/DejaVuSerif.ttf"
# La même police de repli que le moteur : ffmpeg (fontconfig) et libass dans le navigateur remplacent la police absente
# par la même, et la comparaison ne mesure que le rendu.
cp "$FALLBACK" "$OUT/fonts/LiberationSans.woff2"
cat > "$OUT/fonts.conf" <<CONF
<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig><dir>$OUT/fonts</dir><cachedir>$OUT/fc-cache</cachedir>
<alias><family>sans-serif</family><prefer><family>Liberation Sans</family></prefer></alias>
<match target="pattern"><edit name="family" mode="append" binding="weak"><string>Liberation Sans</string></edit></match></fontconfig>
CONF
export FONTCONFIG_FILE="$OUT/fonts.conf"
X264="-c:v libx264 -preset fast -bf 3 -g 50 -pix_fmt yuv420p -colorspace bt709 -color_primaries bt709 -color_trc bt709"
TONE="-f lavfi -i sine=frequency=440:sample_rate=48000"
TONE2="-f lavfi -i sine=frequency=880:sample_rate=48000"

# styled : fond gris uni (la comparaison ne voit que les sous-titres), 20 s, une piste SubRip à côté.
ffmpeg -v error -y -f lavfi -i "color=c=0x808080:s=1280x720:r=25:d=20" $TONE -t 20 $X264 -c:a libopus -b:a 64k "$OUT/styled-av.mkv"
printf '1\n00:00:00,500 --> 00:00:03,000\nTexte simple\n' > "$OUT/plain.srt"
mkvmerge -q -o "$OUT/styled.mkv" "$OUT/styled-av.mkv" --language 0:fr "$OUT/styled.ass" --language 0:fr "$OUT/plain.srt" \
  --attachment-mime-type font/ttf --attach-file "$OUT/fonts/DejaVuSerif.ttf"
cp "$OUT/styled.ass" "$OUT/external.ass"

# sync : le numéro de l'image en code-barres de 10 bits en haut de l'image (blanc = 1), et le même dessiné par la piste
# ASS juste dessous ; deux pistes son (le changement reconstruit le lecteur). 120 s, 3 000 événements.
BAR="geq=lum='if(lt(Y,40),if(lt(X,400),if(mod(floor(N/pow(2,floor(X/40))),2),235,16),128),128)':cb=128:cr=128"
ffmpeg -v error -y -f lavfi -i "color=c=0x808080:s=1280x720:r=25:d=120" $TONE $TONE2 -vf "$BAR" -t 120 -map 0 -map 1 -map 2 $X264 -c:a libopus -b:a 64k "$OUT/sync-av.mkv"
mkvmerge -q -o "$OUT/sync.mkv" "$OUT/sync-av.mkv" "$OUT/sync.ass" --attachment-mime-type font/ttf --attach-file "$OUT/fonts/DejaVuSerif.ttf"
# player : sync.mkv avec, en plus de la piste ASS, un SubRip « TEXTE SIMPLE » tout le long (banc player.mjs : passer de
# l'une à l'autre dans le menu de <lumen-player>).
printf '1\n00:00:00,000 --> 00:02:00,000\nTEXTE SIMPLE\n' > "$OUT/player.srt"
mkvmerge -q -o "$OUT/player.mkv" -S "$OUT/sync.mkv" --track-name 0:ASS "$OUT/sync.ass" --track-name 0:SRT "$OUT/player.srt"
# La même en HEVC (Firefox et WebKit : Chromium de Playwright ne le lit pas) : un décalage de présentation plus long.
ffmpeg -v error -y -f lavfi -i "color=c=0x808080:s=1280x720:r=25:d=30" $TONE -vf "$BAR" -t 30 -c:v libx265 -preset fast -x265-params bframes=4:keyint=50:log-level=error -tag:v hvc1 -pix_fmt yuv420p -c:a libopus -b:a 64k "$OUT/sync-hevc-av.mkv"
mkvmerge -q -o "$OUT/sync-hevc.mkv" "$OUT/sync-hevc-av.mkv" "$OUT/sync.ass"

# heavy : un karaoké chargé, pour le coût du rendu.
ffmpeg -v error -y -f lavfi -i "color=c=0x404040:s=1280x720:r=25:d=120" $TONE -t 120 $X264 -c:a libopus -b:a 64k "$OUT/heavy-av.mkv"
mkvmerge -q -o "$OUT/heavy.mkv" "$OUT/heavy-av.mkv" "$OUT/heavy.ass" --attachment-mime-type font/ttf --attach-file "$OUT/fonts/DejaVuSerif.ttf"

# long : des répliques longues commencées avant l'image clé où un saut reprend (images clés toutes les 2 s), en ASS
# et en SubRip, et le même fichier multiplexé par ffmpeg (son index ne nomme pas forcément les blocs de sous-titres).
ffmpeg -v error -y -f lavfi -i "color=c=0x808080:s=1280x720:r=25:d=120" $TONE -vf "noise=alls=30:allf=t" -t 120 $X264 -b:v 4M -maxrate 4M -bufsize 8M -c:a libopus -b:a 64k "$OUT/long-av.mkv"
mkvmerge -q -o "$OUT/long.mkv" "$OUT/long-av.mkv" "$OUT/long.ass" "$OUT/long.srt"
ffmpeg -v error -y -i "$OUT/long-av.mkv" -i "$OUT/long.ass" -i "$OUT/long.srt" -map 0 -map 1 -map 2 -c copy "$OUT/long-ffmpeg.mkv"

# broken : styled.mkv dont l'en-tête ASS a perdu ses sections (mêmes longueurs, octets remplacés) : libass le refuse.
python3 - "$OUT/styled.mkv" "$OUT/broken.mkv" <<'PY'
import sys
data = open(sys.argv[1], "rb").read()
for word in (b"[Script Info]", b"[V4+ Styles]", b"[Events]", b"ScriptType: v4.00+"):
    data = data.replace(word, b"#" * len(word), 1)
open(sys.argv[2], "wb").write(data)
PY

# Les références : ffmpeg + libass sur styled.mkv aux instants comparés, en 1280×720, en 640×360 (stockage 1280×720,
# comme le moteur) et en 2560×1440 (écran à densité 2). Dessinées en RGB (`format=rgb24` avant `subtitles`) : dans le
# YUV 4:2:0 de la vidéo, la couleur des lettres serait sous-échantillonnée et la comparaison mesurerait cela.
for T in 0.52 1.20 2.08 2.80 3.60 5.40; do
  ffmpeg -v error -y -i "$OUT/styled.mkv" -an -vf "format=rgb24,subtitles=$OUT/styled.mkv" -ss $T -frames:v 1 -update 1 "$OUT/ref/styled-1280-$T.png"
done
for T in 1.20 2.80; do
  ffmpeg -v error -y -i "$OUT/styled.mkv" -an -vf "scale=640:360,format=rgb24,subtitles=$OUT/styled.mkv:original_size=1280x720" -ss $T -frames:v 1 -update 1 "$OUT/ref/styled-640-$T.png"
  ffmpeg -v error -y -i "$OUT/styled.mkv" -an -vf "scale=2560:1440,format=rgb24,subtitles=$OUT/styled.mkv:original_size=1280x720" -ss $T -frames:v 1 -update 1 "$OUT/ref/styled-2560-$T.png"
done
rm -f "$OUT"/*-av.mkv
ls -l "$OUT"
