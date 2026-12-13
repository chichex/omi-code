#!/usr/bin/env bash
# Espera a que el flujo #N de OMI Flow necesite algo o tenga algo para mirar: una decisión, el comentario de una ronda (de `plan` o de `pr`), una pausa
# o el final. Nada más lo corta: abrir el PR no pide nada (Claude Review corre solo, como un lente de `pr`, y no hay nada que disparar). Después
# imprime el estado y la pantalla.
#
# Uso: watch.sh BLOCK N [MINUTOS]
#   BLOCK    el block de rex de la pestaña donde corre OMI (block:…)
#   N        el número del issue del flujo
#   MINUTOS  tope de espera; 90 por defecto
#
# Correlo en background: avisa al terminar, así no hace falta mirar la pantalla a cada rato.
set -u
block=$1 issue=$2 limit=${3:-90}
here=$(cd "$(dirname "$0")" && pwd)
state="$(git -C "$here" rev-parse --path-format=absolute --git-common-dir)/omi/flow/$issue.json"
status() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("status", ""))' "$state" 2>/dev/null; }
# Cuántas rondas, de `pr` y de `plan`, ya publicaron su comentario: si sube, hay hallazgos para mirar (Claude Review incluido).
commented() {
	python3 -I -c 'import json,sys
s = json.load(open(sys.argv[1]))
rounds = (s.get("rounds") or []) + ((s.get("plan") or {}).get("rounds") or [])
print(sum(1 for r in rounds if r.get("commented")))' "$state" 2>/dev/null || echo 0
}

# La pantalla tarda unos segundos en dejar atrás la pregunta que se acaba de contestar.
sleep 10
end=$(( $(date +%s) + limit * 60 )) why="pasaron $limit min sin novedad" seen=$(commented)
while [ "$(date +%s)" -lt "$end" ]; do
	case "$(status)" in
		paused) why="el flujo se pausó"; break ;;
		done) why="el flujo terminó"; break ;;
	esac
	if [ "$(commented)" -gt "$seen" ]; then why="se publicó el comentario de una ronda"; break; fi
	if ! screen=$(rex capture -b "$block" --trim 2>/dev/null); then why="la pestaña de rex no responde"; break; fi
	# El pie de OMI dice «Esperando decisión» mientras hay una pregunta abierta: de OMI, del Implementador (omi_ask) o el campo de
	# una indicación («c comenta»). Ese último lo abriste vos: mandá la indicación y volvé a correr este script.
	if tail -5 <<<"$screen" | grep -q 'Esperando decisión'; then why="pide una decisión"; break; fi
	sleep 10
done

echo "== $why"
python3 -I "$here/flow-state.py" "$issue"
echo "== pantalla"
rex capture -b "$block" --trim 2>/dev/null | grep -v '^[[:space:]]*$' | tail -40
