#!/usr/bin/env python3
"""Resume el estado de un flujo de OMI Flow: step, etapa, PR, rondas, los hallazgos de una ronda y las indicaciones.

Uso:
  flow-state.py N              resumen, con los hallazgos de la última ronda
  flow-state.py N --round 1    los hallazgos de la ronda 1
  flow-state.py N --json       el estado entero

El estado vive en <git-common-dir>/omi/flow/N.json, compartido por el repo principal y sus worktrees.
"""
import argparse
import json
import pathlib
import subprocess
import sys


def state_path(issue: int) -> pathlib.Path:
    here = pathlib.Path(__file__).resolve().parent
    common = subprocess.run(
        ["git", "-C", str(here), "rev-parse", "--path-format=absolute", "--git-common-dir"],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return pathlib.Path(common) / "omi" / "flow" / f"{issue}.json"


def location(finding: dict) -> str:
    path = finding.get("path") or ""
    return f"{path}:{finding['line']}" if path and finding.get("line") else path


def main() -> int:
    parser = argparse.ArgumentParser(description="Resume el estado de un flujo de OMI Flow.")
    parser.add_argument("issue", type=int)
    parser.add_argument("--round", type=int)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    path = state_path(args.issue)
    if not path.exists():
        print(f"sin estado: {path}")
        return 1
    state = json.loads(path.read_text())
    if args.json:
        print(json.dumps(state, ensure_ascii=False, indent=2))
        return 0

    approved = f" · aprobado {state['approved']}" if state.get("approved") else ""
    print(f"flujo #{args.issue} · {state.get('status')} · step {state.get('step')} · etapa {state.get('stage')} · intentos {state.get('attempts')}{approved}")
    if state.get("reason"):
        print(f"motivo: {state['reason']}")
    pr = state.get("pr") or {}
    if pr:
        print(f"PR #{pr.get('number')} {pr.get('url', '')}")
    commit = state.get("commit") or {}
    if commit:
        print(f"commit: {commit.get('sha', '')[:7]} {commit.get('message', '')}")
    if state.get("merge"):
        print(f"merge: {state['merge'].get('commit', '')[:12]}")

    rounds = state.get("rounds") or []
    for item in rounds:
        fix = item.get("fix")
        print(f"ronda {item.get('number')}: {item.get('stage')} · {len(item.get('findings') or [])} hallazgos" + (f" · corrección {fix['sha'][:7]}" if fix else ""))

    chosen = next((r for r in rounds if r.get("number") == args.round), None) if args.round else (rounds[-1] if rounds else None)
    if chosen:
        print(f"\nhallazgos de la ronda {chosen.get('number')}:")
        for missing in chosen.get("missing") or []:
            print(f"  sin revisar · {missing.get('lens')}: {missing.get('reason')}")
        for finding in chosen.get("findings") or []:
            author = (finding.get("comment") or {}).get("author")
            source = f"comentario de @{author}" if author else finding.get("source")
            print(f"- {finding.get('id')} [{finding.get('severity')}] {source} {location(finding)}")
            print(f"    {finding.get('text', '')[:600]}")
            outcome = finding.get("outcome")
            if outcome:
                print(f"    → {'corregido' if outcome.get('fixed') else 'no se cambia'}: {outcome.get('note', '')[:300]}")

    indications = state.get("indications") or []
    if indications:
        print("\nindicaciones (las últimas 5):")
        for item in indications[-5:]:
            where = f"{item.get('step')}" + (f" · ronda {item['round']}" if item.get("round") else "")
            print(f"- {where} · {'entregada' if item.get('delivered') else 'pendiente'}: {item.get('text', '')[:200]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
