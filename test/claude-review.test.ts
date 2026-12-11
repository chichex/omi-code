// Claude Review (.github/workflows/claude-review.yml): el workflow a pedido que revisa un PR con Claude. Los scripts
// arman el diff fijo, corren al reviewer (que lee el repo del PR, y nada más, con Read, Grep y Glob) y publican un artefacto
// que el modelo no puede falsear. OMI Flow lo dispara como un lente de `pr` (#174).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { READ_TOOLS, runReadonlyGhaReview } from "../scripts/review-runner.ts";
import { hiddenGit, hideGit, inspectReviewSubject, prepareReviewMaterial, restoreGit, sanitizeCheckout } from "../scripts/review-workflow.ts";
import { buildReviewArtifact, ModelReviewSchema, parseReviewDispatchInputs } from "../scripts/review/contract.ts";
import { MAX_REVIEW_MATERIAL_BYTES } from "../scripts/review/material.ts";
import { SEVERITY_CRITERIA } from "../src/flow/severity.ts";

const repo = "acme/app", head = "b".repeat(40), base = "a".repeat(40), workflowSha = "e".repeat(40), correlationId = "12345678-1234-4234-8234-123456789abc";
const metadata = () => ({ repo, pr: 42, headSha: head, baseSha: base, diffBaseSha: base, materialHash: "f".repeat(64), materialComplete: true, fileCount: 1, correlationId, workflowSha, runId: 1001, runAttempt: 1 });
const artifact = () => ({ version: 1, contract: "omi-review-v1", ...metadata(), state: "complete", verdict: "pass", findings: [] });
const finding = (id = "F1") => ({ id, severity: "high", message: "Falta manejar error", path: "src/app.ts", line: 10 });

test("inputs nuevos se exigen juntos sin quitar pr manual legacy ni tolerar inyección", () => {
	assert.deepEqual(parseReviewDispatchInputs({ pr: "42" }), { kind: "legacy", pr: 42 });
	assert.deepEqual(parseReviewDispatchInputs({ pr: "42", sha: head, correlation_id: correlationId }), { kind: "strong", pr: 42, headSha: head, correlationId });
	for (const input of [{ pr: "42", sha: head }, { pr: "42", correlation_id: correlationId }, { pr: "$(run)" }, { pr: "0" }, { pr: "42", sha: "main", correlation_id: correlationId }, { pr: "42", sha: head, correlation_id: "bad\nname" },
		// El input se llama `sha`: el nombre viejo ya no vale.
		{ pr: "42", expected_head_sha: head, correlation_id: correlationId }]) assert.throws(() => parseReviewDispatchInputs(input));
});

test("producer construye metadata host y no acepta identidad/completitud declaradas por modelo", () => {
	const receipt = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [] }), "success");
	assert.deepEqual(receipt, artifact());
	const attempted = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [], headSha: "f".repeat(40), runId: 9, state: "complete" }), "success");
	assert.equal(attempted.headSha, head); assert.notEqual(attempted.state, "complete");
	for (const output of ["{broken", "", JSON.stringify({ verdict: "pass" })]) assert.equal(buildReviewArtifact(metadata(), output, "success").verdict, "unknown");
	assert.equal(buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [] }), "failure").verdict, "unknown");
});

test("success con hallazgos nunca pass; duplicado idéntico se deduplica, conflictivo incompleto", () => {
	const receipt = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [finding(), finding()] }), "success");
	assert.equal(receipt.findings.length, 1); assert.equal(receipt.verdict, "findings");
	const conflict = buildReviewArtifact(metadata(), JSON.stringify({ verdict: "pass", findings: [finding(), { ...finding(), message: "Otro hallazgo con mismo ID" }] }), "success");
	assert.equal(conflict.verdict, "unknown");
});

test("workflow conserva legacy y agrega ruta fuerte con productor trusted y tools desactivadas", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	for (const required of ["correlation_id:", "run-name:", "omi-review-v1", "scripts/review-workflow.ts", "actions/upload-artifact@", "persist-credentials: false", "ref: ${{ inputs.sha }}"]) assert.ok(workflow.includes(required), required);
	assert.match(workflow, /\n {6}sha:\n {8}description:/, "el input se llama sha, como el contrato"); assert.ok(!workflow.includes("expected_head_sha"));
	assert.match(workflow, /pr:\s*\n\s*description:/); assert.match(workflow, /gh pr comment/);
	const runner = await readFile(new URL("../scripts/review-runner.ts", import.meta.url), "utf8");
	for (const guard of ["tools: [...READ_TOOLS]", "settingSources: []", "strictMcpConfig: true", "mcpServers: {}", "ModelReviewSchema", "structured_output", "canUseTool"]) assert.ok(runner.includes(guard), guard);
	// Sin Bash, sin red y sin escritura: el reviewer sólo lee.
	assert.deepEqual([...READ_TOOLS], ["Read", "Grep", "Glob"]);
});

