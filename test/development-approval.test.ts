import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow } from "../src/harness/state.ts";
import type { Workflow } from "../src/harness/model.ts";
import { approvalPreview } from "../src/tui/development-session.ts";
import { approvalDocument, approvalDisplayText, approvalText } from "../src/tui/development-approval.ts";
import { ApprovalReview, reviewLines } from "../src/tui/development-approval-view.ts";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { getThemeByName } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";

function proposal(spec = false): Workflow {
	const state = createWorkflow({ number: 44, title: "Revisar recetas", url: "https://github.com/test/repo/issues/44", body: "Pedido completo", hash: "unused" },
		{ root: "/tmp/repo", commonDir: "/tmp/repo/.git", branch: "improve/issue-44", baseCommit: "base" }, "test", "now");
	state.phase = "approve";
	state.recipe = { classification: { type: "improve", size: spec ? "large" : "small", risk: "high", riskAreas: ["Consentimiento humano"], causeKnown: true },
		objective: "Entender la propuesta antes de autorizar", approach: "Organizar la revisión por secciones", scope: ["Aprobación de recetas"], outOfScope: ["Otros diálogos"],
		cases: [{ id: "D1", description: "Conserva comandos íntegros", command: "printf '%s\\n' 'comando exacto'\n  echo FINAL_COMMAND  " }], lenses: ["quality", "security", "compliance"], executor: { mode: "inline", writers: 0 }, route: spec ? "spec" : "direct" };
	state.steps = [{ id: "C1", title: "Construir revisión", cases: ["D1"], status: "pending", red: null, green: null, commit: null }];
	if (spec) state.spec = { why: "Preservar consentimiento informado", steps: [{ id: "C1", title: "Construir revisión", cases: ["D1"] }], playbook: ["Revisar antes de aprobar"] };
	return state;
}

for (const spec of [false, true]) test(`aprobación: resumen humano antes de comandos, sin serialización interna · spec=${spec}`, () => {
	const state = proposal(spec); const preview = approvalPreview(state);
	assert.match(preview, /Objetivo/);
	assert.ok(preview.indexOf(state.recipe!.objective) < preview.indexOf("printf"), "el objetivo precede la pared de comandos");
	assert.match(preview, spec ? /Con spec/ : /Directa/);
	assert.match(preview, /Riesgo.*alto/i);
	assert.doesNotMatch(preview, /"classification"|"riskAreas"|"sourceHash"/);
	assert.match(preview, /aprobación general de receta NO concede grants/);
	assert.match(preview, /no autoriza push, merge, workflows ni deploy/i);
	assert.match(preview, /setup/i);
});

