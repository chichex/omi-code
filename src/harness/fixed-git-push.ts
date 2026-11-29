// Transporte de un push autorizado: gitdir privado sin aliases/url-rewrites del checkout mutable.
// La lectura del ref remoto (ls-remote) usa el mismo transporte, destino y credencial: es la fuente de verdad de si el push llegó.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { CommandResult, Runner } from "../core/exec.ts";
import type { WorkflowV2 } from "./model.ts";
import type { CorrectionPushRequest } from "./correction-schema.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
const GIT_OPTIONS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];
async function withPrivateGit<T>(checkout: WorkflowV2["checkout"], objectLength: number, runner: Runner, signal: AbortSignal, use: (git: (args: string[]) => Promise<CommandResult>) => Promise<T>): Promise<T> {
 const directory = await mkdtemp(join(tmpdir(), "omi-fixed-push-"));
 // El helper de auth es fijo y habla con Git por su pipe, nunca por el contexto/salida del modelo.
 const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0", GIT_CONFIG_PARAMETERS: "", GIT_NAMESPACE: "", GIT_TERMINAL_PROMPT: "0", GIT_DIR: directory, GIT_COMMON_DIR: directory,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(checkout.commonDir, "objects")) };
 try {
  signal.throwIfAborted();
  const initialized = await runner.run("git", ["init", "--bare", "--quiet", "--template=", `--object-format=${objectLength === 64 ? "sha256" : "sha1"}`, directory], { cwd: directory, signal, env });
  if (initialized.code !== 0) throw new Error("No se pudo preparar el transporte privado de push"); signal.throwIfAborted();
  return await use(args => runner.run("git", ["--git-dir", directory, ...GIT_OPTIONS, ...args], { cwd: directory, signal, env }));
 } finally { await rm(directory, { recursive: true, force: true }); }
}
export async function fixedGitPush(checkout: WorkflowV2["checkout"], destination: string, request: CorrectionPushRequest, runner: Runner, signal: AbortSignal): Promise<void> {
 await withPrivateGit(checkout, request.head.length, runner, signal, async git => {
  const result = await git(["push", "--no-follow-tags", "--no-mirror", destination, `${request.head}:refs/heads/${request.branch}`]);
  if (result.code !== 0) throw new Error("Push no confirmado; observar SHA sin repetir la mutación");
 });
}
/** sha: el ref remoto existe con ese valor. absent: la lectura anduvo y la rama no existe. unreadable: no se pudo leer; no prueba nada. */
export type RemoteBranch = { kind: "sha"; sha: string } | { kind: "absent" } | { kind: "unreadable"; reason: string };
/** Lee `refs/heads/<branch>` del remoto con ls-remote. Sólo lee; jamás empuja. Un error de lectura es `unreadable`, nunca «ausente». */
export async function readRemoteBranchHead(checkout: WorkflowV2["checkout"], destination: string, request: { branch: string; head: string }, runner: Runner, signal: AbortSignal): Promise<RemoteBranch> {
 const ref = `refs/heads/${request.branch}`;
 try {
  const result = await withPrivateGit(checkout, request.head.length, runner, signal, git => git(["ls-remote", "--refs", destination, ref]));
  if (result.code !== 0) return { kind: "unreadable", reason: `git ls-remote terminó con código ${result.code}` };
  const lines = result.stdout.split("\n").map(line => line.trim()).filter(Boolean), exact: string[] = [];
  for (const line of lines) {
   const match = /^([a-f0-9]{40}(?:[a-f0-9]{24})?)\t(\S+)$/.exec(line);
   if (!match) return { kind: "unreadable", reason: "salida inesperada de git ls-remote" };
   if (match[2] === ref) exact.push(match[1]!);
  }
  if (exact.length > 1) return { kind: "unreadable", reason: "git ls-remote devolvió el ref más de una vez" };
  return exact[0] ? { kind: "sha", sha: exact[0] } : { kind: "absent" };
 } catch (error) { return { kind: "unreadable", reason: error instanceof Error ? error.message.slice(0, 200) : "lectura cancelada" }; }
}
/** El único destino permitido: el push URL de origin, único y de este repo. Sirve para empujar y para leer el ref. */
export async function originDestination(root: string, repo: string, runner: Runner, signal: AbortSignal): Promise<string> {
 const origin = await runner.run("git", ["-c", "core.fsmonitor=false", "remote", "get-url", "--push", "--all", "origin"], { cwd: root, signal });
 const urls = origin.stdout.trim().split("\n"), match = /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(urls[0] ?? "");
 lifecycleAssert(origin.code === 0 && urls.length === 1 && match?.[1]?.toLowerCase() === repo, "origin efectivo ajeno/múltiple; no se infiere destino");
 signal.throwIfAborted(); const destination = urls[0]; lifecycleAssert(destination, "destino ausente"); return destination;
}
