// Adaptador del workflow fuerte. Se ejecuta desde el checkout confiable, nunca desde el árbol del PR.
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, unlink, writeFile, appendFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ReviewDiagnosticsSchema, ReviewMetadataSchema, buildReviewArtifact, parseReviewDispatchInputs, reviewLine, type GhaReviewArtifact, type ReviewDiagnostics } from "./review/contract.ts";
import { GitHubReadClient, gitRef } from "./review/github-read.ts";
import { PullSchema, githubChecked } from "./review/github-schema.ts";
import { reviewFailure, runReadonlyGhaReview, type ReadonlyReviewOptions, type ReadonlyReviewResult } from "./review-runner.ts";
import { fixedReviewMaterial, readReviewGit as git, sensitive, MAX_REVIEW_MATERIAL_BYTES } from "./review/material.ts";
export { MAX_REVIEW_MATERIAL_BYTES } from "./review/material.ts";
const { baseSha: _base, diffBaseSha: _diff, materialHash: _hash, materialComplete: _complete, fileCount: _count, ...ContextFields } = ReviewMetadataSchema.properties;
const ContextSchema = Type.Object(ContextFields, { additionalProperties: false });
const InspectionSchema = Type.Object({ ...ContextFields, baseSha: ReviewMetadataSchema.properties.baseSha, headBranch: Type.String({ minLength: 1, maxLength: 128 }), baseBranch: Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false });
export type ReviewInspection = Static<typeof InspectionSchema>;
function fail(message: string): never { throw new Error(message); }
export async function inspectReviewSubject(context: unknown, readPull: () => Promise<unknown>): Promise<ReviewInspection> {
 if (!Value.Check(ContextSchema, context)) fail("Metadata de workflow inválida");
 const pull = githubChecked(PullSchema, await readPull());
 if (pull.number !== context.pr || pull.head.sha !== context.headSha || pull.base.repo.full_name.toLowerCase() !== context.repo || pull.state !== "open" || pull.merged || !gitRef(pull.head.ref) || !gitRef(pull.base.ref)) fail("PR/HEAD/base ajenos o no vigentes");
 return { ...context, baseSha: pull.base.sha, headBranch: pull.head.ref, baseBranch: pull.base.ref };
}
export async function prepareReviewMaterial(options: { trustedRoot: string; prRoot: string; inspection: unknown }): Promise<{ metadata: Static<typeof ReviewMetadataSchema>; prompt: string }> {
 if (!isAbsolute(options.trustedRoot) || !isAbsolute(options.prRoot) || resolve(options.trustedRoot) === resolve(options.prRoot) || !Value.Check(InspectionSchema, options.inspection)) fail("Checkouts/inspección de review inválidos");
 const inspection = options.inspection;
 if ((await git(options.trustedRoot, ["rev-parse", "HEAD"])).trim() !== inspection.workflowSha || (await git(options.prRoot, ["rev-parse", "HEAD"])).trim() !== inspection.headSha) fail("Checkout confiable o PR cambió de SHA");
 const material = await fixedReviewMaterial(options.prRoot, { repo: inspection.repo, pr: inspection.pr, headSha: inspection.headSha, baseSha: inspection.baseSha, correlationId: inspection.correlationId });
 const { headBranch: _headBranch, baseBranch: _baseBranch, ...metadata } = inspection;
 return { metadata: { ...metadata, diffBaseSha: material.diffBaseSha, materialHash: material.materialHash, materialComplete: material.complete, fileCount: material.fileCount }, prompt: material.prompt };
}
/** Deja el checkout del PR sin lo que el reviewer no puede leer, antes de darle Read, Grep y Glob: los archivos sensibles (`sensitive`), los symlinks que apuntan afuera del
 * checkout (o a un archivo sensible o a nada) y lo que no es un archivo ni una carpeta. No entra en `.git`. Devuelve cuántos sacó. Fallar acá corta el review: sin esto no se lo lanza. Con `signal`, se interrumpe (tira su
 * motivo) en cuanto se corta: un checkout enorme no se come el plazo del reviewer sin que nadie lo note. */