const plain = (lines: string[]) => lines.map(stripTerminalSequences).join("\n");
test("aprobación: Tab elige acciones sin cambiar secciones; Enter requiere elección y respeta legibilidad", () => {
	for (const keys of [["\t"], ["\x1b[Z"], ["\t", "\t"], ["\t", "\x1b[Z"]]) {
		let rows = 24; const decisions: boolean[] = [];
		const modal = new ApprovalReview({ document: approvalDocument(proposal()), theme: () => getThemeByName("dark")!, rows: () => rows, redraw() {}, done: (v) => decisions.push(v) });
		const initial = plain(modal.render(72));
		assert.match(initial, /Aprobar.*Volver sin aprobar/);
		modal.handleInput("\r"); assert.deepEqual(decisions, []);
		for (const key of keys) modal.handleInput(key);
		assert.match(plain(modal.render(72)), /1\/9 Resumen/);
		const approve = keys.length === 1 && keys[0] === "\t";
		if (approve) {
			modal.render(20); modal.handleInput("\r"); assert.deepEqual(decisions, []);
			modal.render(72); rows = 10; modal.handleInput("\r"); assert.deepEqual(decisions, []); rows = 24;
		}
		modal.render(72); modal.handleInput("\r"); modal.dispose(); modal.handleInput("\x13");
		assert.deepEqual(decisions, [approve]);
	}
});
test("aprobación: conserva todos los campos, respuestas y sentinels sin truncado", () => {
	const state = proposal(true); const recipe = state.recipe!;
	recipe.scope = ["a".repeat(3900), "b".repeat(3900), "FINAL_SCOPE"];
	recipe.executor = { mode: "subagents", writers: 3 };
	state.inferences = [{ id: "I1", kind: "how", question: "Pregunta HOW", recommended: "Recomendada", confidence: 89, irreversible: false,
		references: [{ path: "src/example.ts", line: 17, detail: "Evidencia íntegra" }], resolution: "answered", answer: "Respuesta humana FINAL_ANSWER" },
		{ id: "I2", kind: "what", question: "Pregunta WHAT", recommended: "Otra recomendación", confidence: 92, irreversible: true, references: [], resolution: "assumed", answer: "Suposición explícita" }];
	state.spec!.playbook.push("FINAL_PLAYBOOK");
	const doc = approvalDocument(state); const full = doc.sections.flatMap((s) => s.lines.map((l) => l.text)).join("\n");
	for (const value of [state.source.title, state.source.url, state.source.hash, recipe.objective, recipe.approach, ...recipe.scope, ...recipe.outOfScope, ...recipe.classification.riskAreas,
		...recipe.cases.flatMap((c) => [c.id, c.description, c.command]), state.spec!.why, ...state.spec!.playbook,
		"Construir revisión", "I1", "Pregunta HOW", "Recomendada", "89", "src/example.ts:17", "Evidencia íntegra", "Respuesta humana FINAL_ANSWER", "Pregunta WHAT", "Suposición explícita"])
		assert.ok(full.includes(value), `falta ${value.slice(0, 60)}`);
	assert.match(full, /Subagentes.*3/); assert.match(full, /Calidad/); assert.match(full, /Seguridad/); assert.match(full, /Cumplimiento/);
	assert.match(full, /irreversible.*sí/i); assert.match(full, /respondida/i); assert.match(full, /asumida/i);
	assert.match(full, /Causa conocida.*sí/); assert.doesNotMatch(full, /Presentación acotada/);
	assert.equal(doc.sections[0]?.id, "summary");
});

test("aprobación: una receta de más de 50.000 caracteres se revisa completa; antes del sí sólo frena el límite de GitHub", () => {
	const large = proposal(); large.recipe!.scope = [...Array.from({ length: 14 }, () => "x".repeat(3900)), "FINAL_LARGE_SCOPE"];
	assert.ok(JSON.stringify({ recipe: large.recipe }, null, 2).length > 50000);
	assert.match(approvalText(approvalDocument(large)), /FINAL_LARGE_SCOPE/, "la receta navegable se revisa por secciones, sin tope propio");
	const remoteOversized = proposal(); remoteOversized.source.body = "x".repeat(70000);
	assert.throws(() => approvalDocument(remoteOversized), /GitHub|límite|grande/i);
});

