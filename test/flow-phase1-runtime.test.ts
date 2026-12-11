import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { IMPLEMENTER_TOOLS } from "../src/tui/flow/prompts.ts";
import { flowFile } from "./helpers/flow.ts";
import { tempDir } from "./helpers/io.ts";
import { plainTerminal } from "./helpers/workspace-pty.ts";

// #133 Fase 1 en Pi real: `/omi-flow #42` prepara el worktree, el Implementador (un modelo falso) edita con la tool de Pi
// atada al worktree y cierra con omi_flow_done, y OMI abre el PR draft. origin es un repo bare local: un `git` de prueba
// sólo contesta la URL de GitHub y deja el resto al git real; `gh` es falso.
const driver = `
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], sys.argv[1:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 150, 0, 0))
os.kill(pid, signal.SIGWINCH)
start, phase, phase_at, output = time.monotonic(), 0, 0, b''
while time.monotonic() - start < 75:
    elapsed = time.monotonic() - start
    if phase == 0 and b'Enter enviar' in output:
        phase, phase_at = 1, elapsed
    elif phase == 1 and elapsed - phase_at > 1:
        os.write(fd, b'/omi-flow #42\\r'); phase = 2
    elif phase == 2 and os.path.exists(os.environ['FLOW_PR']):
        phase, phase_at = 3, elapsed
    elif phase == 3 and elapsed - phase_at > 2:
        os.write(fd, b'\\x04'); phase = 4
    if select.select([fd], [], [], 0.1)[0]:
        try:
            chunk = os.read(fd, 65536)
        except OSError:
            break
        if not chunk: break
        output += chunk
    if elapsed > 72:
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
const call = (id: string, name: string, args: unknown) => chunk({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n";
const toolNames = (request: string) => ((JSON.parse(request).tools ?? []) as { function: { name: string } }[]).map((tool) => tool.function.name).sort();

test("flow_fase1 real: /omi-flow #42 abre el PR draft con los gates en verde, con el Implementador atado al worktree", { skip: process.platform === "win32", timeout: 120000 }, async (t) => {
	const home = await realpath(await tempDir(t)); const root = join(home, "repo"); const bare = join(home, "origin.git"); const agent = join(home, ".omi/agent"); const bin = join(home, "bin");
	for (const path of [root, bare, agent, bin]) await mkdir(path, { recursive: true });
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	git(bare, "init", "--bare", "-b", "main");
	git(root, "init", "-b", "main"); git(root, "config", "user.email", "test@example.test"); git(root, "config", "user.name", "Test"); git(root, "config", "commit.gpgsign", "false");
	git(root, "remote", "add", "origin", "https://github.com/test/repo.git"); git(root, "config", "url.file://" + bare + ".insteadOf", "https://github.com/test/repo.git");
	await writeFile(join(root, "value.txt"), "1\n"); await mkdir(join(root, ".omi")); await writeFile(join(root, ".omi/flow.json"), JSON.stringify(flowFile()));
	git(root, "add", "."); git(root, "commit", "-q", "-m", "chore: inicial"); git(root, "push", "-q", "origin", "main");
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	await writeFile(join(bin, "git"), `#!${process.execPath}\nconst args = process.argv.slice(2);\nif (args.includes('get-url')) { console.log('https://github.com/test/repo.git'); process.exit(0); }\nconst r = require('child_process').spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' }); process.exit(r.status ?? 1);\n`, { mode: 0o755 });
	const prMarker = join(home, "pr.json");
	await writeFile(join(bin, "gh"), `#!${process.execPath}
const fs = require('fs'); const args = process.argv.slice(2); const out = (value) => console.log(JSON.stringify(value));
const marker = ${JSON.stringify(prMarker)};
const issue = { number: 42, title: 'Que value valga 2', body: 'El valor tiene que ser 2.', url: 'https://github.com/test/repo/issues/42', state: 'OPEN', labels: [], author: { login: 'ada' } };
if (args[0] === 'repo' && args[1] === 'view') out({ nameWithOwner: 'test/repo', hasIssuesEnabled: true, isFork: false, defaultBranchRef: { name: 'main' } });
else if (args[0] === 'issue' && args[1] === 'view') out(issue);
else if (args[0] === 'issue' && args[1] === 'list') out([issue]);
else if (args[0] === 'issue' && args[1] === 'edit') fs.readFileSync(0, 'utf8');
else if (args[0] === 'api' && args.includes('--slurp')) out([[]]);
else if (args[0] === 'pr' && args[1] === 'list') {
  if (!fs.existsSync(marker)) out([]);
  else { const pr = JSON.parse(fs.readFileSync(marker, 'utf8')); const sha = require('child_process').execFileSync(${JSON.stringify(realGit)}, ['-C', ${JSON.stringify(bare)}, 'rev-parse', 'refs/heads/' + pr.head], { encoding: 'utf8' }).trim();
    out([{ number: 9, url: 'https://github.com/test/repo/pull/9', state: 'OPEN', isDraft: true, headRefName: pr.head, headRefOid: sha, isCrossRepository: false }]); }
}
else if (args[0] === 'pr' && args[1] === 'create') { fs.writeFileSync(marker, JSON.stringify({ head: args[args.indexOf('--head') + 1], title: args[args.indexOf('--title') + 1], body: fs.readFileSync(0, 'utf8') })); console.log('https://github.com/test/repo/pull/9'); }
else if (args[0] === 'run') out([]);
else out({ currentBranch: null });
`, { mode: 0o755 });
	const requests: string[] = [], aside: string[] = [];
	const server = createServer((request, response) => {
		if (request.method !== "POST" || request.url !== "/v1/chat/completions") { request.resume(); response.writeHead(404); response.end(); return; }
		let body = ""; request.on("data", (data: Buffer) => { body += data; });
		request.on("end", () => {
			// Las llamadas aisladas de disambiguation (la exploración y las inferencias) no son del Implementador: un pedido claro, sin nada que suponer.
			const which = /OMI Flow · (exploración|inferencias)/.exec(body)?.[1];
			if (which) {
				aside.push(which); response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(chunk({ role: "assistant", content: which === "inferencias" ? JSON.stringify({ inferences: [] }) : "El pedido toca value.txt." }, null) + chunk({}, "stop") + "data: [DONE]\n\n");
				return;
			}
			requests.push(body); response.writeHead(200, { "content-type": "text/event-stream" });
			if (requests.length === 1) response.end(call("w1", "write", { path: "value.txt", content: "2\n" }));
			else response.end(call("d1", "omi_flow_done", { message: "fix: value vale 2", summary: "Cambia value.txt a 2." }));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	await writeFile(join(agent, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "test-not-a-key", models: [{ id: "base", name: "Base", contextWindow: 200000, maxTokens: 8192 }] } } }));
	await writeFile(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "mock", defaultModel: "base" }));
	const binary = fileURLToPath(new URL("../bin/omi.ts", import.meta.url));
	const result = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
		const child = spawn("python3", ["-I", "-c", driver, process.execPath, binary, "--no-extensions", "--no-context-files", "--no-skills", "--approve"], {
			cwd: root, env: { ...process.env, HOME: home, OMI_HOME: "", TERM: "xterm-256color", HERDR_ENV: "0", PI_TELEMETRY: "0", PATH: bin + delimiter + process.env.PATH, FLOW_PR: prMarker }, stdio: ["ignore", "pipe", "pipe"],
		});
		let output = ""; child.stdout.on("data", (data: Buffer) => { output += data; }); child.stderr.on("data", (data: Buffer) => { output += data; }); child.on("error", reject); child.on("close", (code) => resolve({ code, output }));
	});
	const plain = plainTerminal(result.output);
	assert.equal(result.code, 0, plain); assert.match(plain, /FLOW_DRIVER_PHASE=4\b/, plain);
	const worktree = join(home, "repo-worktrees", "omi-42");
	// disambiguation corre siempre: la exploración y las inferencias, aisladas, antes de que el Implementador tenga el turno.
	assert.deepEqual(aside, ["exploración", "inferencias"], plain);
	// Dos pedidos al modelo del Implementador: write y omi_flow_done, que cierra el turno.
	assert.equal(requests.length, 2, plain);
	assert.deepEqual(toolNames(requests[0]!), [...IMPLEMENTER_TOOLS].sort(), "el Implementador no tiene bash ni otras tools");
	assert.match(requests[0]!, /OMI Flow · issue #42 · implementation/);
	assert.ok(requests[0]!.includes(`<cwd>\\n${worktree}\\n</cwd>`), "el prompt usa la ruta del worktree");
	assert.match(requests[0]!, /<omi_flow>/);
	assert.equal(await readFile(join(worktree, "value.txt"), "utf8"), "2\n", "write fue al worktree");
	assert.equal(await readFile(join(root, "value.txt"), "utf8"), "1\n", "el repo principal no se tocó");
	const pr = JSON.parse(await readFile(prMarker, "utf8")) as { head: string; title: string; body: string };
	assert.equal(pr.head, "omi/42-que-value-valga-2"); assert.equal(pr.title, "fix: value vale 2"); assert.match(pr.body, /Closes #42/);
	assert.equal(git(bare, "rev-parse", `refs/heads/${pr.head}`), git(worktree, "rev-parse", "HEAD"), "empujó el commit con los gates en verde");
	assert.equal(git(worktree, "log", "-1", "--format=%s"), "fix: value vale 2");
	assert.match(plain, /Flow #42 · implementation · Implementador/, "la línea de estado dice quién trabaja");
	assert.match(plain, /PR draft listo: https:\/\/github\.com\/test\/repo\/pull\/9/);
	assert.doesNotMatch(plain, /Extension error|TypeError|Stale extension/);
	await access(join(root, ".git/omi/flow/42.json"));
	assert.equal(JSON.parse(await readFile(join(root, ".git/omi/flow/42.json"), "utf8")).status, "done");
});
