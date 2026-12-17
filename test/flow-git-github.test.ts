import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { processRunner } from "../src/core/exec.ts";
import { carryChanges, changedFiles } from "../src/flow/git.ts";
import { createDraftPullRequest, findPullRequest, gh, GitHubError, readIssue, readRunHead } from "../src/flow/github.ts";
import { unreachable } from "../src/flow/github-comments.ts";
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

test("flow_github: las lecturas reconocen fallos transitorios aunque el motivo esté antes del recorte", async () => {
	for (const reason of ["HTTP 500", "HTTP 502", "HTTP 503", "HTTP 504", "secondary rate limit (HTTP 403)", "read: connection reset by peer", "dial tcp: i/o timeout", "dial tcp: connect: connection timed out", "context deadline exceeded",
		"connection refused", "network is unreachable", "no such host", "error connecting to", "unexpected EOF", "operation timed out", "request timed out"]) {
		const waits: number[] = [];
		const runner = fakeRunner(() => runner.commands.length <= 3 ? { code: 1, stderr: `${reason}\nuno\ndos\ntres` } : { stdout: "ok" });
		assert.equal(await gh({ runner, sleep: async (ms) => { waits.push(ms); } }, "/", ["pr", "view"]), "ok", reason);
		assert.equal(runner.commands.length, 4, reason);
		assert.deepEqual(waits, [5000, 15_000, 45_000], reason);
	}
});

test("flow_github: un 4xx habitual o un número suelto no se reintenta", async () => {
	for (const stderr of ["HTTP 404", "HTTP 422: timeout", "HTTP 403: context deadline exceeded", "HTTP 429", "HTTP 404: unexpected EOF", "error en objeto 503"]) {
		const runner = fakeRunner(() => ({ code: 1, stderr }));
		await assert.rejects(gh({ runner, sleep: async () => assert.fail("no debe esperar") }, "/", ["pr", "view"]), { message: `GitHub no pudo completar gh pr view: ${stderr}` });
		assert.equal(runner.commands.length, 1);
	}
	const runner = fakeRunner(() => { throw new Error("fallo local: timeout"); });
	await assert.rejects(gh({ runner, sleep: async () => assert.fail("no debe esperar") }, "/", ["pr", "view"]), GitHubError);
	assert.equal(runner.commands.length, 1);
	const rate = fakeRunner(() => ({ code: 1, stderr: "secondary rate limit (HTTP 403)" }));
	await assert.rejects(gh({ runner: rate }, "/", ["pr", "comment"], { write: true }), (error: unknown) => error instanceof GitHubError && !unreachable(error));
});

test("flow_github (#198): antes de un rerun, valida el id y el SHA que devolvió run view", async () => {
	const headSha = "a".repeat(40);
	for (const data of [{ databaseId: 102, headSha }, { databaseId: 101, headSha: "main" }, { databaseId: 101 }, { databaseId: 101, headSha }]) {
		const runner = fakeRunner(() => ({ stdout: JSON.stringify(data) }));
		const read = readRunHead({ runner }, "/", "test/repo", 101);
		if (data.databaseId === 101 && data.headSha === headSha) assert.equal(await read, headSha);
		else await assert.rejects(read, /otro run o no informó un SHA válido/);
		assert.deepEqual(runner.commands.map(({ args }) => args), [["run", "view", "101", "--repo", "test/repo", "--json", "databaseId,headSha"]]);
	}
});

test("flow_github (#198): un corte de red en una escritura sin verificación no se reenvía", async () => {
	const runner = fakeRunner(() => ({ code: 1, stderr: "dial tcp: connect: network is unreachable" }));
	await assert.rejects(gh({ runner, sleep: async () => assert.fail("no debe esperar") }, "/", ["run", "rerun", "101"], { write: true }),
		(error: unknown) => error instanceof GitHubError && error.transient !== undefined);
	assert.equal(runner.commands.length, 1);
});

test("flow_github: un create con 503 sólo se repite si la búsqueda por rama no encontró un PR", async () => {
	const branch = "omi/42-x", repo = "test/repo", pr = { branch, title: "Arreglo", body: "Closes #42" };
	const opened = { number: 8, url: `https://github.com/${repo}/pull/8`, state: "OPEN", isDraft: true, headRefName: branch, headRefOid: "a".repeat(40), isCrossRepository: false };
	for (const mode of ["ausente", "abierto", "último intento", "búsqueda fallida", "sólo forks al tope", "abierto al tope"] as const) {
		let attempts = 0;
		const calls: string[] = [];
		const runner = fakeRunner((_command, args) => {
			calls.push(args[1]!);
			if (args[1] === "create") {
				attempts++;
				return mode === "ausente" && attempts === 2 ? {} : { code: 1, stderr: "HTTP 503 (create)" };
			}
			if (mode === "búsqueda fallida") return { code: 1, stderr: "HTTP 502 (list)" };
			if (mode === "sólo forks al tope" || mode === "abierto al tope") {
				const limit = Number(args[args.indexOf("--limit") + 1]);
				assert.equal(limit, 100);
				const items = Array.from({ length: limit }, (_, i) => ({ ...opened, number: i + 100, isCrossRepository: true }));
				if (mode === "abierto al tope") items[limit - 1] = opened;
				return { stdout: JSON.stringify(items) };
			}
			const found = mode === "abierto" || (mode === "ausente" && attempts === 2) || attempts === 4;
			return { stdout: JSON.stringify(found ? [opened] : []) };
		});
		const result = createDraftPullRequest({ runner, sleep: async (ms) => { calls.push(`espera ${ms}`); } }, "/", repo, pr);
		if (mode === "búsqueda fallida" || mode === "sólo forks al tope") {
			await assert.rejects(result, /HTTP 503 \(create\)/);
			assert.deepEqual(calls, ["create", "espera 5000", "list"]);
		} else {
			assert.equal((await result).number, 8);
			assert.deepEqual(calls, mode === "ausente" ? ["create", "espera 5000", "list", "create", "list"]
				: mode === "abierto" || mode === "abierto al tope" ? ["create", "espera 5000", "list"]
					: ["create", "espera 5000", "list", "create", "espera 15000", "list", "create", "espera 45000", "list", "create", "list"]);
		}
	}
});
