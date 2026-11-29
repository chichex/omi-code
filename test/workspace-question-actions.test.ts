import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { OmiInfoModal } from "../src/tui/workspace/modals.ts";

for (const keys of [["\t"], ["\x1b[Z"], ["\t", "\t"], ["\t", "\x1b[Z"]]) test(`detalle: elección explícita ${JSON.stringify(keys)}`, () => {
	const decisions: (boolean | undefined)[] = [];
	const modal = new OmiInfoModal({ title: "Detalle", content: ["Contenido"], confirmLabel: "iniciar trabajo", theme: () => getThemeByName("dark")!, rows: () => 24, redraw() {}, done: (v) => decisions.push(v) });
	assert.match(modal.render(72).map(stripTerminalSequences).join("\n"), /iniciar trabajo.*Cerrar/);
	modal.handleInput("\r"); assert.deepEqual(decisions, [], "Enter sin selección no decide");
	for (const key of keys) modal.handleInput(key);
	modal.handleInput("\r"); assert.deepEqual(decisions, [keys.length === 1 && keys[0] === "\t" ? true : undefined]);
});

for (const confirmLabel of [undefined, "iniciar trabajo"]) test(`detalle: cancelación y cierre informativo · ${confirmLabel}`, () => {
	const decisions: (boolean | undefined)[] = [];
	const modal = new OmiInfoModal({ title: "Detalle", content: [], ...(confirmLabel ? { confirmLabel } : {}), theme: () => getThemeByName("dark")!, rows: () => 24, redraw() {}, done: (v) => decisions.push(v) });
	modal.handleInput("\t"); modal.handleInput("\x1b"); modal.handleInput("\x03");
	assert.deepEqual(decisions, [undefined, undefined]);
	if (!confirmLabel) { modal.handleInput("\r"); assert.deepEqual(decisions, [undefined, undefined, undefined]); }
});

for (const name of ["dark", "light"]) test(`detalle: footer real, scroll íntegro y resize · ${name}`, () => {
	let rows = 24;
	const modal = new OmiInfoModal({ title: "Detalle", content: Array.from({ length: 80 }, (_, i) => `LINE_${i}`), confirmLabel: "iniciar trabajo", theme: () => getThemeByName(name)!, rows: () => rows, redraw() {}, done() { assert.fail("scroll no decide"); } });
	for (const [width, height] of [[72, 24], [36, 16], [99, 32]]) {
		rows = height!; const lines = modal.render(width!);
		assert.ok(lines.length <= Math.floor(rows * .9)); assert.ok(lines.every((line) => visibleWidth(line) <= width!));
		const plain = lines.map(stripTerminalSequences).join("\n");
		assert.match(plain, /iniciar trabajo.*Cerrar/); assert.match(plain, /Tab.*Enter.*Esc/);
		assert.match(plain, /1–\d+\/80/, "la posición sigue visible sin truncar al achicar");
		modal.handleInput("\x1b[F"); assert.match(modal.render(width!).map(stripTerminalSequences).join("\n"), /LINE_79/);
		modal.handleInput("\x1b[H"); assert.match(modal.render(width!).map(stripTerminalSequences).join("\n"), /LINE_0/);
	}
});
