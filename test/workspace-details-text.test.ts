// Los avisos del detalle no prometen un Enter directo: con confirmLabel hay que elegir la acción con Tab.
// Sin acción (un issue, desde #133), el detalle no habla de Tab.
import assert from "node:assert/strict";
import { test } from "node:test";
import { githubDetail, workspaceDetail } from "../src/tui/workspace/details.ts";
import type { InfoDetail } from "../src/tui/workspace/details.ts";

const flat = (detail: InfoDetail): string => detail.content.map((entry) => typeof entry === "string" ? entry : "text" in entry ? entry.text : "").join("\n");
const item = { number: 1, title: "T", author: "a", labels: [], url: "u", updatedAt: "", draft: false, head: "h", base: "b", review: "" };

// #133: el detalle de un issue es de sólo lectura. No ofrece una acción, así que no pide elegirla con Tab.
test("detalle de issue: sólo lectura, sin acción ni aviso de Tab, también con una preparación vieja", () => {
	for (const saved of [undefined, ...["ready", "pending"].map((phase) => ({ record: { phase, state: { triage: { type: "fix" }, branch: "b", worktree: "w" } } }))]) {
		const detail = githubDetail({ kind: "issues", item, saved, body: "", staleBody: false } as never);
		assert.equal(detail.options?.confirmLabel, undefined); assert.match(detail.options?.subtitle ?? "", /sólo lectura/);
		const text = flat(detail); assert.doesNotMatch(text, /Tab|Enter pide|iniciar trabajo|retomar trabajo/);
	}
});

test("detalle del worktree enlazado: el aviso pide elegir con Tab antes de Enter", () => {
	const git = { linked: true, branch: "x", detached: false, root: "/r", mainRoot: "/m", changeCount: 0, tracking: false } as never;
	const text = flat(workspaceDetail({ cwd: "/r", git, gitError: false }));
	assert.match(text, /Tab/); assert.doesNotMatch(text, /(^|[.:\n] ?)Enter vuelve/);
});

// #122: la fila de Issues y PRs ya no muestra el autor porque está en el detalle (Enter). Este test lo fija.
test("detalle de issue y PR: el autor está en el detalle que abre Enter, y no hay rama ni worktree preparados", () => {
	const entries = (detail: InfoDetail) => new Map(detail.content.flatMap((entry) => typeof entry !== "string" && "label" in entry ? [[entry.label, entry.value] as const] : []));
	const issue = entries(githubDetail({ kind: "issues", item: { ...item, author: "ada" }, body: "" }));
	assert.equal(issue.get("Autor"), "ada");
	for (const gone of ["Clasificación local", "Rama", "Worktree"]) assert.equal(issue.has(gone), false, gone);
	const pr = entries(githubDetail({ kind: "prs", item: { ...item, author: "grace" }, body: "" }));
	assert.equal(pr.get("Autor"), "grace", "el autor de un PR también está en su detalle");
});