test("runner SDK fuerte observa opciones con Read/Grep/Glob y sin settings/MCP, y nunca pone credenciales en prompt", async () => {
	let captured: Options | undefined; let prompt = "";
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; prompt = input.prompt; return (async function* () { yield { type: "system", subtype: "init", tools: ["StructuredOutput"] }; yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] }, usage: { input_tokens: 5, output_tokens: 2 } }; })(); };
	const result = await runReadonlyGhaReview({ material: "Diff completo fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: { PATH: "/bin", HOME: "/isolated", CLAUDE_CODE_OAUTH_TOKEN: "fixture-oauth", GH_TOKEN: "fixture-gh", ANTHROPIC_API_KEY: "fixture-other" }, query });
	assert.equal(result.conclusion, "success"); assert.ok(captured); assert.deepEqual(captured.tools, ["Read", "Grep", "Glob"]); assert.deepEqual(captured.allowedTools, ["Read", "Grep", "Glob"]); assert.equal(captured.cwd, "/trusted", "cwd es lo que el llamador dice que es el checkout del PR"); assert.deepEqual(captured.settingSources, []); assert.deepEqual(captured.mcpServers, {}); assert.equal(captured.strictMcpConfig, true);
	assert.deepEqual(captured.skills, []); assert.deepEqual(captured.plugins, []); assert.equal(captured.persistSession, false);
	assert.equal(captured.env?.CLAUDE_CODE_OAUTH_TOKEN, "fixture-oauth"); assert.equal(captured.env?.GH_TOKEN, undefined); assert.equal(captured.env?.ANTHROPIC_API_KEY, undefined);
	assert.ok(!prompt.includes("fixture-oauth") && !prompt.includes("fixture-gh") && !String(captured.systemPrompt).includes("fixture-oauth"));
	const permission = await captured.canUseTool?.("Bash", { command: "echo not-executed" }, { signal: AbortSignal.timeout(1000), toolUseID: "tool1", requestId: "request1" }); assert.equal(permission?.behavior, "deny");
});

test("el system prompt del runner lleva el criterio de severidad y el schema de salida no cambia", async () => {
	let captured: Options | undefined;
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; return (async function* () { yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "findings", findings: [{ id: "F1", severity: "low", message: "Renombrar", path: null, line: null }] } }; })(); };
	const result = await runReadonlyGhaReview({ material: "Diff completo fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query });
	assert.equal(result.conclusion, "success"); assert.ok(String(captured?.systemPrompt).includes(SEVERITY_CRITERIA));
	assert.deepEqual(captured?.outputFormat, { type: "json_schema", schema: { ...ModelReviewSchema } });
});

