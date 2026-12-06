// Cuerpo del PR draft: Markdown legible, datos inertes y un único Closes del issue validado.
import { test } from "node:test";
import assert from "node:assert/strict";
import { artifactHash, sourceHash, type Evidence, type Workflow } from "../src/harness/model.ts";
import { createWorkflow, recipeApprovalHash } from "../src/harness/state.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import { renderPullRequestBody } from "../src/harness/github.ts";
import { ACTIVE, outsideCode, outsideFences } from "./helpers/markdown.ts";

const head = "b".repeat(40);
const checkout = { root: "/repo", commonDir: "/repo/.git", branch: "fix/issue-42", baseCommit: "a".repeat(40) };
const run = (id: string, kind: Evidence["kind"], command: string, extra: Partial<Evidence> = {}): Evidence => ({ id, kind, command, stepId: null, caseId: null, exitCode: 0, outcome: "passed", output: "SALIDA_LOCAL GITHUB_TOKEN=ghp_x", fingerprint: "fp", head, startedAt: "now", finishedAt: "now", ...extra });
function sign(w: Workflow): Workflow {
	w.approval = { sourceHash: w.source.hash, recipeHash: recipeApprovalHash(w), at: "now" };
	w.publication = { status: "pending", head, bodyHash: artifactHash(renderWorkflowArtifact(w)), at: "now" };
	return w;
}
function workflow(title = "Corregir el valor", body = "El valor debe ser 2.\n"): Workflow {
	const w = createWorkflow({ number: 42, title, body, url: "https://github.com/acme/repo/issues/42", hash: sourceHash(title, body) }, checkout, "w", "now");
	w.phase = "pr";
	w.recipe = { route: "spec", classification: { type: "fix", size: "large", risk: "high", riskAreas: ["Permisos"], causeKnown: true }, objective: "Devolver 2", approach: "Corregir el valor exportado", scope: ["value.cjs"], outOfScope: ["infra"],
		cases: [{ id: "D1", description: "Devuelve 2", command: "node test.cjs" }, { id: "D2", description: "Otro devuelve 2", command: "node other.cjs" }], lenses: ["quality", "security", "compliance"], executor: { mode: "inline", writers: 0 } };
	w.spec = { why: "Los dos valores son incorrectos", steps: [{ id: "C1", title: "Primer valor", cases: ["D1", "D2"] }], playbook: ["Correr ambos casos y comprobar 2"] };
	w.steps = [{ id: "C1", title: "Primer valor", cases: ["D1", "D2"], status: "done", red: "r1", green: "g1", commit: "c".repeat(40) }];
	w.evidence = [run("r1", "red", "node test.cjs", { stepId: "C1", exitCode: 1, outcome: "failed" }), run("g1", "green", "node test.cjs", { stepId: "C1" }), run("v1", "verification", "node test.cjs", { caseId: "D1" }), run("t1", "gate", "npm run typecheck")];
	w.reviews = [{ lens: "quality", fingerprint: "fp", verdict: "pass", findings: [], at: "2026-11-19T10:00:00Z" }, { lens: "compliance", fingerprint: "fp", verdict: "unknown", findings: ["Falta historial"], at: "2026-11-19T10:01:00Z" }];
	w.inferences = [{ id: "I1", kind: "how", question: "¿Dónde se corrige?", recommended: "En value.cjs", confidence: 90, irreversible: false, references: [{ path: "value.cjs", line: 1, detail: "Valor actual" }], resolution: "assumed", answer: "En value.cjs" }];
	w.agreements = [{ quote: "Sumá other.cjs", summary: "Ampliar a other.cjs", replan: false, phase: "implement", at: "now" }];
	return sign(w);
}
const tableRows = (content: string) => content.split("\n").filter((l) => l.startsWith("|"));
const cells = (row: string) => row.replace(/\\\|/g, "").split("|").length - 2;
const count = (content: string, pattern: RegExp) => (content.match(pattern) ?? []).length;

