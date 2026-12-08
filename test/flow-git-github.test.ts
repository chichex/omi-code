import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { processRunner } from "../src/core/exec.ts";
import { carryChanges, changedFiles } from "../src/flow/git.ts";
import { findPullRequest, readIssue } from "../src/flow/github.ts";
import { tempDir } from "./helpers/io.ts";
import { fakeRunner } from "./helpers/runner.ts";

// #133 Fase 1: hallazgos del review de #136 sobre Git y GitHub.
const git = { runner: processRunner };
async function repo(t: Parameters<typeof tempDir>[0]) {
	const home = await realpath(await tempDir(t)), root = join(home, "repo");
	const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	await mkdir(root); run(root, "init", "-q", "-b", "main"); run(root, "config", "user.email", "t@t.test"); run(root, "config", "user.name", "T"); run(root, "config", "commit.gpgsign", "false");
	await writeFile(join(root, "a.txt"), "A\n"); run(root, "add", "."); run(root, "commit", "-q", "-m", "init");
	return { home, root, run };
}

test("flow_git: un rename cuenta una vez, con su ruta nueva", async (t) => {
	const r = await repo(t);
	r.run(r.root, "mv", "a.txt", "b.txt"); await writeFile(join(r.root, "nuevo.txt"), "N\n");
	assert.deepEqual((await changedFiles(git, r.root)).sort(), ["b.txt", "nuevo.txt"]);
});

test("flow_git: si stash push no guarda nada, no se lleva un stash viejo de la persona", async (t) => {
	const r = await repo(t), other = join(r.home, "other");
	await mkdir(other); r.run(other, "init", "-q", "-b", "main"); r.run(other, "-c", "user.email=t@t.test", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "sub");
	r.run(r.root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", other, "sub"); r.run(r.root, "commit", "-q", "-m", "sub");
	// El stash viejo de la persona, y después sólo el submódulo sucio: git stash push sale bien sin guardar nada.
	await writeFile(join(r.root, "a.txt"), "MIO\n"); r.run(r.root, "stash", "push", "-q", "-m", "mi stash viejo");
	await writeFile(join(r.root, "sub", "sucio.txt"), "x\n");
	const target = join(r.home, "wt"); r.run(r.root, "worktree", "add", "-q", target, "HEAD");
	assert.deepEqual(await carryChanges(git, r.root, target, "omi-flow #42"), []);
	assert.match(r.run(r.root, "stash", "list"), /mi stash viejo/, "el stash viejo sigue en el repo principal");
	assert.equal(await readFile(join(target, "a.txt"), "utf8"), "A\n", "y no llegó al worktree");
});

test("flow_github: un PR de un fork con la misma rama no cuenta ni rompe la búsqueda", async () => {
	const pr = (number: number, cross: boolean, state = "OPEN") => ({ number, url: `https://github.com/test/repo/pull/${number}`, state, isDraft: true, headRefName: "omi/42-x", headRefOid: "a".repeat(40), isCrossRepository: cross });
	const runner = fakeRunner((command, args) => command === "gh" && args[1] === "list" ? { stdout: JSON.stringify([pr(7, true), pr(8, false)]) } : {});
	assert.equal((await findPullRequest({ runner }, "/", "test/repo", "omi/42-x"))?.number, 8);
	const forkOnly = fakeRunner(() => ({ stdout: JSON.stringify([pr(7, true)]) }));
	assert.equal(await findPullRequest({ runner: forkOnly }, "/", "test/repo", "omi/42-x"), undefined);
});

test("flow_github: el título y el cuerpo de un issue llegan sin controles ni marcas bidi", async () => {
	const runner = fakeRunner(() => ({ stdout: JSON.stringify({ number: 42, title: "Arreglar\x1b[2J\u202e login", body: "línea\n\tcon tab\x07", url: "https://github.com/test/repo/issues/42", state: "OPEN" }) }));
	const issue = await readIssue({ runner }, "/", "test/repo", 42);
	assert.equal(issue.title, "Arreglar[2J login"); assert.equal(issue.body, "línea\n\tcon tab");
});