test("runner no acredita truncamiento, error, tools inesperadas o salida sin schema", async () => {
	for (const problem of ["max_tokens", "contradictory", "aborted", "declaration", "tool", "error", "schema"]) {
		const query = () => (async function* () {
			if (problem === "tool") yield { type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "not-executed" } }] } };
			if (problem === "declaration") yield { type: "system", subtype: "init", tools: ["Bash"] };
			yield { type: "result", subtype: problem === "error" ? "error_during_execution" : "success", is_error: problem === "error", stop_reason: problem === "max_tokens" || problem === "contradictory" ? "max_tokens" : "end_turn", terminal_reason: problem === "contradictory" ? "completed" : problem === "aborted" ? "aborted_streaming" : undefined, structured_output: problem === "schema" ? { fake: true } : { verdict: "pass", findings: [] } };
		})();
		assert.equal((await runReadonlyGhaReview({ material: "fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion, "failure");
	}
});

test("producer usa Git temporal: SHA trusted separado, merge-base único y diff completo sin mover HEAD", async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "omi-review-material-"))); t.after(() => rm(root, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0" } }).trim();
	git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
	await writeFile(join(root, "app.ts"), "export const value = 1;\n"); git("add", "--", "app.ts"); git("commit", "-m", "feat: base"); const baseSha = git("rev-parse", "HEAD");
	git("switch", "-c", "work"); await writeFile(join(root, "app.ts"), "export const value = 2;\n"); git("commit", "-am", "fix: value"); const headSha = git("rev-parse", "HEAD");
	git("switch", "main"); const prRoot = join(root, "pr-checkout"); git("worktree", "add", "--detach", prRoot, headSha);
	const context = { repo, pr: 42, headSha, workflowSha: baseSha, correlationId, runId: 1001, runAttempt: 1 };
	const inspection = await inspectReviewSubject(context, async () => ({ number: 42, state: "open", draft: true, head: { sha: headSha, ref: "work", repo: { full_name: repo } }, base: { sha: baseSha, ref: "main", repo: { full_name: repo } }, merged: false, merge_commit_sha: null }));
	const material = await prepareReviewMaterial({ trustedRoot: root, prRoot, inspection });
	assert.equal(material.metadata.materialComplete, true); assert.equal(material.metadata.diffBaseSha, baseSha); assert.equal(material.metadata.fileCount, 1);
	assert.match(material.prompt, /value = 1/); assert.match(material.prompt, /value = 2/);
	assert.equal(material.metadata.materialHash, createHash("sha256").update(material.prompt).digest("hex")); assert.equal(git("rev-parse", "HEAD"), baseSha); assert.notEqual(headSha, baseSha);
	await assert.rejects(prepareReviewMaterial({ trustedRoot: root, prRoot, inspection: { ...inspection, workflowSha: headSha } }));
	for (const [index, path] of [".claude/.credentials.json", ".git-credentials", ".docker/config.json", ".aws/credentials", ".config/gh/hosts.yml"].entries()) {
		const credentialRoot = join(root, `credential-fixture-${index}`); git("worktree", "add", "--detach", credentialRoot, headSha);
		await mkdir(join(credentialRoot, path, ".."), { recursive: true }); await writeFile(join(credentialRoot, path), "fixture-not-a-real-credential");
		git("-C", credentialRoot, "add", "--", path); git("-C", credentialRoot, "commit", "-m", "test: fixture credentials"); const credentialHead = git("-C", credentialRoot, "rev-parse", "HEAD");
		const protectedMaterial = await prepareReviewMaterial({ trustedRoot: root, prRoot: credentialRoot, inspection: { ...inspection, headSha: credentialHead } });
		assert.equal(protectedMaterial.metadata.materialComplete, false, `No enviar credenciales del path ${path}`);
		assert.equal(protectedMaterial.prompt.includes("fixture-not-a-real-credential"), false, "El payload preparado tampoco contiene valores del archivo sensible");
		assert.equal(buildReviewArtifact(protectedMaterial.metadata, JSON.stringify({ verdict: "pass", findings: [] }), "success").state, "incomplete");
	}
});

