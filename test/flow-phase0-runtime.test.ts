import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/io.ts";
import { plainTerminal } from "./helpers/workspace-pty.ts";

// #133 (Fase 0 de OMI Flow): el harness no se carga. Camino en Pi real: una sesión nueva no abre nada sola, pedir un
// cambio en el chat no ofrece el harness y el chat usa el Orquestador del perfil predeterminado.
const driver = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 150, 0, 0))
os.kill(pid, signal.SIGWINCH)
start, phase, phase_at, output = time.monotonic(), 0, 0, b''
while time.monotonic() - start < 32:
    elapsed = time.monotonic() - start
    # Antes de escribir, la sesión queda quieta un rato: si algo arrancara solo, llegaría al modelo acá.
    if phase == 0 and b'Enter enviar' in output:
        phase, phase_at = 1, elapsed
    elif phase == 1 and elapsed - phase_at > 1.5:
        os.write(fd, b'Mostra el total del carrito\\r'); phase = 2
    elif phase == 2 and os.path.exists(os.environ['FLOW_REPLY']) and b'CHAT_OK' in output:
        phase, phase_at = 3, elapsed
    elif phase == 3 and elapsed - phase_at > 0.5:
        os.write(fd, b'\\x04'); phase = 4
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk: break
        output += chunk
    if elapsed > 30:
        try: os.write(fd, b'\\x04')
        except OSError: break
else:
    os.kill(pid, signal.SIGKILL)
status = os.waitpid(pid, 0)[1]
sys.stdout.buffer.write(output)
sys.stderr.write('\\nFLOW_DRIVER_PHASE=' + str(phase) + '\\n')
sys.exit(os.waitstatus_to_exitcode(status))
`;
function chunk(delta: unknown, finish: string | null): string {
	return `data: ${JSON.stringify({ id: "flow", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 64, completion_tokens: 64, total_tokens: 128 } } : {}) })}\n\n`;
}
const toolNames = (request: string) => ((JSON.parse(request).tools ?? []) as { function: { name: string } }[]).map((tool) => tool.function.name);

test("flow_fase0 real: la sesión no abre nada, pedir un cambio no ofrece el harness y el chat usa el Orquestador", { skip: process.platform === "win32", timeout: 60000 }, async (t) => {
	const home = await tempDir(t); const root = join(home, "repo"); const agent = join(home, ".omi/agent"); const bin = join(home, "bin");
	for (const path of [root, agent, bin]) await mkdir(path, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git("init", "-b", "main"); git("config", "user.email", "test@example.test"); git("config", "user.name", "Test");
	git("remote", "add", "origin", "https://github.com/test/repo.git");
	await writeFile(join(root, "main.txt"), "MAIN\n"); git("add", "."); git("-c", "commit.gpgsign=false", "commit", "-m", "main");
	const created = join(home, "created"); const ready = join(home, "ready"); const reply = join(home, "reply");
	await writeFile(join(bin, "gh"), `#!${process.execPath}
const fs = require('fs'); const args = process.argv.slice(2); const out = (value) => console.log(JSON.stringify(value));
if (args[0] === 'issue' && args[1] === 'create') { fs.writeFileSync(${JSON.stringify(created)}, ''); console.log('https://github.com/test/repo/issues/43'); }
else if (args[0] === 'repo' && args[1] === 'view') out({ nameWithOwner: 'test/repo', url: 'https://github.com/test/repo' });
else if (args[0] === 'issue' || args[0] === 'run') out([]);
else out({ currentBranch: null });
`, { mode: 0o755 });
	const extension = join(home, "probe.ts");
	await writeFile(extension, `import {appendFile} from 'node:fs/promises';
export default function(pi) { pi.on('session_start', async (_event, ctx) => { await appendFile(${JSON.stringify(ready)}, JSON.stringify({ cwd: ctx.cwd, session: ctx.sessionManager.getSessionFile() }) + '\\n'); }); }\n`);
	const requests: string[] = [];
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") { request.resume(); response.writeHead(404); response.end(); return; }
		let body = ""; request.on("data", (data: Buffer) => { body += data; });
		request.on("end", async () => {
			requests.push(body); response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(chunk({ role: "assistant", content: "CHAT_OK" }, null) + chunk({}, "stop") + "data: [DONE]\n\n"); await writeFile(reply, "done");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const models = [{ id: "base", name: "Base", contextWindow: 200000, maxTokens: 8192 }, { id: "orq", name: "Orquestador", contextWindow: 200000, maxTokens: 8192 }];
	await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "test-not-a-key", models } } }));
	// Pi arranca con «base»; el Orquestador del perfil predeterminado es «orq». Sin --model, manda el perfil.
	await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "base" }));
	await mkdir(join(agent, "development-model-profiles"), { recursive: true, mode: 0o700 });
	await writeFile(join(agent, "development-model-profiles/catalog.json"), JSON.stringify({ version: 1, defaultProfile: "Flow", profiles: [{ name: "Flow", orchestrator: { provider: "mock", id: "orq" }, models: { implementer: { provider: "mock", id: "base" } } }] }), { mode: 0o600 });
	const binary = fileURLToPath(new URL("../bin/omi.ts", import.meta.url));
	const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
		const child = spawn("python3", ["-I", "-c", driver, process.execPath, binary, "--no-extensions", "--extension", extension, "--no-context-files", "--no-skills", "--approve"], {
			cwd: root, env: { ...process.env, HOME: home, OMI_HOME: "", TERM: "xterm-256color", HERDR_ENV: "0", PI_TELEMETRY: "0", PATH: bin + delimiter + process.env.PATH, FLOW_REPLY: reply }, stdio: ["ignore", "pipe", "pipe"],
		});
		let output = ""; child.stdout.on("data", (data: Buffer) => { output += data; }); child.stderr.on("data", (data: Buffer) => { output += data; }); child.on("error", reject); child.on("close", (code) => resolve({ code, output }));
	});
	const plain = plainTerminal(result.output);
	assert.equal(result.code, 0, plain); assert.match(plain, /FLOW_DRIVER_PHASE=4\b/, plain);
	// Una sesión nueva no abre nada: el único pedido al modelo es el de la persona.
	assert.equal(requests.length, 1, "nada le habla al modelo antes que la persona");
	const request = JSON.parse(requests[0]!) as { model: string };
	assert.equal(request.model, "orq", "el chat usa el Orquestador del perfil, no el modelo con que arrancó Pi");
	const tools = toolNames(requests[0]!);
	for (const name of ["read", "bash", "write", "edit"]) assert.ok(tools.includes(name), name);
	for (const name of ["omi_work_begin", "omi_workflow", "omi_workflow_check"]) assert.ok(!tools.includes(name), `${name} no se ofrece`);
	assert.doesNotMatch(requests[0]!, /omi_work_begin|omi_workflow|harness de desarrollo|\/omi-work/, "el prompt no propone el harness");
	assert.match(plain, /CHAT_OK/);
	for (const gone of [/Crear issue y empezar el trabajo/, /Ir al harness/, /PROGRESO/, /Foundations/, /Configurar lo que falta/, /Extension error|TypeError|Stale extension/]) assert.doesNotMatch(plain, gone);
	// Nada se creó: ni issue, ni worktree, ni otra sesión.
	await assert.rejects(access(created));
	assert.equal(git("worktree", "list").split("\n").length, 1);
	const observed = (await readFile(ready, "utf8")).trim().split("\n");
	assert.equal(observed.length, 1, "no abrió ninguna sesión adicional");
});
