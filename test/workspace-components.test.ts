import assert from "node:assert/strict";
import { test } from "node:test";
import { Container, stripTerminalSequences, Text } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { PaintedDocument } from "../src/tui/workspace/components.ts";

const theme = getThemeByName("dark")!;

// Pi 1.7.0 cachea el render de un Container: rellenar sobre ese arreglo lo ensuciaba para el frame siguiente.
test("workspace_el relleno del transcript sigue al alto disponible sin ensuciar el render cacheado de Pi", () => {
	const document = new Container();
	document.addChild(new Text("uno", 0, 0));
	let minimum = 6;
	const painted = new PaintedDocument(document, () => theme, () => minimum);
	assert.equal(painted.render(40).length, 6);
	minimum = 2;
	const lines = painted.render(40);
	assert.equal(lines.length, 2, "el dock creció: el relleno se achica");
	assert.equal(stripTerminalSequences(lines[0]!).trim(), "uno");
	assert.equal(document.render(40).length, 1, "el documento de Pi no recibe el relleno");
});