test("material incompleto o demasiado grande nunca se ofrece al modelo ni acredita pass", async () => {
	const incomplete = { ...metadata(), materialComplete: false, fileCount: 2000 };
	assert.equal(buildReviewArtifact(incomplete, JSON.stringify({ verdict: "pass", findings: [] }), "success").state, "incomplete");
	let calls = 0; const query = () => { calls++; return (async function* () {})(); };
	assert.equal((await runReadonlyGhaReview({ material: "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 1), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion, "failure"); assert.equal(calls, 0);
});

test("workflow: el contexto runner sólo aparece dentro de steps; en el env de un job GitHub invalida el archivo entero", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	// GitHub no ofrece `runner` en jobs.<id>.env: el archivo no valida y cada push deja un run fallido.
	const offending: string[] = []; let jobEnv = false;
	for (const line of workflow.split("\n")) {
		const indent = line.length - line.trimStart().length;
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
		if (indent <= 4) jobEnv = /^ {4}env:\s*$/.test(line);
		else if (jobEnv && /\$\{\{\s*runner\./.test(line)) offending.push(line.trim());
	}
	assert.deepEqual(offending, []);
});

test("workflow: una expresión sin comillas no lleva ' #': YAML lo toma como comentario y corta la expresión", async () => {
	const workflow = await readFile(new URL("../.github/workflows/claude-review.yml", import.meta.url), "utf8");
	const offending = workflow.split("\n").filter((line) => {
		const value = /^\s*(?:- )?[\w.-]+:\s+(.*)$/.exec(line)?.[1];
		if (!value || /^["'|>]/.test(value)) return false;
		return [...value.matchAll(/\$\{\{(.*?)(?:\}\}|$)/g)].some((match) => match[1]!.includes(" #"));
	}).map((line) => line.trim().slice(0, 40));
	assert.deepEqual(offending, []);
});

test("el tope del material de review es 300000 bytes y el runner lo comparte", async () => {
	assert.equal(MAX_REVIEW_MATERIAL_BYTES, 300000);
	let calls = 0; const query = () => { calls++; return (async function* () {})(); };
	await runReadonlyGhaReview({ material: "x".repeat(MAX_REVIEW_MATERIAL_BYTES + 1), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query }); assert.equal(calls, 0);
	await runReadonlyGhaReview({ material: "x".repeat(150000), cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query }); assert.equal(calls, 1, "130 KB ya no se rechaza");
});

// #174: el reviewer de la ruta correlacionada lee el repo del PR (Read, Grep y Glob) y nada más.
/** Un checkout de prueba (`.omi-review-pr`) con lo que el reviewer puede y no puede ver, y un `secret.txt` afuera, al lado. */
async function checkoutFixture(t: TestContext) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "omi-review-readonly-"))); t.after(() => rm(root, { recursive: true, force: true }));
	const checkout = join(root, ".omi-review-pr");
	for (const directory of ["src", "config", ".git"]) await mkdir(join(checkout, directory), { recursive: true });
	for (const [path, content] of Object.entries({ "src/app.ts": "export const a = 1;\n", ".env": "TOKEN=fixture\n", ".env.example": "TOKEN=\n", "config/id_rsa": "fixture-key", "src/.npmrc": "fixture", ".git/config": "[core]\n", ".git/.npmrc": "fixture", "../secret.txt": "afuera\n" })) await writeFile(join(checkout, path), content);
	await symlink(join(root, "secret.txt"), join(checkout, "link-out.txt")); await symlink("src/app.ts", join(checkout, "link-in.ts"));
	return { root, checkout };
}
/** Las opciones con las que el runner lanza al SDK para ese checkout. */
async function sdkOptions(cwd: string): Promise<Options> {
	let captured: Options | undefined;
	const query = (input: { prompt: string; options: Options }) => { captured = input.options; return (async function* () { yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] } }; })(); };
	await runReadonlyGhaReview({ material: "Diff completo fixture", cwd, model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query });
	assert.ok(captured); return captured;
}