test("aprobación: controles externos son visibles, no ANSI ejecutable ni texto perdido", () => {
	const value = "a\t\x1b[2J\r\u202eZ\\u001b\n  fin  ";
	const displayed = approvalDisplayText(value);
	assert.doesNotMatch(displayed, /[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
	assert.match(displayed, /\\t/); assert.match(displayed, /\\u001b\[2J/); assert.match(displayed, /\\r/); assert.match(displayed, /\\u202e/);
	assert.match(displayed, /\\\\u001b/); assert.ok(displayed.endsWith("\n  fin  "));
});

test("aprobación: la leyenda de escapes describe lo que se ve, en TUI y en RPC", () => {
	const state = proposal(); const command = "printf 'a\\nb'\tX​\n  echo FIN  ";
	state.recipe!.cases = [{ id: "D1", description: "Escapes", command }, { id: "D2", description: "Siguiente", command: "true" }];
	const doc = approvalDocument(state); const section = doc.sections.find((s) => s.id === "commands")!;
	const rpc = approvalText(doc).split("\n");
	for (const [where, lines] of [["TUI", reviewLines(section.lines, 400)], ["RPC", rpc]] as const) {
		const legend = lines.find((l) => /backslash/.test(l)) ?? "";
		// Cada escape nombrado se escribe igual que en el comando, sin otra capa de escape.
		assert.ok(legend.includes(`${approvalDisplayText("\\")} = backslash`), `${where}: ${legend}`);
		assert.match(legend, /(?<!\\)\\\\ = backslash/, where); assert.match(legend, /(?<!\\)\\t = tab/, where); assert.match(legend, /(?<!\\)\\uXXXX = /, where);
		// El comando usa los marcadores que la leyenda anuncia: se recupera exacto y termina antes del caso siguiente.
		const start = lines.indexOf("D1 · Escapes") + 1; const end = lines.indexOf("D2 · Siguiente");
		assert.ok(start > 0 && end > start, where);
		assert.equal(lines.slice(start, end).map((l) => l.replace(/^[│↳] /, "").replace(/↵$/, "\n")).join(""), approvalDisplayText(command), where);
	}
});

test("aprobación: comandos se envuelven sin perder espacios, saltos ni tokens largos", () => {
	const command = `  printf '%s\\n' '漢字🙂${"TOKEN".repeat(100)}'  \n\tFINAL_COMMAND  \n`;
	const lines = reviewLines([{ kind: "command", text: command }], 28);
	assert.ok(lines.every((l) => visibleWidth(l) <= 28));
	// El sufijo ↵ identifica un salto lógico, ↳ sólo indica continuación visual.
	const recovered = lines.map((l) => stripTerminalSequences(l).replace(/^[│↳] /, "").replace(/↵$/, "\n")).join("");
	assert.equal(recovered, approvalDisplayText(command));
	assert.doesNotMatch(recovered, /…/);
});

for (const name of ["dark", "light"] as const) test(`aprobación: geometría, scroll completo, resize y acciones persistentes · ${name}`, () => {
	let rows = 24; let theme = getThemeByName(name)!; let result: boolean | undefined;
	const state = proposal(true); state.recipe!.cases[0]!.command = Array.from({ length: 80 }, (_, i) => `LINE_${i} ${"x".repeat(120)}`).join("\n");
	const document = approvalDocument(state);
	const modal = new ApprovalReview({ document, theme: () => theme, rows: () => rows, redraw() {}, done(value) { result = value; } });
	const fits = (width: number) => {
		const lines = modal.render(width);
		assert.ok(lines.length <= Math.floor(rows * .9), `${width}x${rows}: ${lines.length}`);
		assert.ok(lines.every((l) => visibleWidth(l) <= width));
		const footer = plain(lines.slice(-4));
		if (width < 70) assert.match(footer, /Tab.*Enter.*Ctrl\+S.*Esc/, "los atajos para elegir, confirmar y cancelar siguen visibles");
		else assert.match(footer, /Ctrl\+S.*aprobar.*Esc.*volver/);
		assert.match(footer, /secciones.*↑↓/);
		return lines;
	};
	const initial = fits(72); assert.match(plain(initial), /Objetivo|Entender la propuesta/); assert.doesNotMatch(plain(initial), /"classification"|[a-f0-9]{64}/);
	modal.handleInput("\r"); assert.equal(result, undefined);
	const commandsIndex = document.sections.findIndex((s) => s.id === "commands");
	for (let i = 0; i < commandsIndex; i++) modal.handleInput("\x1b[C");
	const first = fits(72); assert.match(plain(first), /Pruebas/);
	modal.handleInput("\x1b[F"); const last = fits(72); assert.match(plain(last), /LINE_79/);
	for (const [width, height] of [[132, 40], [72, 24], [64, 24], [66, 24], [99, 32], [36, 16], [132, 40]]) { rows = height!; fits(width!); }
	// Volver al principio da la misma vista; únicamente el contador de lo leído (estado del aviso) puede haber avanzado.
	const withoutReadCount = (text: string) => text.replace(/ · Leído \d+\/\d+/, "").replace(/^│ (?:△ Falta|✓ Todo leído)[^\n]*$/m, "");
	rows = 24; modal.handleInput("\x1b[H"); assert.equal(withoutReadCount(plain(fits(72))), withoutReadCount(plain(first)));
	modal.handleInput("\x1b[6~"); assert.notEqual(plain(fits(72)), plain(first));
	modal.handleMouse({ type: "wheel", wheelDelta: 10000 } as never); assert.match(plain(fits(72)), /LINE_79/);
	assert.equal(result, undefined, "revisar y navegar no decide");
	theme = getThemeByName(name === "dark" ? "light" : "dark")!; modal.invalidate(); const changed = fits(72);
	assert.notEqual(changed[0], last[0]);
	modal.handleInput("\x1b"); assert.equal(result, false);
});

test("aprobación: achicar debajo del mínimo suspende el sí aunque antes entrara", () => {
	let decision: boolean | undefined;
	const modal = new ApprovalReview({ document: approvalDocument(proposal()), theme: () => getThemeByName("dark")!, rows: () => 24, redraw() {}, done: (v) => { decision = v; } });
	modal.render(72); modal.render(20); modal.handleInput("\x13"); assert.equal(decision, undefined);
	modal.render(72); modal.handleInput("\x13"); assert.equal(decision, true);
});

// #122: la revisión abre con el efecto, el destino y la identidad; un aviso dice cuánto se leyó, pero no condiciona el sí.
test("aprobación: el resumen empieza por el efecto, el destino y la identidad exacta, y dice qué no autoriza", () => {
	const summary = approvalDocument(proposal()).sections[0]!; assert.equal(summary.id, "summary");
	const [effect, destination, identity] = summary.lines.map((l) => l.text);
	// Aprobar escribe en GitHub (la sección del harness en el issue): el efecto lo dice antes de enumerar lo que no hace.
	assert.match(effect!, /^Efecto: autoriza implementar los pasos C y sus commits locales, y publica la sección del harness en el issue #44 de GitHub; no hace push, merge, workflows ni deploy\.$/);
	assert.match(destination!, /^Destino: rama improve\/issue-44 en \/tmp\/repo \(local\) · issue #44 en GitHub \(sección del harness\)$/);
	assert.match(identity!, /^Identidad: Issue #44 · Revisar recetas$/);
	assert.ok(summary.lines.some((l) => /^Objetivo: Entender la propuesta antes de autorizar$/.test(l.text)), "lo demás del resumen sigue");
});

const readState = (lines: string[]) => ({ subtitle: lines.find((l) => /Leído \d+\//.test(l)) ?? "", all: lines.join("\n") });
test("aprobación: avisa cuánto se leyó y qué falta, sin exigirlo para aprobar", () => {
	for (const name of ["dark", "light"] as const) {
		const state = proposal(true); state.recipe!.cases[0]!.command = Array.from({ length: 60 }, (_, i) => `LINE_${i}`).join("\n");
		let rows = 24; const decisions: boolean[] = [];
		const modal = new ApprovalReview({ document: approvalDocument(state), theme: () => getThemeByName(name)!, rows: () => rows, redraw() {}, done: (v) => decisions.push(v) });
		const first = plain(modal.render(80)).split("\n"); const count = approvalDocument(state).sections.length;
		assert.match(readState(first).subtitle, new RegExp(`1/${count} Resumen .*Leído [01]/${count}`));
		assert.match(readState(first).all, /△ Falta leer: /, "una línea nombra lo que falta");
		// Recorrer una sección larga hasta el final la da por leída.
		for (let i = 0; i < 4; i++) modal.handleInput("\x1b[C"); modal.render(80); const before = plain(modal.render(80));
		assert.match(before, /Pruebas/); modal.handleInput("\x1b[F");
		const read = (text: string) => Number(/Leído (\d+)\//.exec(text)![1]);
		const after = plain(modal.render(80)); assert.ok(read(after) > read(before), "ver el final de la sección suma una leída");
		assert.match(after, /△ Falta leer: [^\n]*Enfoque y riesgos/, "una sección que no se miró sigue faltando");
		assert.doesNotMatch(after, /△ Falta leer: [^\n]*Pruebas/, "Pruebas ya se leyó");
		// Nada de esto bloquea: aprobar sin haber leído todo sigue siendo posible.
		modal.handleInput("\x13"); assert.deepEqual(decisions, [true], "el aviso informa, no condiciona");
	}
});
test("aprobación: con todo leído lo dice, y en terminales bajas el aviso se reduce al subtítulo sin quitar espacio", () => {
	const doc = approvalDocument(proposal()); let rows = 30;
	const modal = new ApprovalReview({ document: doc, theme: () => getThemeByName("dark")!, rows: () => rows, redraw() {}, done() {} });
	for (let section = 0; section < doc.sections.length; section++) { modal.render(80); modal.handleInput("\x1b[F"); modal.render(80); modal.handleInput("\x1b[C"); }
	const done = plain(modal.render(80)); assert.match(done, new RegExp(`Leído ${doc.sections.length}/${doc.sections.length}`)); assert.match(done, /✓ Todo leído/); assert.doesNotMatch(done, /Falta leer/);
	rows = 16; const low = new ApprovalReview({ document: doc, theme: () => getThemeByName("dark")!, rows: () => rows, redraw() {}, done() {} });
	const small = plain(low.render(80)); assert.match(small, /Leído \d+\/9/); assert.doesNotMatch(small, /Falta leer|Todo leído/, "con poca altura no se gasta una fila de pie");
	assert.ok(low.render(80).length <= Math.floor(rows * .9));
});

// #122 (lentes): el pie y el subtítulo cuentan lo mismo en el mismo cuadro, y una lista de pendientes que no entra dice cuántas más faltan.
test("aprobación: el aviso de lectura coincide con el subtítulo en el mismo cuadro y no corta nombres", () => {
	const doc = approvalDocument(proposal(true)); const total = doc.sections.length;
	for (const name of ["dark", "light"] as const) {
		const open = (document: typeof doc) => new ApprovalReview({ document, theme: () => getThemeByName(name)!, rows: () => 30, redraw() {}, done() {} });
		// Una sola sección que entra: el primer cuadro ya la da por leída, en el pie y en el subtítulo.
		const single = plain(open({ ...doc, sections: doc.sections.slice(0, 1) }).render(80));
		assert.match(single, /Leído 1\/1/); assert.match(single, /✓ Todo leído/); assert.doesNotMatch(single, /Falta leer|Faltan/, "no dice que falta lo que acaba de contar como leído");
		for (const width of [132, 80, 64, 36]) {
			const lines = plain(open(doc).render(width)).split("\n"); const notice = lines.find((line) => /Falta leer|Faltan/.test(line))!;
			assert.ok(notice, `${width}: hay un aviso de lectura`); assert.ok(visibleWidth(notice) <= width, `${width}: el aviso entra`); assert.doesNotMatch(notice, /…/, `${width}: ningún nombre se corta con puntos suspensivos\n${notice}`);
			const named = doc.sections.filter((section) => notice.includes(section.title)).length, more = Number(/\+(\d+) más/.exec(notice)?.[1] ?? 0), count = /Faltan (\d+) de (\d+)/.exec(notice);
			const missing = count ? Number(count[1]) : named + more;
			const subtitle = lines.find((line) => /Leído \d+\//.test(line));
			if (subtitle) assert.equal(missing, total - Number(/Leído (\d+)\//.exec(subtitle)![1]), `${width}: el pie y el subtítulo cuentan lo mismo\n${notice}\n${subtitle}`);
			assert.ok(more > 0 || count, `${width}: los títulos no entran todos: dice cuántas más faltan`);
		}
		// Si la lista entra, se nombran todas las que faltan y no se dice «+N más».
		const short = plain(open({ ...doc, sections: doc.sections.slice(0, 4) }).render(80));
		assert.match(short, /△ Falta leer: Enfoque y riesgos, Alcance, Pasos C \/ casos D\s*│/); assert.doesNotMatch(short, /\+\d+ más/);
	}
});

test("aprobación: Ctrl+S explícito aprueba, Esc/Ctrl+C/cierre cancelan una sola vez", () => {
	for (const key of ["\x1b", "\x03", "\x04", "dispose", "\x13"]) {
		const decisions: boolean[] = [];
		const modal = new ApprovalReview({ document: approvalDocument(proposal()), theme: () => getThemeByName("dark")!, rows: () => 24, redraw() {}, done: (v) => decisions.push(v) });
		modal.render(72); modal.handleInput("\r"); assert.deepEqual(decisions, []);
		if (key === "dispose") modal.dispose(); else modal.handleInput(key);
		modal.dispose(); modal.handleInput("\x13");
		assert.deepEqual(decisions, [key === "\x13"], key);
	}
});

test("aprobación: Tab no deja elegido Aprobar mientras la vista no permite aprobar", () => {
	let rows = 10; const decisions: boolean[] = [];
	const modal = new ApprovalReview({ document: approvalDocument(proposal()), theme: () => getThemeByName("dark")!, rows: () => rows, redraw() {}, done: (v) => decisions.push(v) });
	modal.render(72); modal.handleInput("\t");
	rows = 24; modal.render(72); modal.handleInput("\r");
	assert.deepEqual(decisions, [], "Enter no aprueba una selección que nadie vio");
});
