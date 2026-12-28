"""Le tableau d'un tour de `banc-lien.sh` : une ligne par lecture. Un second dossier en argument s'affiche à côté (avant → après)."""
import json
import pathlib
import sys


def load(folder):
    return {f.stem: json.loads(f.read_text()) for f in sorted(pathlib.Path(folder).glob("*.json")) if f.name != "titres.json"}


runs = load(sys.argv[1])
after = load(sys.argv[2]) if len(sys.argv) > 2 else None


def cells(b):
    if b is None:
        return ["—"] * 9
    steps = " ".join(f"{float(mbps):g}@{t:.0f}" for t, mbps, _ in b["paliers"]) or "—"
    errors = len(b["erreurs"])
    # Sans aucune image, zéro seconde figée serait le meilleur score du tableau.
    if b["departS"] is None:
        return ["jamais", "—", "—", "—", f"{b['passages']}/{b['retours']}", steps, str(errors), b["lecteur"], str(b.get("charge", "?"))]
    return [f"{b['departS']:.0f}", f"{b['figeS']:.0f}", f"{b['plusLongS']:.0f}", f"{b['horlogeFigeeS']:.0f}", f"{b['passages']}/{b['retours']}", steps, str(errors), b["lecteur"], str(b.get("charge", "?"))]


head = ["lecture", "départ s", "figé s", "max s", "horloge figée s", "allégé/retours", "paliers Mb/s@s", "erreurs", "lecteur", "charge"]
rows = [head]
for name in sorted(set(runs) | set(after or {})):
    line = cells(runs.get(name))
    if after is not None:
        line = [a if a == b else f"{a} → {b}" for a, b in zip(line, cells(after.get(name)))]
    rows.append([name, *line])
widths = [max(len(r[i]) for r in rows) for i in range(len(head))]
for r in rows:
    print("  ".join(c.ljust(w) for c, w in zip(r, widths)).rstrip())