test("el reviewer lee con Read, Grep y Glob sólo dentro del checkout del PR: canUseTool y el hook rechazan rutas de afuera, symlinks que salen, archivos sensibles, .git y cualquier otra tool", async (t) => {
	const { root, checkout } = await checkoutFixture(t), options = await sdkOptions(checkout), signal = AbortSignal.timeout(1000);
	const decide = (name: string, input: Record<string, unknown>) => options.canUseTool!(name, input, { signal, toolUseID: "tool1", requestId: "request1" });
	const hook = (name: string, input: unknown) => options.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: "PreToolUse", tool_name: name, tool_input: input, tool_use_id: "tool1" } as never, "tool1", { signal });
	assert.equal(options.cwd, checkout, "cwd es el checkout del PR: Grep y Glob sin path buscan ahí"); assert.deepEqual(options.settingSources, [], "el PR no aporta su CLAUDE.md ni sus settings");
	assert.equal(options.hooks!.PreToolUse![0]!.onFailure, "block", "un hook que falla bloquea la tool");
	const allowed: [string, Record<string, unknown>][] = [
		["Read", { file_path: join(checkout, "src/app.ts") }], ["Read", { file_path: "src/app.ts" }], ["Read", { file_path: join(checkout, ".env.example") }], ["Read", { file_path: join(checkout, "link-in.ts") }],
		["Grep", { pattern: "export" }], ["Grep", { pattern: "export", path: "src", glob: "*.ts" }], ["Grep", { pattern: "a", path: checkout }], ["Glob", { pattern: "**/*.ts" }], ["Glob", { pattern: "*.ts", path: join(checkout, "src") }],
		// Patrones con llaves que quedan adentro, y `.github` y `.gitignore`, que no son `.git`.
		["Glob", { pattern: "{src,config}/**/*.ts" }], ["Glob", { pattern: "src/{a,b}.ts" }], ["Glob", { pattern: ".github/{workflows,actions}/**" }], ["Glob", { pattern: "**/.gitignore" }], ["Grep", { pattern: "x", glob: "*.{ts,tsx}" }],
		["StructuredOutput", { verdict: "pass", findings: [] }],
	];
	const denied: [string, Record<string, unknown>][] = [
		// Afuera del checkout: arriba, absoluta, y un symlink que sale (se resuelve con realpath antes de comparar).
		["Read", { file_path: join(root, "secret.txt") }], ["Read", { file_path: "../secret.txt" }], ["Read", { file_path: "/etc/hostname" }], ["Read", { file_path: join(checkout, "link-out.txt") }], ["Read", { file_path: "~/secret.txt" }],
		// Sensibles, .git y lo que no se puede resolver.
		["Read", { file_path: join(checkout, ".env") }], ["Read", { file_path: ".env" }], ["Read", { file_path: join(checkout, "config/id_rsa") }], ["Read", { file_path: join(checkout, "src/.npmrc") }], ["Read", { file_path: join(checkout, ".git/config") }],
		["Read", { file_path: join(checkout, "no-existe.ts") }], ["Read", {}], ["Read", { file_path: 5 }], ["Read", { file_path: "" }],
		["Grep", { pattern: "x", path: root }], ["Grep", { pattern: "x", path: "/" }], ["Grep", { pattern: "x", path: join(checkout, ".git") }], ["Grep", { pattern: "x", path: join(checkout, "link-out.txt") }], ["Grep", { pattern: "x", glob: "../*" }], ["Grep", { pattern: "x", path: 7 }],
		["Glob", { pattern: "../*" }], ["Glob", { pattern: "/etc/*" }], ["Glob", { pattern: "~/*" }], ["Glob", { pattern: "{..,a}/*" }], ["Glob", { pattern: "*", path: root }], ["Glob", {}],
		// `.git` en un patrón, sin `path`: la ruta no lo nombra, el patrón sí. También dentro de una llave.
		["Glob", { pattern: ".git/**" }], ["Glob", { pattern: "**/.git/**" }], ["Glob", { pattern: "./.git/*" }], ["Grep", { pattern: "x", glob: ".git/**" }], ["Grep", { pattern: "x", glob: "**/.git/*" }],
		["Glob", { pattern: "{.git,src}/**" }], ["Glob", { pattern: "{src,.git}/**" }], ["Grep", { pattern: "x", glob: "{.git,src}/**" }],
		// Una ruta absoluta, `~` o `..` dentro de una llave, al principio de una alternativa.
		["Glob", { pattern: "{/etc,src}/*" }], ["Glob", { pattern: "{src,/etc}/*" }], ["Glob", { pattern: "**/{,/etc}/*" }], ["Glob", { pattern: "{~,src}/*" }], ["Glob", { pattern: "{C:/Windows,src}/*" }], ["Glob", { pattern: "{src,../x}/*" }], ["Grep", { pattern: "x", glob: "{/etc,src}/*" }],
		// Lo que una llave arma al concatenar con lo que la rodea, y una llave que no se puede expandir.
		["Glob", { pattern: ".{.,x}/*" }], ["Glob", { pattern: ".g{i,}t/**" }], ["Glob", { pattern: "{{/etc,a},b}/*" }], ["Glob", { pattern: "{src,lib/*" }], ["Glob", { pattern: "{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}{a,b}/*" }],
		// Cualquier otra tool, y una salida estructurada que no cumple el schema.
		["Bash", { command: "cat .env" }], ["Write", { file_path: join(checkout, "x") }], ["Edit", {}], ["WebFetch", { url: "https://example.com" }], ["mcp__github__get_file", {}], ["StructuredOutput", { fake: true }],
	];
	for (const [name, input] of allowed) {
		assert.equal((await decide(name, input))?.behavior, "allow", `${name} ${JSON.stringify(input)}`);
		assert.deepEqual(await hook(name, input), { continue: true }, `hook ${name} ${JSON.stringify(input)}`);
	}
	for (const [name, input] of denied) {
		assert.equal((await decide(name, input))?.behavior, "deny", `${name} ${JSON.stringify(input)}`);
		const out = await hook(name, input) as { hookSpecificOutput?: { hookEventName?: string; permissionDecision?: string } };
		assert.deepEqual([out.hookSpecificOutput?.hookEventName, out.hookSpecificOutput?.permissionDecision], ["PreToolUse", "deny"], `hook ${name} ${JSON.stringify(input)}`);
	}
	// Un checkout que no se puede resolver no deja leer nada.
	const lost = await sdkOptions(join(root, "no-existe"));
	assert.equal((await lost.canUseTool!("Read", { file_path: join(checkout, "src/app.ts") }, { signal, toolUseID: "tool1", requestId: "request1" }))?.behavior, "deny");
});

