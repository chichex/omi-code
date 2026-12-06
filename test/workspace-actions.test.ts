import assert from "node:assert/strict";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { actionRunLine, actionsPanel, readActionRuns, runAge, type ActionRun } from "../src/tui/workspace/github-actions.ts";
import type { GitSnapshot } from "../src/tui/workspace/data.ts";
import { actionsDetail } from "../src/tui/workspace/details.ts";
import { SEMANTICS, type Semantic } from "../src/tui/workspace/semantics.ts";

const now = Date.parse("2026-11-10T12:00:00Z");
const run: ActionRun = { id: 42, name: "feat/herdr-status", status: "completed", conclusion: "success", createdAt: "2026-11-10T11:18:00Z", url: "https://github.com/test/repo/actions/runs/42" };

test("workspace_Actions lee tres runs por workflow, de todo el repo y también con HEAD separado", async () => {
	const git = { root: "/repo", detached: true } as GitSnapshot;
	for (const [group, workflow] of [["reviews", "claude-review.yml"], ["releases", "release.yml"]] as const) {
		const signal = new AbortController().signal;
		const result = await readActionRuns(git, group, signal, async (command, args, cwd, receivedSignal) => {
			assert.equal(command, "gh"); assert.equal(cwd, "/repo"); assert.equal(receivedSignal, signal);
			assert.deepEqual(args.slice(0, 6), ["run", "list", "--workflow", workflow, "--limit", "3"]);
			assert.ok(!args.includes("--branch"));
			return { code: 0, stdout: JSON.stringify([{ databaseId: 42, displayTitle: run.name, status: run.status, conclusion: run.conclusion, createdAt: run.createdAt, url: run.url }]) };
		});
		assert.deepEqual(result, [run]);
	}
	assert.deepEqual(await readActionRuns(git, "reviews", undefined, async () => ({ code: 0, stdout: "[]" })), []);
	for (const response of [{ code: 1, stdout: "" }, { code: 0, stdout: "[]", truncated: true }, { code: 0, stdout: "{}" }, { code: 0, stdout: "[null]" }, { code: 0, stdout: '[{"databaseId":0,"status":"completed"}]' }]) {
		await assert.rejects(readActionRuns(git, "reviews", undefined, async () => response));
	}
});

test("workspace_Actions conserva edad a la derecha, estados reales y ancho con Unicode y controles", () => {
	for (const name of ["dark", "light"]) {
		const theme = getThemeByName(name)!;
		for (const [status, conclusion, icon] of [["completed", "success", "✓"], ["completed", "failure", "✗"], ["in_progress", "", "●"], ["queued", "", "◷"], ["completed", "cancelled", "−"], ["completed", "skipped", "−"], ["completed", "", "−"]]) {
			for (const width of [0, 1, 4, 8, 26, 50]) {
				const row = actionRunLine(theme, { ...run, name: "漢字🙂".repeat(30) + "\x1b\n", status: status!, conclusion: conclusion! }, width, now);
				assert.equal(visibleWidth(row), width);
				assert.doesNotMatch(stripTerminalSequences(row), /\x1b|\n/);
				if (width >= 9) { assert.ok(stripTerminalSequences(row).startsWith(icon!)); assert.match(stripTerminalSequences(row), /42m$/); }
			}
		}
		const panel = actionsPanel(theme, { reviews: { runs: [run] }, releases: { runs: [{ ...run, name: "v0.4.0" }] } }, 30, 3, now);
		assert.ok(panel.every((row) => visibleWidth(row) === 30));
		assert.match(panel.map(stripTerminalSequences).join("\n"), /▌ GITHUB ACTIONS.*\n.*Claude reviews.*\n.*✓ feat\/herdr-status.*  42m.*\n.*Releases.*\n.*✓ v0\.4\.0.*  42m/s);
		assert.doesNotMatch(panel.map(stripTerminalSequences).join("\n"), /[┌┐└┘│]/, "sin un segundo marco que robe ancho");
		for (const width of [0, 1, 4, 8, 16, 30]) for (const count of [0, 1, 2, 3]) {
			const rows = actionsPanel(theme, { reviews: { runs: [run, run, run] }, releases: { runs: [run, run, run] } }, width, count, now);
			assert.ok(rows.every((row) => visibleWidth(row) === width));
			if (count === 0) assert.equal(rows.length, 3, "un resumen por workflow en terminales bajas");
		}
		const long = stripTerminalSequences(actionRunLine(theme, { ...run, name: "Merge pull request #123 from a very long branch" }, 30, now));
		assert.match(long, /^✓ Merge pull request.*…  42m$/);
		const compact = actionsPanel(theme, { reviews: { runs: [run] }, releases: { runs: [] } }, 30, 0, now).map(stripTerminalSequences).join("\n");
		assert.match(compact, /Claude reviews.*✓ 42m/); assert.match(compact, /Releases.*Sin runs/);
		for (const [error, expected] of [["Offline", "Offline"], ["Proyecto sin confianza", "Sin confianza"], ["Sin repositorio Git", "Sin repo Git"], ["No disponible", "No disponible"]] as const) {
			const rows = actionsPanel(theme, { reviews: { error }, releases: { error } }, 30, 0, now).map(stripTerminalSequences).join("\n");
			assert.ok(rows.includes(`Claude reviews${" ".repeat(30 - 14 - expected.length)}${expected}`));
		}
		const stale = actionsPanel(theme, { reviews: { runs: [run], error: "No disponible" }, releases: { error: "Offline" } }, 30).map(stripTerminalSequences).join("\n");
		assert.match(stale, /Datos desactualizados/); assert.match(stale, /feat\/herdr-status/); assert.match(stale, /Offline/); assert.doesNotMatch(stale, /Sin ejecuciones/);
		const empty = actionsPanel(theme, { reviews: { runs: [] }, releases: {} }, 30).map(stripTerminalSequences).join("\n");
		assert.match(empty, /Sin ejecuciones/); assert.match(empty, /Consultando/);
	}
	for (const [date, expected] of [["invalid", "—"], ["2026-11-10T12:01:00Z", "ahora"], ["2026-11-10T11:18:00Z", "42m"], ["2026-11-10T10:00:00Z", "2h"], ["2026-11-06T12:00:00Z", "4d"]]) assert.equal(runAge(date!, now), expected);
});

