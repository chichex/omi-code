import assert from "node:assert/strict";
import { test } from "node:test";
import type { Component } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { PaintedDocument } from "../src/tui/workspace/components.ts";

// rex (y cualquier terminal con OSC 7501) mostraba a OMI quieto mientras trabajaba: el fondo del transcript iba antes de
// la marca OSC 133 de cada mensaje, el renderer de Pi ya no la sacaba y la terminal la leía como un prompt nuevo del shell,
// que termina el estado del programa.
const OSC133_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

test("workspace_program_status: el transcript pintado conserva la marca OSC 133 al principio, donde Pi la saca", () => {
	const theme = getThemeByName("dark")!;
	const message: Component = { render: () => ["\x1b]133;A\x07▌ Vos", "hola", "\x1b]133;B\x07\x1b]133;C\x07fin"], invalidate: () => {} };
	const lines = new PaintedDocument(message, () => theme, () => 0).render(40);
	assert.ok(lines[0]!.startsWith("\x1b]133;A\x07"), "la marca sigue adelante: el salto entre mensajes la encuentra");
	assert.ok(lines[2]!.startsWith("\x1b]133;B\x07\x1b]133;C\x07"));
	// Lo que Pi escribe a la terminal: sin la marca adelante, no queda ninguna en el medio.
	for (const line of lines) assert.doesNotMatch(line.replace(OSC133_PREFIX, ""), /\x1b\]133;/);
	assert.match(lines[1]!, /hola/); assert.notEqual(lines[1], "hola", "el resto se pinta con el fondo de OMI");
});