test("el workflow aparta .git del checkout mientras corre el reviewer y lo devuelve después: sin .git adentro, ninguna búsqueda lo alcanza", async (t) => {
	const { checkout } = await checkoutFixture(t), exists = (path: string) => lstat(path).then(() => true, () => false);
	await hideGit(checkout);
	assert.equal(await exists(join(checkout, ".git")), false, "no queda .git adentro del checkout"); assert.equal(await exists(hiddenGit(checkout)), true);
	assert.ok(!hiddenGit(checkout).startsWith(`${checkout}/`), "queda afuera del checkout, donde el reviewer no lee");
	assert.equal(await exists(join(checkout, "src/app.ts")), true, "el resto del checkout sigue ahí");
	await restoreGit(checkout);
	assert.equal(await readFile(join(checkout, ".git/config"), "utf8"), "[core]\n", "vuelve con lo que tenía"); assert.equal(await exists(hiddenGit(checkout)), false);
	await restoreGit(checkout);
	assert.equal(await exists(join(checkout, ".git")), true, "sin nada apartado no hace nada");
	// Sin `.git` que apartar, el review no corre: no hay un checkout de un PR.
	await assert.rejects(hideGit(join(checkout, "src")));
});

test("el runner deja que el reviewer use Read, Grep y Glob, pero una tool declarada o usada fuera de esa lista no acredita", async () => {
	const conclusion = async (declared: string[], used: string[]) => {
		const query = () => (async function* () {
			yield { type: "system", subtype: "init", tools: [...declared, "StructuredOutput"] };
			for (const name of used) yield { type: "assistant", message: { content: [{ type: "tool_use", name, input: {} }] } };
			yield { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", structured_output: { verdict: "pass", findings: [] } };
		})();
		return (await runReadonlyGhaReview({ material: "fixture", cwd: "/trusted", model: "claude-opus-5-5", effort: "xhigh", signal: AbortSignal.timeout(1000), env: {}, query })).conclusion;
	};
	assert.equal(await conclusion(["Read", "Grep", "Glob"], ["Read", "Grep", "Glob", "StructuredOutput"]), "success");
	for (const [declared, used] of [[["Read"], ["Bash"]], [["Read", "Bash"], []], [["Read"], ["Write"]], [["Read"], ["WebFetch"]]] as const) assert.equal(await conclusion([...declared], [...used]), "failure", `${declared} / ${used}`);
});

test("antes de correr al reviewer el workflow saca del checkout los archivos sensibles y los symlinks que salen de él, y no toca .git ni lo de afuera", async (t) => {
	const { root, checkout } = await checkoutFixture(t);
	// Un symlink a nada, uno a un archivo sensible, uno a .git y uno a una carpeta de afuera.
	await symlink(join(root, "nada"), join(checkout, "roto")); await symlink(".env", join(checkout, "link-env")); await symlink(".git/config", join(checkout, "to-git")); await symlink(root, join(checkout, "dir-out"));
	const exists = (path: string) => lstat(join(checkout, path)).then(() => true, () => false);
	assert.equal(await sanitizeCheckout(checkout), 8);
	for (const gone of [".env", "config/id_rsa", "src/.npmrc", "link-out.txt", "roto", "link-env", "to-git", "dir-out"]) assert.equal(await exists(gone), false, gone);
	for (const kept of ["src/app.ts", ".env.example", "link-in.ts", ".git/config", ".git/.npmrc"]) assert.equal(await exists(kept), true, kept);
	assert.equal(await readlink(join(checkout, "link-in.ts")), "src/app.ts", "un symlink que queda adentro se conserva");
	assert.equal(await readFile(join(root, "secret.txt"), "utf8"), "afuera\n", "lo de afuera no se toca");
	assert.equal(await sanitizeCheckout(checkout), 0, "la segunda pasada no encuentra nada");
});
