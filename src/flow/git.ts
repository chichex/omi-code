// Git de OMI Flow: la base fijada desde origin/main, el worktree del issue, llevar los cambios sin commitear del repo
// principal, lo que lee el Implementador (status, diff, log) y el commit y el push que hace OMI. Ningún comando corre hooks
// ni fsmonitor: el worktree lo edita un agente y un hook versionado (husky, core.hooksPath) correría su código.
import { lstat, mkdir, realpath } from "node:fs/promises";
import { devNull } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandResult, Runner } from "../core/exec.ts";
import { redact } from "./findings.ts";

const SAFE = ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${devNull}`, "-c", "core.quotePath=false"];
const ENV = { GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0" };
export const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

export interface Git { runner: Runner; signal?: AbortSignal }
export async function gitRun(git: Git, cwd: string, args: string[], maxOutputBytes = 16 * 1024 * 1024): Promise<CommandResult> {
	git.signal?.throwIfAborted();
	return git.runner.run("git", [...SAFE, ...args], { cwd, env: ENV, maxOutputBytes, ...(git.signal ? { signal: git.signal } : {}) });
}
const tail = (value: string) => value.trim().split("\n").slice(-6).join("\n").slice(-1500);
export async function gitOk(git: Git, cwd: string, args: string[], what: string): Promise<string> {
	const result = await gitRun(git, cwd, args);
	if (result.code !== 0) throw new Error(`${what}: git ${args[0]} terminó con ${result.code}${result.stderr.trim() ? `\n${tail(result.stderr)}` : ""}`);
	return result.stdout;
}

/** Trae main de origin y devuelve su commit: la base del flujo. Sin red o sin origin, el flujo no arranca. */
export async function fetchBase(git: Git, root: string): Promise<string> {
	await gitOk(git, root, ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"], "No se pudo traer main de origin");
	const commit = (await gitOk(git, root, ["rev-parse", "--verify", "refs/remotes/origin/main^{commit}"], "No hay origin/main")).trim();
	if (!SHA.test(commit)) throw new Error("origin/main no es un commit válido");
	return commit;
}

export const FLOW_FILE = ".omi/flow.json";
/** El `.omi/flow.json` de la base, sin validar; null si no está. Un archivo que no es JSON no corre. */
export async function readFlowFile(git: Git, root: string, commit: string): Promise<unknown> {
	if (!SHA.test(commit)) throw new Error("Base inválida");
	const present = await gitRun(git, root, ["cat-file", "-e", `${commit}:${FLOW_FILE}`]);
	if (present.code !== 0) return null;
	const blob = await gitRun(git, root, ["cat-file", "blob", `${commit}:${FLOW_FILE}`], 256 * 1024);
	if (blob.code !== 0) throw new Error(`No se pudo leer ${FLOW_FILE} de origin/main`);
	try { return JSON.parse(blob.stdout); }
	catch { throw new Error(`${FLOW_FILE} de origin/main no es JSON válido`); }
}

/** `omi/<N>-<slug>`, con el slug del título tapado. Ej.: «Arreglá el login» → omi/42-arregla-el-login. */
export function flowBranch(issue: number, title: string): string {
	const slug = redact(title).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
	return `omi/${issue}${slug ? `-${slug}` : ""}`;
}
/** Al lado del repo principal, como los worktrees de Issues: `<repo>-worktrees/omi-<N>`. */
export function flowWorktreePath(mainRoot: string, issue: number): string {
	return join(dirname(mainRoot), `${basename(mainRoot)}-worktrees`, `omi-${issue}`);
}

async function registered(git: Git, root: string): Promise<{ worktree: string; branch?: string }[]> {
	const trees: { worktree: string; branch?: string }[] = [];
	for (const field of (await gitOk(git, root, ["worktree", "list", "--porcelain", "-z"], "No se pudo leer git worktree list")).split("\0")) {
		if (field.startsWith("worktree ")) trees.push({ worktree: field.slice(9) });
		else if (field.startsWith("branch ") && trees.length) trees[trees.length - 1]!.branch = field.slice(7);
	}
	return trees;
}
const exists = async (path: string) => { try { await lstat(path); return true; } catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return false; throw error; } };

/** Deja el worktree del flujo listo en su rama. Uno que ya existe se reusa sólo si Git lo tiene registrado en esa rama. */
export async function ensureWorktree(git: Git, mainRoot: string, plan: { path: string; branch: string; base: string }): Promise<string> {
	const trees = await registered(git, mainRoot);
	const tree = trees.find((t) => resolve(t.worktree) === resolve(plan.path));
	if (await exists(plan.path)) {
		if (!tree || tree.branch !== `refs/heads/${plan.branch}`) throw new Error(`Ya existe ${plan.path} y no es el worktree de ${plan.branch}. No se tocó nada; revisá git worktree list.`);
		return realpath(plan.path);
	}
	if (tree) throw new Error(`Falta el worktree registrado en ${plan.path}. Recuperalo con git worktree repair o git worktree prune; OMI no lo recrea.`);
	const branch = await gitRun(git, mainRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${plan.branch}`]);
	if (branch.code !== 0 && branch.code !== 1) throw new Error(`No se pudo comprobar si existe la rama ${plan.branch}`);
	await mkdir(dirname(plan.path), { recursive: true });
	await gitOk(git, mainRoot, branch.code === 0 ? ["worktree", "add", "--quiet", "--", plan.path, plan.branch] : ["worktree", "add", "--quiet", "-b", plan.branch, "--", plan.path, plan.base], "No se pudo crear el worktree");
	return realpath(plan.path);
}

