#!/usr/bin/env bash
# Espera a que el flujo #N de OMI Flow necesite algo: una decisión, una pausa, el final o que se abra su PR (con `pr.auto` en true no hay
# pregunta que lo anuncie; Claude Review corre solo, como un lente de `pr`: no hay nada que disparar). Después imprime el estado y la pantalla.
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
pr() { python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pr") or {}).get("number", ""))' "$state" 2>/dev/null; }
# El PR que ya tenía el flujo al arrancar: avisa sólo de uno nuevo.
opened=$(pr)

# La pantalla tarda unos segundos en dejar atrás la pregunta que se acaba de contestar.
sleep 10
end=$(( $(date +%s) + limit * 60 )) why="pasaron $limit min sin novedad"
while [ "$(date +%s)" -lt "$end" ]; do
	case "$(status)" in
		paused) why="el flujo se pausó"; break ;;
		done) why="el flujo terminó"; break ;;
	esac
	if [ -z "$opened" ] && now=$(pr) && [ -n "$now" ]; then why="se abrió el PR #$now"; break; fi
	if ! screen=$(rex capture -b "$block" --trim 2>/dev/null); then why="la pestaña de rex no responde"; break; fi
	# El pie de OMI dice «Esperando decisión» mientras hay una pregunta abierta: de OMI, del Implementador (omi_ask) o el campo de
	# una indicación.
	if tail -5 <<<"$screen" | grep -q 'Esperando decisión'; then why="pide una decisión"; break; fi
	sleep 10
done

echo "== $why"
python3 -I "$here/flow-state.py" "$issue"
echo "== pantalla"
rex capture -b "$block" --trim 2>/dev/null | grep -v '^[[:space:]]*$' | tail -40