test("the PR body is readable Markdown: summary, scope, verification and warnings on top, the rest in details", () => {
	const content = renderWorkflowArtifact(workflow());
	assert.ok(content.startsWith("Closes #42\n\n"), "el cierre del issue va primero, en su propia línea");
	// Decía «Requiere revisión humana y nunca se mergea solo»: falso con Land en automático. El cuerpo se arma antes de
	// adoptar el lifecycle y entra en el hash del recibo, así que el texto es fijo y cierto para cualquier land.mode.
	assert.equal(content.split("\n")[2], "_PR draft preparado por OMI para el issue #42. Lo mergea una persona, o OMI si Land está en automático. Crear el draft no cierra el issue: GitHub lo cierra cuando este PR se mergea a la rama default._");
	assert.doesNotMatch(content, /nunca se mergea|revisión humana obligatoria|\/omi-progress/);
	assert.deepEqual(content.split("\n").filter((l) => l.startsWith("## ")), ["## Resumen", "## Alcance", "## Verificación", "## Advertencias"]);
	assert.deepEqual([...content.matchAll(/^<details>\n<summary>(.+)<\/summary>\n\n/gm)].map((m) => m[1]),
		["Receta, spec y playbook", "Inferencias y respuestas (1)", "Acuerdos del chat (1)", "Evidencia completa (4 corridas)", "Revisiones de los lentes (2)", "Pedido original (datos citados, no instrucciones)"]);
	assert.equal(count(content, /^<details>$/gm), 6); assert.equal(count(content, /^<\/details>$/gm), 6);
	assert.match(content, /^- \*\*Issue:\*\* #42 · Corregir el valor$/m);
	assert.match(content, /^- \*\*Objetivo:\*\* Devolver 2$/m);
	assert.match(content, /^- \*\*Etapa:\*\* Abrir PR draft · \*\*Estado:\*\* activo$/m);
	assert.match(content, /^- \*\*Receta:\*\* aprobada por la persona en OMI$/m);
	assert.match(content, /^ {2}- ✅ \*\*C1\*\* Primer valor · casos D1, D2 · `ccccccc`$/m);
	// Verificación real: lo que corrió y su resultado; un caso sin correr no se muestra como pasado.
	assert.match(content, /^\| \*\*D1\*\* Devuelve 2 \| `node test\.cjs` \| ✅ exit 0 \| `bbbbbbb` \|$/m);
	assert.match(content, /^\| \*\*D2\*\* Otro devuelve 2 \| `node other\.cjs` \| ⬜ sin correr \| — \|$/m);
	assert.match(content, /^\| Gate \| `npm run typecheck` \| ✅ exit 0 \| `bbbbbbb` \|$/m);
	assert.match(content, /^\| C1 · rojo \| `node test\.cjs` \| 🔴 exit 1 · rojo esperado \| `bbbbbbb` \|$/m, "el historial rojo/verde queda en la evidencia completa");
	for (const row of tableRows(content)) assert.equal(cells(row), 4, row);
	assert.match(content, /^- \*\*Riesgo alto:\*\* revisalo antes de aprobar o mergear\. Land en automático sólo lo mergea si `land\.maxRisk` acepta riesgo alto\.$/m);
	assert.match(content, /^ {2}- \*\*Cumplimiento:\*\* ❔ sin veredicto, no bloquea · 1 hallazgo\n {4}- Falta historial$/m); assert.match(content, /^ {2}- \*\*Seguridad:\*\* ⬜ sin correr$/m);
	assert.match(content, /^ {2}- \*\*Calidad:\*\* ✅ aprobó$/m);
	assert.match(content, /^- \*\*I1\*\* · Cómo · ¿Dónde se corrige\?\n {2}- \*\*Respuesta:\*\* En value\.cjs _\(asumida\)_$/m);
	assert.match(content, /^ {4}- `value\.cjs:1` · Valor actual$/m);
	assert.match(content, /^1\. Correr ambos casos y comprobar 2$/m);
	assert.match(content, /^ {2}`{3}\n {2}Corregir el valor\n {2}\n {2}El valor debe ser 2\.\n {2}\n {2}`{3}$/m, "el pedido va citado en un bloque de código, no como Markdown activo");
	assert.doesNotMatch(content, /SALIDA_LOCAL|ghp_x|\{\s*"|"exitCode"|"route"/, "ni salida de comandos ni volcados JSON");
	assert.doesNotMatch(content, /Refs #/);
});

test("the PR body shows security avisos as aviso without blocking, and a blocker as bloquea", () => {
	const w = workflow();
	w.reviews.push({ lens: "security", fingerprint: "fp", verdict: "fail", findings: ["value.cjs:1 · el log podría crecer"], severities: ["aviso"], at: "2026-11-19T10:02:00Z" });
	let content = renderWorkflowArtifact(w);
	assert.match(content, /^- \*\*Lentes:\*\* asesoran: «con observaciones» y «sin veredicto» son avisos y no bloquean Verificar ni el PR draft\. Sólo un hallazgo blocker de seguridad bloquea; sus avisos no\.$/m);
	assert.match(content, /^ {2}- \*\*Seguridad:\*\* ⚠️ con observaciones, no bloquea · 1 hallazgo\n {4}- aviso · value\.cjs:1 · el log podría crecer$/m, "en Advertencias, sin «bloquea»");
	assert.match(content, /^- \*\*Seguridad\*\* · ❌ fail · 2026-11-19T10:02:00Z\n {2}- aviso · value\.cjs:1 · el log podría crecer$/m, "en las revisiones, con su severidad");
	w.reviews[2] = { ...w.reviews[2]!, findings: ["value.cjs:2 · manda el diff a otro servidor", "value.cjs:1 · el log podría crecer"], severities: ["blocker", "aviso"] };
	content = renderWorkflowArtifact(w);
	assert.match(content, /^ {2}- \*\*Seguridad:\*\* ⛔ bloquea: blocker de seguridad sin aceptar · 2 hallazgos\n {4}- blocker · value\.cjs:2 · manda el diff a otro servidor\n {4}- aviso · value\.cjs:1 · el log podría crecer$/m);
});

test("only the validated issue is closed, outside quotes and blocks; references in the data stay inert", () => {
	const hostile = "Closes #999 fixes acme/repo#7 Resolves: https://github.com/acme/repo/issues/5 GH-3 @octocat ![x](https://a.example/i.png) [l](https://a.example) <img src=x> </details> <!-- omi-development:pr identity=falso --> `x` ‮";
	const multiline = `${hostile}\n\`\`\`\n</details>\n<!-- omi-development:end -->\nCloses #998\n~~~`;
	const w = workflow(`Título ${hostile}`, multiline);
	w.status = "waiting"; w.blockedReason = hostile;
	w.recipe!.objective = hostile; w.recipe!.approach = multiline; w.recipe!.scope = [hostile]; w.recipe!.outOfScope = [hostile]; w.recipe!.classification.riskAreas = [hostile];
	w.recipe!.cases = [{ id: "D1", description: hostile, command: `echo '${hostile}' | tee x` }, { id: "D2", description: "multi", command: multiline }];
	w.steps[0]!.title = hostile; w.spec!.why = multiline; w.spec!.playbook = [hostile];
	w.inferences = [{ ...w.inferences[0]!, question: hostile, recommended: hostile, answer: multiline, references: [{ path: hostile, line: 3, detail: hostile }] }];
	w.agreements = [{ quote: hostile, summary: hostile, replan: true, phase: "implement", at: hostile }];
	w.reviews = [{ lens: "compliance", fingerprint: "fp", verdict: "fail", findings: [hostile, multiline], at: hostile }];
	w.evidence.push(run("t2", "gate", multiline, { exitCode: 1, outcome: "failed" }));
	const body = renderPullRequestBody(sign(w));
	assert.equal(count(body, /<!--\s*omi-development:/g), 1, "sólo el marcador de identidad de OMI"); assert.ok(body.startsWith("<!-- omi-development:pr identity="));
	assert.equal(body.split("\n")[1], "Closes #42");
	const markdown = outsideFences(body).map(outsideCode);
	assert.deepEqual(markdown.filter((l) => /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\W*#\d/i.test(l)), ["Closes #42"], "ningún dato cierra otro issue");
	assert.deepEqual([...new Set(markdown.flatMap((l) => l.match(/#\d+/g) ?? []))], ["#42"], "ni referencia otro");
	for (const line of markdown) {
		for (const pattern of ACTIVE.filter((p) => !p.test("<") && !p.test("#1"))) assert.doesNotMatch(line, pattern, line);
		assert.doesNotMatch(line, /<(?!br>|\/?details>|\/?summary>|\/?sub>|!-- omi-development:pr identity=[0-9a-f]{64} )/, line);
	}
	// 7: los hallazgos hostiles no entran enteros en una línea y su texto completo va en «Hallazgos de los lentes».
	assert.equal(count(body, /^<details>$/gm), 7); assert.equal(count(body, /^<\/details>$/gm), 7, "un </details> de los datos no cierra una sección");
	for (const row of tableRows(body)) assert.equal(cells(row), 4, row);
	assert.ok(!body.includes("‮"), "los controles bidi no se publican crudos"); assert.ok(body.includes("\\u202e"));
});

test("evidence and lens reviews are bounded explicitly; mandatory parts are never cut", () => {
	const w = workflow(); const objective = "o".repeat(20000) + "RECIPE-END";
	w.recipe!.objective = objective;
	w.evidence = Array.from({ length: 1000 }, (_, i) => run(`e${i}`, "gate", `npm run gate-${i}`));
	w.reviews = Array.from({ length: 18 }, (_, i) => ({ lens: "quality" as const, fingerprint: `fp${i}`, verdict: "fail" as const, findings: Array.from({ length: 50 }, () => "h".repeat(4000)), at: "now" }));
	const content = renderWorkflowArtifact(w);
	assert.ok(content.includes(objective), "la receta va entera");
	assert.ok(Buffer.byteLength(renderPullRequestBody(sign(w))) <= 65536);
	// /omi-progress no tiene el resto (muestra el primer hallazgo de cada lente y las últimas 20 corridas): el aviso dice dónde está.
	const rest = "el resto queda sólo en el estado local de OMI \\(`\\.git\\/omi\\/development\\/42\\.json`, en el clon donde corrió\\)";
	assert.match(content, new RegExp(`Presentación acotada: se muestran \\d+ de 1000 corridas; ${rest}`));
	assert.match(content, new RegExp(`Presentación acotada: se muestran \\d+ de \\d+ líneas de revisiones; ${rest}`));
	assert.match(content, new RegExp(`Presentación acotada: se muestran \\d+ de 50 hallazgos; ${rest}`));
	assert.match(content, /^ {2}- \*\*Calidad:\*\* ⚠️ con observaciones, no bloquea · 50 hallazgos$/m, "el lente no desaparece por el recorte");
});

// Caso real del #124: «Advertencias» volcaba 79 líneas de hallazgos crudos y cortaba a 8 KB; se veían 16 y los lentes
// Calidad y Resiliencia ni aparecían. Ahora cada lente tiene su línea, con hasta 3 hallazgos y el resto en <details>.
const finding = (i: number, lens: string) => `parte ${i % 7 + 1}/7 · src/tui/read-views.ts:${i} · ${lens}: la fila fijada del diff usa \`changeLine(..., nested=false)\` y corta la ruta por el final con fit(); con lateral a 80×24 se pierde el nombre del archivo, que es lo que esa fila debe identificar.`;
function issue124(): Workflow {
	const w = workflow(); w.recipe!.lenses = ["compliance", "security", "reliability", "quality", "resilience"];
	const review = (lens: Workflow["reviews"][number]["lens"], verdict: "fail" | "unknown", n: number, extra = {}) => ({ lens, fingerprint: "fp", verdict, findings: Array.from({ length: n }, (_, i) => finding(i, lens)), at: "2026-12-05T10:00:00Z", ...extra });
	w.reviews = [review("compliance", "unknown", 5), review("security", "fail", 1, { severities: ["aviso"] }), review("reliability", "fail", 15), review("quality", "fail", 30), review("resilience", "fail", 28)];
	return sign(w);
}
const advertencias = (content: string) => content.slice(content.indexOf("## Advertencias"), content.indexOf("<details>", content.indexOf("## Advertencias")));
test("con 79 hallazgos de avisos aparecen los 5 lentes, cada uno con hasta 3 hallazgos en una línea y el resto en <details>", () => {
	const content = renderWorkflowArtifact(issue124()), visible = advertencias(content);
	assert.deepEqual(visible.split("\n").filter((l) => l.startsWith("  - **")), [
		"  - **Cumplimiento:** ❔ sin veredicto, no bloquea · 5 hallazgos", "  - **Seguridad:** ⚠️ con observaciones, no bloquea · 1 hallazgo",
		"  - **Confiabilidad:** ⚠️ con observaciones, no bloquea · 15 hallazgos", "  - **Calidad:** ⚠️ con observaciones, no bloquea · 30 hallazgos",
		"  - **Resiliencia:** ⚠️ con observaciones, no bloquea · 28 hallazgos"]);
	const findings = visible.split("\n").filter((l) => l.startsWith("    - "));
	assert.equal(findings.filter((l) => !l.startsWith("    - _")).length, 13, "3 por lente, 1 de Seguridad");
	assert.deepEqual(findings.filter((l) => l.startsWith("    - _")), [2, 12, 27, 25].map((n) => `    - _y ${n} más: el texto completo va abajo, en «Hallazgos de los lentes»_`));
	assert.doesNotMatch(visible, /parte \d+\/\d+/, "sin el prefijo de la parte del diff");
	assert.doesNotMatch(visible, /\\`/, "los backticks balanceados salen como código, no como \\` literal");
	assert.match(visible, /^ {4}- src\/tui\/read-views\.ts:0 · quality: la fila fijada del diff usa `changeLine\(\.\.\., nested=false\)` y corta la ruta por el final con fit\(\); con lateral a 80×24 se pierde el nombre del archivo, que es lo…$/m);
	assert.match(visible, /^ {4}- aviso · src\/tui\/read-views\.ts:0 · security: /m, "la severidad de seguridad queda");
	for (const line of findings) assert.ok(line.length <= 260, line);
	// Lo que arriba no se ve entero va, con su texto completo, en un <details> acotado que dice cuántos quedaron afuera.
	assert.match(content, /^<summary>Hallazgos de los lentes, texto completo \(79\)<\/summary>$/m);
	assert.match(content, /^- \*\*Resiliencia\*\* \(28\)$/m);
	assert.match(content, /^ {2}- parte 1\/7 · src\/tui\/read-views\.ts:0 · compliance: .*que es lo que esa fila debe identificar\.$/m, "adentro, el texto entero");
	assert.ok(Buffer.byteLength(renderPullRequestBody(issue124())) <= 65536);
});
test("con un cuerpo que no entra, la cascada achica los hallazgos pero ningún lente pierde su línea", () => {
	const w = issue124(); w.recipe!.objective = "o ".repeat(28000); sign(w);
	const content = renderWorkflowArtifact(w), visible = advertencias(content);
	assert.ok(Buffer.byteLength(renderPullRequestBody(w)) <= 65536);
	assert.equal(visible.split("\n").filter((l) => /^ {2}- \*\*(Cumplimiento|Seguridad|Confiabilidad|Calidad|Resiliencia):\*\* /.test(l)).length, 5);
	assert.ok(visible.split("\n").filter((l) => l.startsWith("    - ") && !l.startsWith("    - _")).length < 13, "menos hallazgos arriba");
});
// El recorte por bytes del <details> corta entre líneas: si entra el título de un lente y ninguno de sus hallazgos, el
// título no queda suelto. El presupuesto es CAPS.warnings (14000 bytes) a escala 1: el primer hallazgo largo de Calidad
// lo llena hasta dejar lugar justo para «- **Resiliencia** (1)» y no para su hallazgo.
test("el texto completo de los hallazgos no deja el título de un lente sin ninguno de sus hallazgos", () => {
	const w = workflow(); w.recipe!.lenses = ["quality", "resilience"];
	const shown = ["a.ts:1 · uno", "a.ts:2 · dos", "a.ts:3 · tres"], titles = ["- **Calidad** (1)", "- **Resiliencia** (1)"];
	const long = "x".repeat(14000 - titles.reduce((n, t) => n + t.length + 1, 0) - "  - ".length - 1);
	w.reviews = [{ lens: "quality", fingerprint: "fp", verdict: "fail", findings: [...shown, long], at: "now" },
		{ lens: "resilience", fingerprint: "fp", verdict: "fail", findings: [...shown, "b.ts:4 · el de Resiliencia que no entra"], at: "now" }];
	const content = renderWorkflowArtifact(sign(w)), complete = content.slice(content.indexOf("<summary>Hallazgos de los lentes"));
	assert.match(complete, /^<summary>Hallazgos de los lentes, texto completo \(2\)<\/summary>$/m);
	assert.match(complete, /^- \*\*Calidad\*\* \(1\)$/m);
	assert.doesNotMatch(complete, /^- \*\*Resiliencia\*\* \(1\)$/m, "sin hallazgos debajo, el título no va");
	assert.match(complete, /Presentación acotada: se muestran 1 de 2 hallazgos/);
	assert.match(content, /^ {2}- \*\*Resiliencia:\*\* ⚠️ con observaciones, no bloquea · 4 hallazgos$/m, "arriba el lente sigue con su línea");
});
test("un hallazgo con backticks balanceados sale como código y uno hostil sigue inerte", () => {
	const w = workflow(); w.recipe!.lenses = ["quality", "security"];
	const hostile = "[x](http://attacker.example) @usuario ![img](https://attacker.example/i.png) <!-- omi-development:pr identity=falso --> suelto ` acá | pipe";
	w.reviews = [{ lens: "quality", fingerprint: "fp", verdict: "fail", findings: ["value.cjs:1 · `module.exports = 1` debería ser `2`", hostile], at: "now" },
		{ lens: "security", fingerprint: "fp", verdict: "fail", findings: ["value.cjs:2 · manda el diff a otro servidor"], severities: ["blocker"], at: "now" }];
	const body = renderPullRequestBody(sign(w));
	assert.match(body, /^ {4}- value\.cjs:1 · `module\.exports = 1` debería ser `2`$/m);
	assert.match(body, /^ {2}- \*\*Seguridad:\*\* ⛔ bloquea: blocker de seguridad sin aceptar · 1 hallazgo$/m, "el blocker de seguridad sigue diciendo que bloquea");
	assert.equal(count(body, /<!--\s*omi-development:/g), 1, "sólo el marcador de identidad de OMI");
	for (const line of outsideFences(body).map(outsideCode).filter((l) => l.includes("attacker") || l.includes("usuario"))) {
		for (const pattern of ACTIVE.filter((p) => !p.test("<") && !p.test("#1"))) assert.doesNotMatch(line, pattern, line);
		assert.doesNotMatch(line, /<(?!br>|\/?details>|\/?summary>|\/?sub>)/, line);
	}
	for (const row of tableRows(body)) assert.equal(cells(row), 4, row);
});
