#!/bin/sh
# Le tour de mesures du lien faible sur une branche, en une commande : construit le plugin de cette branche, l'installe dans
# le Jellyfin jetable, joue les scénarios dans jellyfin-web, écrit le tableau, et arrête tout — réussi, raté ou interrompu.
#
#   tools/banc-lien.sh <branche>                     # tous les scénarios, tous les passages de $DATA/passages.txt
#   ONLY='chromium-.*-coupure' tools/banc-lien.sh <branche>     # une partie, par le nom « nav-film-scénario »
#   KEEP=1 …                                         # laisse le serveur debout (à arrêter : tools/test-jellyfin.sh down)
#   VOIES=1 …                                        # une lecture à la fois, quand la machine est partagée
#   JF_NAME=… JF_PORT=… PORTS='18198 18199' …        # à côté d'un autre banc : son propre serveur, ses propres voies
#   TOURS=2 …                                        # chaque lecture deux fois
#   SCENARIOS='nom|0:20,30:3|180|40:rendre:0' …      # d'autres scénarios que ceux de référence
#   tools/banc-lien-tableau.py <avant> <après>       # deux dossiers de $DATA/bilans côte à côte
#
# Au plus deux lectures à la fois. Ne construit que ce qui est commité sur la branche. Rien de la bibliothèque n'est écrit
# ici : dans $DATA (test-jellyfin/, hors du dépôt), à remplir une fois :
#   media-root      le dossier des médias sur l'hôte
#   dossiers.txt    les dossiers à monter (voir test-jellyfin.sh)
#   passages.txt    une ligne par couple à jouer : « navigateur clé qualité motif du nom », ex. « firefox lourd max ^Mon Film »
# Sorties : $DATA/bilans/<commit>-<heure>/, une ligne JSON et un journal par lecture, et tableau.txt.
set -eu
cd "$(dirname "$0")/.."
BRANCH="${1:?usage : $0 <branche>}"
export JF_DATA="${JF_DATA:-test-jellyfin}"
DATA="$PWD/$JF_DATA"
MEDIA_ROOT="${MEDIA_ROOT:-$(cat "$DATA/media-root")}"; export MEDIA_ROOT
COMMIT=$(git rev-parse --short "$BRANCH^{commit}")
SRC="$DATA/source"
OUT_DIR="$DATA/bilans/$COMMIT-$(date +%m%d-%H%M)"; export OUT_DIR
mkdir -p "$SRC" "$OUT_DIR"
set -- ${PORTS:-18196 18197}; PORT1=$1; PORT2=$2

# nom|seconde:Mb/s|durée|gestes (facultatif, voir lien.mjs)
SCENARIOS="${SCENARIOS:-20-5-50|0:20,30:5,110:50|190
20-1.5-20|0:20,30:1.5,120:20|210
20-0.8|0:20,30:0.8|180
20-0.5-8|0:20,30:0.5,120:8|210
coupure|0:20,40:0,65:3|180}"

stop() {
  trap - EXIT INT TERM
  for port in $PORT1 $PORT2; do docker rm -f "lumen-banc-lien-$port" >/dev/null 2>&1 || true; done
  [ -n "${KEEP:-}" ] || tools/test-jellyfin.sh down
}
trap stop EXIT
trap 'exit 130' INT TERM

echo "— plugin de $BRANCH ($COMMIT)"
if [ "$(cat "$SRC/.commit" 2>/dev/null)" != "$COMMIT" ]; then
  # Les sources de la branche seules, sur les dépendances déjà installées ; celles-ci repartent quand un verrou change.
  before=$(cat "$SRC/lumen-core/package-lock.json" "$SRC/plugin/web/package-lock.json" 2>/dev/null | md5sum)
  rm -f "$SRC/.commit"
  find "$SRC" -mindepth 1 \( -name node_modules -o -name .nuget \) -prune -o -type f -exec rm -f {} +
  git archive "$COMMIT" | tar -x -C "$SRC"
  [ "$before" = "$(cat "$SRC/lumen-core/package-lock.json" "$SRC/plugin/web/package-lock.json" | md5sum)" ] || rm -rf "$SRC/lumen-core/node_modules" "$SRC/plugin/web/node_modules"
  (cd "$SRC" && plugin/package.sh) > "$OUT_DIR/construction.log" 2>&1 || { tail -30 "$OUT_DIR/construction.log" >&2; exit 1; }
  echo "$COMMIT" > "$SRC/.commit"
fi

echo "— serveur"
PLUGIN_DIST="$SRC/plugin/dist" tools/test-jellyfin.sh plugin
[ -f "$DATA/admin.env" ] || tools/test-jellyfin.sh setup
. "$DATA/admin.env"
curl -sf "$JF_URL/Items?Recursive=true&IncludeItemTypes=Movie,Episode&UserId=$JF_USERID" -H "Authorization: MediaBrowser Token=\"$JF_TOKEN\"" > "$OUT_DIR/titres.json"

# La liste des lectures, puis deux voies qui en prennent une ligne sur deux.
LIST="$OUT_DIR/lectures.txt"
i=0; while [ "$i" -lt "${TOURS:-1}" ]; do i=$((i + 1))
  while read -r nav key quality pattern; do
    [ -n "$nav" ] || continue
    item=$(python3 -c 'import sys,json,re; print(next((i["Id"] for i in json.load(open(sys.argv[1]))["Items"] if re.search(sys.argv[2], i["Name"])), ""))' "$OUT_DIR/titres.json" "$pattern")
    [ -n "$item" ] || { echo "aucun film pour « $key »" >&2; exit 1; }
    printf '%s\n' "$SCENARIOS" | while IFS='|' read -r name profile seconds gestures; do
      run="$nav-$key-$name"
      printf '%s' "$run" | grep -Eqx "${ONLY:-.*}" && echo "$run-$i|$nav|$quality|$item|$profile|$seconds|$gestures"
    done || true
  done < "$DATA/passages.txt"
done > "$LIST"
echo "— $(wc -l < "$LIST") lectures"

lane() {
  awk -v lane="$2" -v lanes="${VOIES:-2}" 'NR % lanes == lane % lanes' "$LIST" | while IFS='|' read -r run nav quality item profile seconds gestures; do
    NOM="$run" NAV="$nav" QUALITE="$quality" ITEM="$item" PROFIL="$profile" DUREE="$seconds" GESTES="$gestures" PORT="$1" OUT="/out/$run.json" plugin/web/navigateur/lien.sh < /dev/null > "$OUT_DIR/$run.log" 2>&1 &&
      echo "  $run : fait" || echo "  $run : ÉCHEC, voir $OUT_DIR/$run.log"
  done
}
lane "$PORT1" 1 & one=$!
# Décalée : deux démarrages ensemble se disputaient le processeur au moment où l'on mesure le premier.
two=; [ "${VOIES:-2}" = 1 ] || { sleep 8; lane "$PORT2" 0 & two=$!; }
wait $one; [ -z "$two" ] || wait $two
rm -rf "${DATA:?}"/transcode/* 2>/dev/null || true
python3 -I tools/banc-lien-tableau.py "$OUT_DIR" | tee "$OUT_DIR/tableau.txt"
echo "— $OUT_DIR"
