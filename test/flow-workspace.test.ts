import assert from "node:assert/strict";
import { access, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { FlowWorkspaceLink, OutsideWorktreeError, registerWorkspaceTools } from "../src/tui/flow/workspace.ts";
import { tempDir } from "./helpers/io.ts";

// #133 Fase 1: el worktree inline. Mientras un flujo tiene la sesión, las tools de archivos trabajan en su worktree y
// rechazan lo de afuera; sin flujo, son las de Pi.
async function fixture(t: Parameters<typeof tempDir>[0]) {
	const home = await realpath(await tempDir(t)); const main = join(home, "repo"); const worktree = join(home, "repo-worktrees", "issue-42");
	await mkdir(main, { recursive: true }); await mkdir(join(worktree, ".git-dir"), { recursive: true });
	await writeFile(join(main, "a.txt"), "MAIN\n"); await writeFile(join(worktree, "a.txt"), "WORKTREE\n"); await writeFile(join(worktree, ".git"), "gitdir: x\n");
	await writeFile(join(home, "secret.txt"), "SECRET\n"); await symlink(join(home, "secret.txt"), join(worktree, "escape.txt"));
	await symlink(join(home, "no-existe"), join(worktree, "colgante"));
	const tools = new Map<string, ToolDefinition>();
	const pi = { registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); } } as unknown as ExtensionAPI;
	const link = new FlowWorkspaceLink();
	await registerWorkspaceTools(pi, link, main);
	const ctx = { cwd: main, sessionManager: { getSessionId: () => "s1" } } as unknown as ExtensionToolContext;
	const call = async (name: string, params: Record<string, unknown>) => {
		const result = await tools.get(name)!.execute("call", params, new AbortController().signal, undefined, ctx);
		return result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
	};
	return { home, main, worktree, link, call };
}

test("flow_workspace sin flujo: las tools son las de Pi, con el cwd de la sesión", async (t) => {
	const f = await fixture(t);
	assert.match(await f.call("read", { path: "a.txt" }), /MAIN/);
	assert.match(await f.call("read", { path: join(f.home, "secret.txt") }), /SECRET/, "sin flujo, una ruta absoluta se lee como siempre");
});

test("flow_workspace con flujo: read, write, edit y ls van al worktree, también con @ y rutas absolutas de adentro", async (t) => {
	const f = await fixture(t);
	f.link.set("s1", f.worktree);
	assert.match(await f.call("read", { path: "a.txt" }), /WORKTREE/);
	assert.match(await f.call("read", { path: `@${join(f.worktree, "a.txt")}` }), /WORKTREE/);
	await f.call("write", { path: "nuevo/dir/b.txt", content: "B\n" });
	assert.equal(await readFile(join(f.worktree, "nuevo/dir/b.txt"), "utf8"), "B\n");
	await f.call("edit", { path: "a.txt", edits: [{ oldText: "WORKTREE", newText: "EDITADO" }] });
	assert.equal(await readFile(join(f.worktree, "a.txt"), "utf8"), "EDITADO\n");
	assert.equal(await readFile(join(f.main, "a.txt"), "utf8"), "MAIN\n", "el repo principal no se toca");
	assert.match(await f.call("ls", {}), /nuevo/);
	f.link.set("s1", undefined);
	assert.match(await f.call("read", { path: "a.txt" }), /MAIN/, "al soltar el flujo vuelve al cwd de la sesión");
});

test("flow_workspace con flujo: rechaza rutas de afuera, symlinks que salen y Git del worktree", async (t) => {
	const f = await fixture(t);
	f.link.set("s1", f.worktree);
	for (const [name, params] of [
		["read", { path: join(f.main, "a.txt") }], ["read", { path: "../../repo/a.txt" }], ["read", { path: "escape.txt" }], ["read", { path: "~/secret.txt" }],
		["write", { path: join(f.main, "x.txt"), content: "x" }], ["write", { path: ".git", content: "x" }], ["edit", { path: ".git-dir/../../repo/a.txt", edits: [{ oldText: "MAIN", newText: "X" }] }],
		["grep", { pattern: "MAIN", path: f.main }], ["find", { pattern: "*.txt", path: ".." }], ["ls", { path: f.home }],
		["write", { path: "colgante/dentro.txt", content: "x" }], ["write", { path: "colgante", content: "x" }],
	] as const) await assert.rejects(f.call(name, params), OutsideWorktreeError, `${name} ${JSON.stringify(params)}`);
	await assert.rejects(access(join(f.home, "no-existe")), "un symlink colgante no crea su destino");
	// read de algo que no existe no prueba variantes del nombre (AM/PM, NFD, comillas) que nadie validó.
	await assert.rejects(f.call("read", { path: "no-hay.txt" }), /No existe no-hay\.txt en el worktree/);
	assert.equal(await readFile(join(f.main, "a.txt"), "utf8"), "MAIN\n");
});