// #122: el mismo estado usa el mismo símbolo y color en todas las vistas (design/README.md): Actions no es la excepción.
test("workspace_Actions pinta cada estado con el símbolo y el color del vocabulario común, también ◷ en espera", () => {
	for (const name of ["dark", "light"]) {
		const theme = getThemeByName(name)!;
		const cases: [string, string, Semantic][] = [["queued", "", "waiting"], ["waiting", "", "waiting"], ["pending", "", "waiting"], ["requested", "", "waiting"], ["in_progress", "", "running"], ["completed", "success", "ok"], ["completed", "failure", "failed"], ["completed", "timed_out", "failed"]];
		for (const [status, conclusion, semantic] of cases) {
			const row = actionRunLine(theme, { ...run, status, conclusion }, 50, now); const look = SEMANTICS[semantic];
			assert.ok(row.startsWith(theme.fg(look.color, look.symbol)), `${name} ${status}/${conclusion}: ${look.symbol} con el color ${look.color}`);
		}
	}
	assert.notEqual(getThemeByName("dark")!.fg("warning", "◷"), getThemeByName("dark")!.fg("accent", "◷"), "acento y advertencia se distinguen en el tema");
});

// #122: varias Claude Review del mismo PR ocupan una fila, sin perder estados, conteos ni cada corrida en el detalle.
const review = (id: number, conclusion: string, extra: Partial<ActionRun> = {}): ActionRun => ({ ...run, id, name: "Mejorar la lateral", branch: "improve/lateral", conclusion, url: `https://github.com/test/repo/actions/runs/${id}`, ...extra });
const rowsOf = (runs: ActionRun[], width = 41, count = 3, theme = getThemeByName("dark")!) => actionsPanel(theme, { reviews: { runs }, releases: { runs: [] } }, width, count, now).map(stripTerminalSequences);

