#!/bin/sh
# Une lecture sur un lien bridé, dans le vrai jellyfin-web du Jellyfin jetable (`tools/test-jellyfin.sh plugin`).
# Pour tout un tour de mesures sur une branche : `tools/banc-lien.sh`.
#
#   ITEM=<id> PROFIL="0:60,30:8,110:60" plugin/web/navigateur/lien.sh     # les autres réglages : voir lien.mjs
#
# Allume « Lighter version » dans les réglages du plugin de ce serveur-là, et l'y laisse. PORT choisit la voie : deux
# lectures à la fois veulent deux ports, et chacune a son compte et son appareil. Avec un seul compte, la position de
# l'une devenait la reprise de l'autre ; avec un seul appareil, la fin de l'une arrêtait l'encodage de l'autre.
set -eu
cd "$(dirname "$0")/../../.."
. "${JF_DATA:-test-jellyfin}/admin.env"
PORT="${PORT:-18196}"
PW_VERSION="${PW_VERSION:-1.66.1}"
PW_IMAGE="${PW_IMAGE:-mcr.microsoft.com/playwright:v$PW_VERSION-noble}"
PW_DIR="${PW_DIR:-$PWD/${JF_DATA:-test-jellyfin}/pw-$PW_VERSION}"
ME="$(id -u):$(id -g)"
AUTH="Authorization: MediaBrowser Token=\"$JF_TOKEN\""
JSON='Content-Type: application/json'
ID=6f1b0a3e52c84d0e9a7b1c7e5d9a4b20
DEVICE="lumen-banc-$PORT"
curl -sf "$JF_URL/Plugins/$ID/Configuration" -H "$AUTH" | python3 -c 'import sys,json; c=json.load(sys.stdin); c["Lighter"]=True; c["Journal"]=True; print(json.dumps(c))' |
  curl -sf -o /dev/null -X POST "$JF_URL/Plugins/$ID/Configuration" -H "$AUTH" -H "$JSON" -d @-

# Le client de Playwright suit la version de l'image, pas celle du dépôt : il lance les navigateurs de l'image.
if [ ! -d "$PW_DIR/node_modules/playwright-core" ]; then
  mkdir -p "$PW_DIR"
  docker run --rm --name "lumen-banc-npm-$PORT" --user "$ME" -e HOME=/tmp -v "$PW_DIR:/w" -w /w "$PW_IMAGE" \
    npm install --no-audit --no-fund --silent "playwright-core@$PW_VERSION" >/dev/null
fi

# Un compte neuf par lecture : aucune position gardée, aucun réglage d'une autre.
api() { curl -sf -X "$1" "$JF_URL$2" -H "$AUTH" -H "$JSON" ${3:+-d "$3"}; }
field() { python3 -c 'import sys,json
d=json.load(sys.stdin)
for k in sys.argv[1].split("."): d=d[k]
print(d)' "$1"; }
for old in $(api GET /Users | python3 -c 'import sys,json; print(*[u["Id"] for u in json.load(sys.stdin) if u["Name"]==sys.argv[1]])' "$DEVICE"); do api DELETE "/Users/$old" >/dev/null; done
PASS=$(head -c 18 /dev/urandom | base64 | tr -d '/+=')
api POST /Users/New "{\"Name\":\"$DEVICE\",\"Password\":\"$PASS\"}" >/dev/null
LOGIN=$(curl -sf -X POST "$JF_URL/Users/AuthenticateByName" -H "$JSON" -H "Authorization: MediaBrowser Client=\"Jellyfin Web\", Device=\"banc\", DeviceId=\"$DEVICE\", Version=\"1\"" -d "{\"Username\":\"$DEVICE\",\"Pw\":\"$PASS\"}")
TOKEN=$(printf '%s' "$LOGIN" | field AccessToken)
USERID=$(printf '%s' "$LOGIN" | field User.Id)
# Pas de sous-titres d'office : incrusté, un sous-titre ferait encoder l'image dès le départ.
CONF=$(printf '%s' "$LOGIN" | python3 -c 'import sys,json; c=json.load(sys.stdin)["User"]["Configuration"]; c["SubtitleMode"]="None"; print(json.dumps(c))')
api POST "/Users/Configuration?userId=$USERID" "$CONF" >/dev/null

# Dans le réseau du serveur, pas dans celui de l'hôte : là, chaque conteneur démarré ou arrêté sur la machine ajoute ou
# retire une interface, et Chromium abandonne alors toutes ses requêtes d'un coup (ERR_NETWORK_CHANGED). Deux lectures sur
# dix ne partaient pas, sur un module « impossible à charger » (28/12/2026).
docker run --rm --name "lumen-banc-lien-$PORT" --network "container:${JF_NAME:-lumen-test-jellyfin}" --shm-size 2g --cpus "${NAV_CPUS:-3}" --user "$ME" -e HOME=/tmp \
  -v "$PWD/plugin/web/navigateur:/banc/navigateur:ro" -v "$PW_DIR/node_modules:/banc/node_modules:ro" ${OUT_DIR:+-v "$OUT_DIR:/out"} -w /banc \
  -e ITEM -e PROFIL -e GESTES -e DUREE -e NAV -e QUALITE -e NOM -e OUT -e PORT="$PORT" -e DEVICE="$DEVICE" \
  -e JF_URL=http://127.0.0.1:8096 -e JF_TOKEN="$TOKEN" -e JF_USERID="$USERID" \
  -e JF_SERVERID="$(curl -s "$JF_URL/System/Info/Public" | field Id)" \
  "$PW_IMAGE" node navigateur/lien.mjs
