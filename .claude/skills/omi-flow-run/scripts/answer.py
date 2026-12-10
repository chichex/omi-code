#!/usr/bin/env python3
"""Contesta la pregunta abierta de OMI Flow en una pestaña de rex.

Mueve la selección hasta la opción y la elige. Con --text, después de «Sí, con una indicación» escribe la indicación y la envía.
Antes de tocar nada verifica que OMI espere una decisión y que la pregunta en pantalla sea la esperada: si la pantalla cambió,
no contesta otra cosa.

Uso:
  answer.py BLOCK --expect "¿Abro el PR draft?" --option "Sí"
  answer.py BLOCK --expect "¿Lo corrijo?" --option "Sí, con una indicación" --text "Corregí además lo de Claude Review: …"
"""
import argparse
import subprocess
import sys
import time


def screen(block: str) -> str:
    return subprocess.run(["rex", "capture", "-b", block, "--trim", "--unwrap"], capture_output=True, text=True, check=True).stdout


def key(block: str, name: str) -> None:
    subprocess.run(["rex", "send-key", "-b", block, name], capture_output=True, check=True)


def bottom(text: str, count: int = 30) -> list[str]:
    return [line.strip() for line in text.splitlines() if line.strip()][-count:]


def selected(text: str) -> str | None:
    """La opción marcada: la última línea que empieza con «→» al pie de la pantalla, donde está la pregunta."""
    marked = [line[1:].strip() for line in bottom(text) if line.startswith("→")]
    return marked[-1] if marked else None


def main() -> int:
    parser = argparse.ArgumentParser(description="Contesta la pregunta abierta de OMI Flow en rex.")
    parser.add_argument("block")
    parser.add_argument("--expect", required=True, help="texto de la pregunta, por ejemplo «¿Mergeo el PR?»")
    parser.add_argument("--option", required=True, help="la opción, tal como se ve: Sí, Sí, con una indicación, No")
    parser.add_argument("--text", help="la indicación, para «Sí, con una indicación»")
    args = parser.parse_args()

    now = screen(args.block)
    if not any("Esperando decisión" in line for line in bottom(now, 5)):
        sys.exit("OMI no está esperando una decisión: no toco nada.")
    if not any(args.expect in line for line in bottom(now)):
        sys.exit(f"La pregunta en pantalla no es «{args.expect}»: no toco nada.")

    found = selected(now) == args.option
    # La lista puede no dar la vuelta: se prueba hacia abajo y después hacia arriba.
    for direction in ("down", "up"):
        for _ in range(8):
            if found:
                break
            key(args.block, direction)
            time.sleep(0.4)
            now = screen(args.block)
            found = selected(now) == args.option
        if found:
            break
    if not found:
        sys.exit(f"No encontré la opción «{args.option}» (marcada: «{selected(now)}»): no elegí nada.")
    key(args.block, "enter")
    if not args.text:
        print(f"Elegí «{args.option}» en «{args.expect}».")
        return 0

    # El campo es de una línea: un salto de línea lo enviaría a la mitad.
    text = " ".join(args.text.split())
    for _ in range(25):
        time.sleep(0.4)
        now = screen(args.block)
        if any(line.startswith("Tu indicación") for line in bottom(now, 10)):
            break
    else:
        sys.exit("Elegí la opción pero no apareció el campo de la indicación: revisá la pantalla.")
    subprocess.run(["rex", "send", "-b", args.block, text], capture_output=True, check=True)
    time.sleep(0.6)
    if text[-20:] not in screen(args.block).replace("\n", ""):
        sys.exit("No veo la indicación en el campo: no la envío. Revisá la pantalla.")
    key(args.block, "enter")
    print(f"Elegí «{args.option}» en «{args.expect}» y envié la indicación ({len(text)} caracteres).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