test("workspace_Actions agrupa las corridas del mismo workflow, rama y título con su conteo y sin ocultar un fallo", () => {
	const mixed = rowsOf([review(3, "success"), review(2, "failure"), review(1, "success")]);
	assert.equal(mixed.filter((row) => row.includes("Mejorar la lateral")).length, 1, mixed.join("\n"));
	assert.match(mixed.find((row) => row.includes("Mejorar"))!, /^✓ Mejorar la lateral\S*\s+×3 ✓2 ✗1  42m$/);
	const failedLast = rowsOf([review(3, "failure"), review(2, "success")]);
	assert.match(failedLast.find((row) => row.includes("Mejorar"))!, /^✗ Mejorar la lateral\S*\s+×2 ✓1 ✗1  42m$/);
	const same = rowsOf([review(3, "success"), review(2, "success"), review(1, "success")]);
	assert.match(same.find((row) => row.includes("Mejorar"))!, /^✓ Mejorar la lateral\S*\s+×3  42m$/, "homogéneo: el ícono ya lo dice");
	const running = rowsOf([review(3, "", { status: "in_progress" }), review(2, "success")]);
	assert.match(running.find((row) => row.includes("Mejorar"))!, /^● Mejorar la lateral\S*\s+×2 ●1 ✓1  42m$|^● Mejorar la lateral\S*\s+×2 ✓1 ●1  42m$/);
	for (const theme of ["dark", "light"]) for (const width of [0, 1, 4, 8, 16, 30, 41, 60]) for (const count of [0, 1, 2, 3]) {
		const panel = actionsPanel(getThemeByName(theme)!, { reviews: { runs: [review(3, "success"), review(2, "failure"), review(1, "success")] }, releases: { runs: [review(9, "success")] } }, width, count, now);
		assert.ok(panel.every((row) => visibleWidth(row) === width), `${theme} ${width} ${count}`);
	}
	const compact = rowsOf([review(3, "success"), review(2, "failure"), review(1, "success")], 41, 0).join("\n");
	assert.match(compact, /Claude reviews.*✓ ×3 ✗1 42m/, "el resumen de una fila conserva el conteo y el fallo");
	assert.match(rowsOf([review(1, "success")], 41, 0).join("\n"), /Claude reviews.*✓ 42m/, "una sola corrida no se agrupa");
});

test("workspace_Actions no mezcla corridas de otra rama, de otro título ni sin rama conocida", () => {
	for (const [label, runs] of [
		["otra rama", [review(3, "success"), review(2, "success", { branch: "fix/otra" })]],
		["otro título", [review(3, "success"), review(2, "success", { name: "Otro PR" })]],
		["sin rama", [review(3, "success", { branch: "" }), review(2, "success", { branch: "" })]],
		["rama ausente", [{ ...review(3, "success"), branch: undefined } as unknown as ActionRun, { ...review(2, "success"), branch: undefined } as unknown as ActionRun]],
	] as const) {
		const rows = rowsOf([...runs]).filter((row) => /^[✓✗●◷−] /.test(row));
		assert.equal(rows.length, 2, `${label}: una fila por corrida\n${rows.join("\n")}`);
		assert.ok(rows.every((row) => !/×\d/.test(row)), label);
	}
	const interleaved = rowsOf([review(4, "success"), review(3, "success", { branch: "fix/otra", name: "Otro PR" }), review(2, "failure")]).filter((row) => /^[✓✗] /.test(row));
	assert.equal(interleaved.length, 2); assert.match(interleaved[0]!, /×2 ✓1 ✗1/); assert.match(interleaved[1]!, /Otro PR/);
});

test("workspace_Actions conserva la rama que ya pide gh sin cambiar el comando y el detalle sigue listando cada corrida", async () => {
	const git = { root: "/repo", detached: false } as GitSnapshot;
	const raw = [3, 2, 1].map((id) => ({ databaseId: id, displayTitle: "Mejorar la lateral", headBranch: "improve/lateral", status: "completed", conclusion: id === 2 ? "failure" : "success", createdAt: run.createdAt, url: `https://github.com/test/repo/actions/runs/${id}` }));
	let args: string[] = [];
	const runs = await readActionRuns(git, "reviews", undefined, async (_command, received) => { args = received; return { code: 0, stdout: JSON.stringify(raw) }; });
	assert.deepEqual(args, ["run", "list", "--workflow", "claude-review.yml", "--limit", "3", "--json", "databaseId,displayTitle,headBranch,status,conclusion,createdAt,url"]);
	assert.deepEqual(runs.map((item) => item.branch), ["improve/lateral", "improve/lateral", "improve/lateral"]);
	const detail = actionsDetail({ reviews: { runs }, releases: { runs: [] } });
	const shown = detail.content.map((entry) => typeof entry === "string" ? entry : "text" in entry ? entry.text : "").join("\n");
	for (const id of [1, 2, 3]) assert.ok(shown.includes(`https://github.com/test/repo/actions/runs/${id}`), `la corrida ${id} sigue a la vista`);
	assert.equal((shown.match(/Mejorar la lateral/g) ?? []).length, 3, "cada corrida individual, sin agrupar");
	assert.match(shown, /improve\/lateral/, "la rama explica por qué se agrupan");
	assert.match(shown, /un ✓ no significa aprobación del PR/);
	assert.match(shown, /completed · failure/);
});