/** Al terminar el flujo, borra su worktree; la rama queda, con sus commits. No lo borra si tiene cambios fuera de `ignore`
 * (lo que dejaron el setup y los gates): devuelve esos archivos. Uno que ya no está no es un error. */
export async function removeWorktree(git: Git, mainRoot: string, plan: { path: string; branch: string; ignore: readonly string[] }): Promise<{ removed: boolean; foreign: string[] }> {
	if (!await exists(plan.path)) return { removed: false, foreign: [] };
	const target = await realpath(plan.path);
	let tree: { worktree: string; branch?: string } | undefined;
	for (const t of await registered(git, mainRoot)) if (await realpath(t.worktree).catch(() => resolve(t.worktree)) === target) tree = t;
	if (!tree || tree.branch !== `refs/heads/${plan.branch}`) throw new Error(`${plan.path} ya no es el worktree de ${plan.branch}: no se borra`);
	const ignore = new Set(plan.ignore), foreign = (await changedFiles(git, target)).filter((file) => !ignore.has(file));
	if (foreign.length) return { removed: false, foreign };
	// --force: lo que dejaron el setup y los gates cuenta como cambio para Git, no para el flujo.
	await gitOk(git, mainRoot, ["worktree", "remove", "--force", target], "No se pudo borrar el worktree");
	return { removed: true, foreign: [] };
}

/** Los archivos con cambios sin commitear, también los nuevos. Con -z, un rename o una copia trae la ruta original en el
 * registro siguiente, sin status: se saltea. */
export async function changedFiles(git: Git, root: string): Promise<string[]> {
	const records = (await gitOk(git, root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], "No se pudo leer git status")).split("\0");
	const files: string[] = [];
	for (let i = 0; i < records.length; i++) {
		const record = records[i]!;
		if (record.length < 4) continue;
		files.push(record.slice(3));
		if (/[RC]/.test(record.slice(0, 2))) i++;
	}
	return files;
}

/** Lleva los cambios sin commitear (también los archivos nuevos) del repo principal al worktree. Si no aplican sobre la base,
 * los deja donde estaban y falla. Devuelve los archivos que llevó. `only`: lleva sólo esos (lo que ya estaba sin commitear al arrancar el flujo): lo que cambió
 * después en el repo principal no es del flujo y queda donde está. */
export async function carryChanges(git: Git, from: string, to: string, label: string, only?: readonly string[]): Promise<string[]> {
	const dirty = await changedFiles(git, from), files = only ? dirty.filter((file) => only.includes(file)) : dirty;
	if (!files.length) return [];
	const stashTip = async () => (await gitRun(git, from, ["rev-parse", "--verify", "--quiet", "refs/stash"])).stdout.trim();
	const before = await stashTip();
	await gitOk(git, from, ["stash", "push", "--include-untracked", "--quiet", "-m", label, ...(only ? ["--", ...files.map((file) => `:(literal)${file}`)] : [])], "No se pudieron guardar los cambios sin commitear");
	// Un push que no guardó nada (por ejemplo, sólo un submódulo sucio) deja refs/stash en un stash viejo de la persona: ése no se lleva.
	const stash = await stashTip();
	if (!stash || stash === before) return [];
	const applied = await gitRun(git, to, ["stash", "apply", "--quiet", stash]);
	if (applied.code !== 0) {
		// El worktree es nuevo: limpiarlo no pierde nada. El repo principal vuelve a tener sus cambios.
		await gitRun(git, to, ["reset", "--hard", "--quiet"]); await gitRun(git, to, ["clean", "-fdq"]);
		const back = await gitRun(git, from, ["stash", "pop", "--quiet", "--index"]);
		throw new Error(back.code === 0 ? "Los cambios sin commitear del repo principal no aplican sobre origin/main: quedaron en el repo principal. Commitealos o descartalos y volvé a /omi-flow." : `Los cambios sin commitear no aplican sobre origin/main y no se pudieron devolver: están en git stash (${stash.slice(0, 12)}).`);
	}
	const index = (await gitOk(git, from, ["stash", "list", "--format=%H"], "No se pudo leer git stash")).split("\n").indexOf(stash);
	if (index >= 0) await gitRun(git, from, ["stash", "drop", "--quiet", `stash@{${index}}`]);
	return files;
}

