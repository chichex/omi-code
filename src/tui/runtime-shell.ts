// Conserva las operaciones y renderers nativos de Pi, aislando sólo el entorno del hijo.
// Con un flujo de OMI Flow en la sesión, bash y `!comando` corren en su worktree (flow/workspace.ts).
import { delimiter, join } from "node:path";
import type { BashOperations, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../cli/io.ts";
import { agentDir } from "../core/paths.ts";
import { childEnvironment } from "../core/process-environment.ts";
import type { FlowWorkspaceLink } from "./flow/workspace.ts";

export async function runtimeShellExtension(io: Io, link?: FlowWorkspaceLink): Promise<InlineExtension> {
	const { createBashToolDefinition, createLocalBashOperations } = await import("@earendil-works/pi-coding-agent");
	const local = createLocalBashOperations();
	const operations: BashOperations = {
		exec: (command, cwd, options) => {
			const env = options.env ?? { ...process.env, PATH: [join(agentDir(io.homeDir), "bin"), process.env.PATH ?? ""].join(delimiter) };
			return local.exec(command, cwd, { ...options, env: childEnvironment(env) });
		},
	};
	return {
		name: "omi-runtime-shell",
		factory: (pi) => {
			const definition = createBashToolDefinition(io.cwd, { operations });
			pi.registerTool({ ...definition, execute: (id, params, signal, onUpdate, ctx) => {
				const cwd = link?.cwd(ctx) ?? ctx.cwd;
				return createBashToolDefinition(cwd, { operations }).execute(id, params, signal, onUpdate, cwd === ctx.cwd ? ctx : Object.create(ctx, { cwd: { value: cwd } }));
			} });
			pi.on("user_bash", (_event, ctx) => {
				const root = link?.root(ctx);
				return { operations: root === undefined ? operations : { exec: (command, _cwd, options) => operations.exec(command, root, options) } };
			});
		},
	};
}