export async function sanitizeCheckout(root: string, signal?: AbortSignal): Promise<number> {
 const base = await realpath(root); let removed = 0;
 const portable = (path: string) => path.split(sep).join("/");
 const walk = async (directory: string): Promise<void> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
   signal?.throwIfAborted();
   if (directory === base && entry.name === ".git") continue;
   const path = join(directory, entry.name);
   if (entry.isDirectory()) { await walk(path); continue; }
   let remove = sensitive(portable(relative(base, path)));
   if (!remove && entry.isSymbolicLink()) {
    try { const target = relative(base, await realpath(path)); remove = target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target) || target.split(sep).includes(".git") || sensitive(portable(target)); } catch { remove = true; }
   } else if (!remove && !entry.isFile()) remove = true;
   if (remove) { await unlink(path); removed++; }
  }
 };
 await walk(base);
 return removed;
}
/** Dónde queda el `.git` del checkout del PR mientras corre el reviewer: al lado del checkout (el mismo disco, así mover es un rename) y fuera de lo que sus tools pueden ver. */
export const hiddenGit = (prRoot: string): string => `${prRoot}-git`;
/** Aparta `.git` del checkout del PR: Grep y Glob recorren todo el checkout, y un patrón que no lo nombra (`.g[i]t/**`) o una búsqueda sin filtro lo alcanzaría. Sin `.git` adentro no hay qué evitar. */
export async function hideGit(prRoot: string): Promise<void> { await rename(join(prRoot, ".git"), hiddenGit(prRoot)); }
/** Lo devuelve a su lugar (el paso que cierra el review lo necesita para comprobar el HEAD). Sin nada apartado, no hace nada; si no puede, tira: sin `.git` el cierre falla y el review no acredita. */
export async function restoreGit(prRoot: string): Promise<void> {
 const hidden = hiddenGit(prRoot);
 if (!await lstat(hidden).then(() => true, () => false)) return;
 await rename(hidden, join(prRoot, ".git"));
}
async function privateJson(path: string, value: unknown): Promise<void> {
 const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
 try { const entry = await file.stat(); if (!entry.isFile() || entry.nlink !== 1) fail("Archivo de review inseguro"); await file.chmod(0o600); await file.truncate(0); await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
}
async function readJson(path: string): Promise<unknown> {
 const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
 try { const entry = await file.stat(); if (!entry.isFile() || entry.nlink !== 1 || entry.size > 8 * 1024 * 1024) fail("Archivo de review inseguro/grande"); return JSON.parse(await file.readFile("utf8")); } finally { await file.close(); }
}
/** Cuánto dura el reviewer, como mucho, contado desde que arranca el job: 17 de los 20 minutos del job (`timeout-minutes`). Lo que sobra alcanza para devolver `.git`, revalidar el PR y subir el recibo. También
 * descuenta el checkout, `npm ci` y `prepare`, que corren antes del reviewer: el SDK nunca recibe un plazo que el job no pueda cumplir. */
export const REVIEW_BUDGET_MS = 17 * 60_000;
/** El plazo absoluto del reviewer (ms desde la época) a partir de la marca de inicio que deja el primer paso del job (`REVIEW_STARTED_AT`, segundos desde la época, del reloj del runner): `min(marca, ahora) + 17 min`.
 * Una marca en el futuro no estira el plazo más allá de 17 min desde ahora. undefined si la marca falta o no es un número válido: sin marca no hay plazo y no se lanza el SDK. */
export function reviewDeadline(startedAt: string | undefined, now: number): number | undefined {
 if (!startedAt || !/^[1-9][0-9]{0,14}$/.test(startedAt)) return undefined;
 const started = Number(startedAt) * 1000;
 return Number.isSafeInteger(started) ? Math.min(started, now) + REVIEW_BUDGET_MS : undefined;
}
/** Lo que necesita la etapa `review` de afuera: el reloj, cómo se arma una señal con plazo, el runner del SDK y dónde se escribe el log. Los tests los reemplazan; la CLI pone los verdaderos. */
export interface ReviewStageDeps {
 now: () => number; signal: (ms: number) => AbortSignal;
 run: (input: ReadonlyReviewOptions) => Promise<ReadonlyReviewResult>; stderr: (line: string) => void;
}
/** La etapa `review`: lee lo que dejó `prepare` en `directory` (con las mismas comprobaciones de siempre: metadata, prompt y su hash), le saca al checkout lo que el reviewer no puede leer, aparta `.git`, corre al reviewer con lo que
 * queda de su plazo, devuelve `.git` cuando el proceso del SDK terminó (confirmado: si no se pudo confirmar, `.git` queda apartado y lo devuelve `finish`, ya con este proceso terminado) y guarda `result.json`. Devuelve si el reviewer
 * terminó bien. Nunca tira: si no termina, deja **una** línea en stderr con el motivo y los números (nada del PR ni del modelo). Un plazo vencido (antes o durante el saneamiento, que se interrumpe) es `aborted` sin
 * lanzar el SDK; una marca de inicio inválida es `sdk_error`, también sin lanzarlo. */
export async function reviewStage(input: { directory: string; prRoot: string; env: NodeJS.ProcessEnv }, deps: ReviewStageDeps): Promise<boolean> {
 const { directory, prRoot, env } = input;
 let result: ReadonlyReviewResult | undefined, saved = false;
 try {
  const metadata = await readJson(join(directory, "metadata.json")); if (!Value.Check(ReviewMetadataSchema, metadata) || !metadata.materialComplete) fail("Material no revisable íntegramente");
  const file = await open(join(directory, "prompt.json"), constants.O_RDONLY | constants.O_NOFOLLOW); let material: string;
  try { const entry = await file.stat(); if (!entry.isFile() || entry.nlink !== 1 || entry.size > MAX_REVIEW_MATERIAL_BYTES) fail("Prompt inseguro o grande"); material = await file.readFile("utf8"); } finally { await file.close(); }
  if (createHash("sha256").update(material).digest("hex") !== metadata.materialHash) fail("Cambió el material preparado");
  const effort = env.REVIEW_EFFORT ?? "xhigh"; if (!["low", "medium", "high", "xhigh", "max"].includes(effort)) fail("Effort inválido");
  const deadline = reviewDeadline(env.REVIEW_STARTED_AT, deps.now());
  const left = deadline === undefined ? 0 : deadline - deps.now();
  if (deadline === undefined) result = reviewFailure("sdk_error");
  else if (left <= 0) result = reviewFailure("aborted");
  else {
   // Un solo corte para todo lo que sigue (el saneamiento, apartar `.git` y el SDK): vence en el plazo, no en un tiempo que se cuente de nuevo en cada etapa.
   const cutoff = deps.signal(left);
   let hidden = false;
   try {
    // El reviewer lee el repo del PR y nada más: sin sensibles ni symlinks que salgan del checkout, y con el checkout como cwd.
    await sanitizeCheckout(prRoot, cutoff);
    // Sin `.git` mientras corre el reviewer; vuelve en cuanto su proceso terminó, y `finish` lo vuelve a intentar si este paso murió antes.
    await hideGit(prRoot); hidden = true;
   } catch (error) {
    // El plazo venció recorriendo el checkout: aborted, sin lanzar el SDK. Cualquier otra falla es del runner y no guarda resultado.
    if (!cutoff.aborted && deps.now() < deadline) throw error;
    result = reviewFailure("aborted");
   }
   if (hidden) {
    try {
     // El saneamiento también gastó tiempo: el SDK recibe, y se le anuncia, lo que realmente queda. La señal es la misma: vence en el mismo plazo.
     const remaining = deadline - deps.now();
     result = remaining > 0 ? await deps.run({ material, cwd: prRoot, model: env.REVIEW_MODEL ?? "claude-opus-5-5", effort: effort === "low" || effort === "medium" || effort === "high" || effort === "max" ? effort : "xhigh", env, signal: cutoff, remainingMs: remaining }) : reviewFailure("aborted");
    } finally {
     // `.git` vuelve sólo si el proceso del SDK terminó de verdad (o nunca se lanzó). Si no se pudo confirmar, queda apartado: este proceso sale al terminar la etapa y `finish` lo devuelve después.
     if (result?.sdkStopped) await restoreGit(prRoot).catch(() => {});
    }
   }
  }
  await privateJson(join(directory, "result.json"), result); saved = true;
 } catch { /* sin resultado guardado: la línea de abajo dice sdk_error */ }
 if (saved && result?.conclusion === "success") return true;
 deps.stderr(reviewLine("Reviewer sin resultado", saved && result ? result : { reason: "sdk_error" }));
 return false;
}
/** Lo que necesita la etapa `finish` de afuera: la lectura del PR, la lectura Git y el log. */
export interface FinishStageDeps { readPull: () => Promise<unknown>; git: (root: string, args: string[]) => Promise<string>; stderr: (line: string) => void }
/** Lo que `review` deja en `result.json`: la conclusión, lo que dijo el reviewer y sus diagnósticos. Lo que no cumple esto no vale: es un resultado ilegible. */
const ResultSchema = Type.Object({ conclusion: Type.Enum(["success", "failure"]), structuredOutput: Type.String(), ...ReviewDiagnosticsSchema.properties });
/** La etapa `finish`: devuelve `.git` si `review` murió antes de hacerlo, vuelve a comprobar que el PR, su HEAD, su base y ambos checkouts siguen siendo los de la metadata, valida `result.json` y escribe el recibo `review.json`.
 * Un resultado ausente, ilegible o inválido con material revisable es `sdk_error`; el material incompleto (`prepare` no lo dejó revisar) queda `incomplete` sin motivo del SDK; un review que terminó bien pero cuyo PR
 * ya no es el mismo es `revalidation`, sin la salida del reviewer. Si el recibo no acredita y tiene motivo, lo dice en **una** línea de stderr. Devuelve el recibo. */
export async function finishStage(input: { directory: string; trustedRoot: string; prRoot: string }, deps: FinishStageDeps): Promise<GhaReviewArtifact> {
 const { directory, trustedRoot, prRoot } = input;
 // Si el paso del reviewer murió con `.git` apartado (cancelado, timeout), vuelve acá; si no puede, `git rev-parse` de abajo falla y el review no acredita.
 await restoreGit(prRoot).catch(() => {});
 const metadata = await readJson(join(directory, "metadata.json")); if (!Value.Check(ReviewMetadataSchema, metadata)) fail("No se pudo confirmar metadata completa");
 let raw: unknown; try { raw = await readJson(join(directory, "result.json")); } catch { raw = null; }
 const ran = Value.Check(ResultSchema, raw) ? raw : undefined;
 let revalidated = false;
 try {
  const pull = githubChecked(PullSchema, await deps.readPull());
  revalidated = pull.head.sha === metadata.headSha && pull.base.sha === metadata.baseSha && pull.number === metadata.pr && pull.base.repo.full_name.toLowerCase() === metadata.repo && pull.state === "open" && !pull.merged
   && (await deps.git(trustedRoot, ["rev-parse", "HEAD"])).trim() === metadata.workflowSha && (await deps.git(prRoot, ["rev-parse", "HEAD"])).trim() === metadata.headSha;
 } catch { revalidated = false; }
 const conclusion = ran && revalidated ? ran.conclusion : "failure";
 const diagnostics: ReviewDiagnostics = {};
 if (ran) {
  if (ran.turns !== undefined) diagnostics.turns = ran.turns;
  if (ran.maxTurns !== undefined) diagnostics.maxTurns = ran.maxTurns;
  if (ran.durationSeconds !== undefined) diagnostics.durationSeconds = ran.durationSeconds;
 }
 // El motivo de lo que no terminó: el que dejó el runner; si el runner terminó bien y falló la revalidación, `revalidation` (no es una falla del SDK); sin resultado que se pueda leer, `sdk_error`.
 if (conclusion !== "success") diagnostics.reason = !ran ? "sdk_error" : ran.conclusion === "failure" ? ran.reason ?? "sdk_error" : "revalidation";
 // Con la revalidación fallida no se procesa la salida del reviewer: era de un PR que ya no es el de la metadata.
 const receipt = buildReviewArtifact(metadata, ran && revalidated ? ran.structuredOutput : "", conclusion, diagnostics);
 await privateJson(join(directory, "review.json"), receipt);
 if (receipt.state !== "complete" && receipt.reason) deps.stderr(reviewLine("Recibo sin acreditar", receipt));
 return receipt;
}
async function main(): Promise<void> {
 const env = process.env; const trustedRoot = process.cwd(); const prRoot = join(trustedRoot, ".omi-review-pr");
 const inputs = parseReviewDispatchInputs({ pr: env.PR ?? "", sha: env.REVIEW_SHA ?? "", correlation_id: env.CORRELATION_ID ?? "", model: env.REVIEW_MODEL ?? "claude-opus-5-5", effort: env.REVIEW_EFFORT ?? "xhigh" });
 if (inputs.kind !== "strong") fail("Este adaptador sólo produce evidencia fuerte; legacy usa su ruta manual");
 const directory = env.REVIEW_DIRECTORY; if (!directory || !isAbsolute(directory)) fail("Falta directorio privado de review");
 await mkdir(directory, { recursive: true, mode: 0o700 });
 const inspectionPath = join(directory, "inspection.json"), metadataPath = join(directory, "metadata.json"), promptPath = join(directory, "prompt.json");
 const client = new GitHubReadClient({ repo: (env.GITHUB_REPOSITORY ?? "").toLowerCase(), cwd: trustedRoot }); const signal = AbortSignal.timeout(1200000);
 const readPull = () => client.json(`repos/${client.repo}/pulls/${inputs.pr}`, signal);
 const mode = process.argv[2];
 if (mode === "inspect") {
  const context = { repo: client.repo, pr: inputs.pr, headSha: inputs.headSha, correlationId: inputs.correlationId, workflowSha: env.GITHUB_SHA, runId: Number(env.GITHUB_RUN_ID), runAttempt: Number(env.GITHUB_RUN_ATTEMPT) };
  if (!Value.Check(ContextSchema, context) || (await git(trustedRoot, ["rev-parse", "HEAD"])).trim() !== context.workflowSha) fail("Producer no pertenece al SHA del workflow");
  await privateJson(inspectionPath, await inspectReviewSubject(context, readPull));
 } else if (mode === "prepare") {
  const material = await prepareReviewMaterial({ trustedRoot, prRoot, inspection: await readJson(inspectionPath) });
  await privateJson(metadataPath, material.metadata);
  if (material.metadata.materialComplete) await writeFile(promptPath, material.prompt, { mode: 0o600, flag: "wx" });
  if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `complete=${material.metadata.materialComplete}\n`);
 } else if (mode === "review") {
  // El plazo no es el de `signal`: lo arma la etapa a partir de la marca de inicio del job (`REVIEW_STARTED_AT`).
  const ok = await reviewStage({ directory, prRoot, env }, { now: Date.now, signal: (ms) => AbortSignal.timeout(ms), run: runReadonlyGhaReview, stderr: (line) => console.error(line) });
  // El paso termina acá y no espera a nada que el SDK haya dejado vivo: al salir se le cierra el stdin al reviewer, y `finish` devuelve `.git` si no se pudo confirmar antes que el proceso hubiera terminado.
  process.exit(ok ? 0 : 1);
 } else if (mode === "finish") {
  // `finish` no usa el plazo del reviewer: corre con lo que el job deja después de él, y su lectura del PR no se cuelga más de 2 minutos.
  const receipt = await finishStage({ directory, trustedRoot, prRoot }, { readPull: () => client.json(`repos/${client.repo}/pulls/${inputs.pr}`, AbortSignal.timeout(FINISH_READ_MS)), git, stderr: (line) => console.error(line) });
  if (receipt.state !== "complete") process.exitCode = 1;
 } else fail("Modo de review desconocido");
}
/** Cuánto espera `finish` la lectura del PR. */
const FINISH_READ_MS = 120_000;
// Un fallo de `review` antes de la etapa (inputs, directorio) también deja una sola línea con su motivo, no el mensaje genérico.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(() => { console.error(process.argv[2] === "review" ? reviewLine("Reviewer sin resultado", { reason: "sdk_error" }) : "Review fuerte incompleta: no acredita aprobación. Revisar metadata/run sin repetir efectos."); process.exitCode = 1; });