/** El worktree sigue en la rama del flujo: nadie hizo checkout de otra cosa. */
export async function assertBranch(git: Git, root: string, branch: string): Promise<void> {
	const ref = (await gitRun(git, root, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim();
	if (ref !== `refs/heads/${branch}`) throw new Error(`El worktree ya no está en ${branch} (está en ${ref.replace(/^refs\/heads\//, "") || "HEAD separado"}). Volvé a esa rama y reintentá con /omi-flow.`);
}

/** Lo que mira el Implementador: status, el diff contra la base (también los archivos nuevos) y los commits del flujo. */
export async function readStatus(git: Git, root: string): Promise<string> {
	return gitOk(git, root, ["status", "--short", "--untracked-files=all"], "No se pudo leer git status");
}
export async function readDiff(git: Git, root: string, base: string): Promise<string> {
	const tracked = await gitOk(git, root, ["diff", "--no-ext-diff", "--no-textconv", "--color=never", base, "--"], "No se pudo leer el diff");
	const untracked = (await gitOk(git, root, ["ls-files", "--others", "--exclude-standard", "-z"], "No se pudo leer los archivos nuevos")).split("\0").filter(Boolean);
	return [tracked, ...untracked.map((file) => `Archivo nuevo sin agregar: ${file}`)].filter(Boolean).join("\n");
}
/** El diff de la base fijada al commit revisado, sin lo que haya en el worktree: los lentes ven lo que se mergea. */
export async function readCommitDiff(git: Git, root: string, base: string, commit: string): Promise<string> {
	if (!SHA.test(base) || !SHA.test(commit)) throw new Error("Commit inválido");
	return gitOk(git, root, ["diff", "--no-ext-diff", "--no-textconv", "--color=never", base, commit, "--"], "No se pudo leer el diff del PR");
}
export async function readLog(git: Git, root: string, base: string): Promise<string> {
	return gitOk(git, root, ["log", "--no-notes", "--format=%h %s", `${base}..HEAD`], "No se pudo leer git log");
}

/** OMI commitea esos archivos del worktree (los que cambió el Implementador) con su mensaje. undefined: no había nada que commitear. */
export async function commitPaths(git: Git, root: string, branch: string, message: string, paths: readonly string[]): Promise<string | undefined> {
	await assertBranch(git, root, branch);
	if (!paths.length) return undefined;
	// Rutas literales: un nombre con * o :(top) no amplía lo que se agrega.
	await gitOk(git, root, ["--literal-pathspecs", "add", "--all", "--", ...paths], "No se pudo agregar el cambio");
	const staged = await gitRun(git, root, ["diff", "--cached", "--quiet"]);
	if (staged.code === 0) return undefined;
	if (staged.code !== 1) throw new Error("No se pudo comparar el cambio");
	await gitOk(git, root, ["commit", "--quiet", "-m", message], "No se pudo commitear");
	return (await gitOk(git, root, ["rev-parse", "--verify", "HEAD"], "No se pudo leer el commit")).trim();
}

export async function headOf(git: Git, root: string): Promise<string> {
	return (await gitOk(git, root, ["rev-parse", "--verify", "HEAD"], "No se pudo leer HEAD")).trim();
}
/** El commit de la rama en origin; undefined si no existe. */
export async function remoteHead(git: Git, root: string, branch: string): Promise<string | undefined> {
	const out = await gitOk(git, root, ["ls-remote", "--refs", "origin", `refs/heads/${branch}`], "No se pudo leer la rama en origin");
	const sha = out.trim().split(/\s+/)[0];
	return sha && SHA.test(sha) ? sha : undefined;
}
/** Push del commit exacto a la rama del flujo, sin force ni tags. */
export async function pushBranch(git: Git, root: string, sha: string, branch: string): Promise<void> {
	if (!SHA.test(sha) || !branch.startsWith("omi/")) throw new Error("Push inválido");
	await gitOk(git, root, ["push", "--quiet", "--no-follow-tags", "origin", `${sha}:refs/heads/${branch}`], `No se pudo empujar ${branch}`);
}
