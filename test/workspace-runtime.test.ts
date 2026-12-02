import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/io.ts";
import { exerciseWorkspace, plainTerminal } from "./helpers/workspace-pty.ts";

test("workspace_TUI real: layout, tabla de perfiles, vistas, métricas, settings, reload y resize",  { skip: process.platform === "win32", timeout: 25000 }, async (t) => {
	const home = await tempDir(t);
	const binary = fileURLToPath(new URL("../bin/omi.ts", import.meta.url));
	const result = await exerciseWorkspace(process.execPath, [binary, "--no-extensions", "--no-context-files", "--no-skills", "--offline"], home, { ...process.env, HOME: home, OMI_HOME: "" });
	assert.equal(result.code, 0, result.output);
	const plain = plainTerminal(result.output);
	assert.match(plain, /omi code/);
	assert.match(plain, /¿Qué hacemos en/);
	assert.match(plain, /SUBAGENTES/); assert.match(plain, /Sin subagentes activos/);
	assert.match(plain, /SESIÓN/);
	assert.match(plain, /Modelo:/);
	assert.match(plain, /[●○]{10}/); assert.doesNotMatch(plain, /█{30}/);
	assert.doesNotMatch(plain, /\[Extensions\]|<inline:omi-|Update Available|pi update/);
	// Ctrl+L ya no abre un selector de modelo: abre la tabla de perfiles, que es donde se elige el orquestador.
	assert.match(plain, /▌ Perfiles de modelos/); assert.match(plain, /Ctrl\+S guardar/); assert.match(plain, /Todavía no hay perfiles/); assert.doesNotMatch(plain, /Elegir modelo · OMI/);
	assert.match(plain, /OMI · Comandos/); assert.match(plain, /Ventana de contexto/);
	assert.match(plain, /Cambios locales/);
	assert.match(plain, /Issues abiertos/); assert.match(plain, /PRs abiertos/); assert.match(plain, /PROYECTO OMI/);
	assert.doesNotMatch(plain, /Entregas|ENTREGAS/);
	assert.match(plain, /[┌├]─ GITHUB ACTIONS/); assert.match(plain, /Claude reviews/); assert.match(plain, /Releases/);
	assert.match(plain, /Ctrl 1–6 vistas/);
	assert.match(plain, /Ubicación de trabajo/);
	assert.match(plain, /Recursos · equipo donde corre OMI/);
	assert.match(plain, /CPU total/);
	assert.doesNotMatch(plain, /Extension error|TypeError|not compatible|no compatible|exceeds terminal width|Maximum call stack/);
});
