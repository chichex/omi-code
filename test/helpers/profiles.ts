// Un Pi falso con la extensión de perfiles y omi_ask, como los carga OMI: bus de eventos, la tabla de perfiles como overlay
// que se maneja con teclas, las tandas de omi_ask, el modelo del chat y una sesión real en un HOME temporal. Sin red ni modelo.
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { SessionManager, type ExtensionAPI, type ExtensionContext, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, type Component, type TUI } from "@earendil-works/pi-tui";
import { getThemeByName } from "../../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import type { LocalProfiles } from "../../src/profiles/store.ts";
import { profilesExtension } from "../../src/tui/profiles/extension.ts";
import { questionsExtension } from "../../src/tui/questions/tool.ts";
import { tempDir, testIo } from "./io.ts";
import { emitLikePi } from "./pi-events.ts";
import { answerCustom, darkTheme, fakeTui } from "./questions.ts";

/** `args`: los de la CLI, por ejemplo --model. `deps`: el store de perfiles y dónde corren las lecturas en segundo plano. */
export async function profilesFixture(t: TestContext, options: { args?: readonly string[]; deps?: { profiles?: LocalProfiles; background?: (work: Promise<void>) => void } } = {}) {
	const args = options.args ?? [], deps = options.deps ?? {};
	const home = await realpath(await tempDir(t)), root = join(home, "repo");
	await mkdir(root);
	const manager = SessionManager.create(root, join(home, "sessions"));
	manager.appendMessage({ role: "user", content: "Hola", timestamp: Date.now() });
	const uiControl = {
		/** La tabla de perfiles: las teclas que la persona aprieta al verla. Tiene que cerrarse con ellas, salvo `profilesStayOpen`. */
		profiles: (_screen: string): readonly string[] | undefined => undefined,
		/** La persona deja la tabla abierta: sólo la cierra otra cosa, como el apagado de la sesión. */
		profilesStayOpen: false,
		/** Una tanda de omi_ask: las teclas que la persona aprieta al verla. Sin teclas, la cierra: cancelar. */
		questions: (_screen: string): readonly string[] | undefined => undefined,
	};
	const messages: string[] = [], profileScreens: string[][] = [], asked: string[][] = [];
	let closeProfiles: (() => void) | undefined;
	const events = new Map<string, ((event: unknown, context: ExtensionContext) => unknown)[]>(), tools = new Map<string, ToolDefinition>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	let activeTools = ["read", "bash", "write", "edit"];
	const busHandlers = new Map<string, Set<(event: unknown) => unknown>>();
	/** Todo lo que se publica por el bus, en orden. */
	const busEvents: { name: string; event: unknown }[] = [];
	const emitBus = async (name: string, event: unknown) => {
		busEvents.push({ name, event });
		await Promise.all([...(busHandlers.get(name) ?? [])].map((handler) => handler(event)));
	};
	const pi = {
		setModel: async (model: unknown) => Reflect.set(context, "model", model), setThinkingLevel: (level: string) => { Reflect.set(context, "thinkingLevel", level); },
		registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); activeTools.push(tool.name); },
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => commands.set(name, command),
		on: (name: string, handler: (event: unknown, context: ExtensionContext) => unknown) => { const list = events.get(name) ?? []; list.push(handler); events.set(name, list); },
		events: { emit: emitBus, on: (name: string, handler: (event: unknown) => unknown) => { const list = busHandlers.get(name) ?? new Set(); list.add(handler); busHandlers.set(name, list); return () => list.delete(handler); } },
		getActiveTools: () => activeTools, setActiveTools: (names: string[]) => { activeTools = names; }, getAllTools: () => [],
		appendEntry: (name: string, data: unknown) => manager.appendCustomEntry(name, data), sendUserMessage: (text: string) => messages.push(text),
	} as unknown as ExtensionAPI;
	const context = { cwd: root, mode: "tui", hasUI: true, sessionManager: manager, model: { id: "mock", provider: "mock", input: ["text"] }, thinkingLevel: "off",
		isProjectTrusted: () => true, isIdle: () => true, hasPendingMessages: () => false, getContextUsage: () => undefined, scopedModels: [],
		ui: { setStatus: () => {}, notify: (message: string) => messages.push(message), theme: getThemeByName("dark")!,
			custom: async (factory: (tui: TUI, theme: unknown, keys: unknown, done: (value: unknown) => void) => Component & { dispose?: () => void }, opts?: { overlay?: boolean; blocked?: { kind: string; message?: string } }) => {
				// La tabla de perfiles es un overlay que no bloquea al agente: la abre la persona.
				if (opts?.overlay && !opts.blocked) {
					let value: unknown, settled = false;
					const closed = new Promise<void>((resolve) => { closeProfiles = resolve; });
					const component = factory(fakeTui({ columns: 120, rows: 40 }), darkTheme(), { matches: () => false }, (result) => { if (!settled) { settled = true; value = result; closeProfiles?.(); } });
					const screen = () => component.render(112).map(stripTerminalSequences).join("\n");
					const screens = [screen()]; profileScreens.push(screens);
					for (const key of uiControl.profiles(screens[0]!) ?? []) { if (settled) break; component.handleInput?.(key); screens.push(screen()); }
					// Si no se cerró, el test se colgaría sin decir en qué pantalla quedó.
					if (!settled && !uiControl.profilesStayOpen) throw new Error(`La tabla de perfiles quedó abierta:\n${screens.at(-1)}`);
					// Como en Pi: el overlay sigue abierto hasta que alguien llama a done.
					if (!settled) await closed;
					return value;
				}
				if (opts?.blocked?.kind === "question") {
					const { value, screens } = await answerCustom(factory, (screen) => uiControl.questions(screen));
					asked.push(screens);
					return value;
				}
				throw new Error(`UI no prevista en el fixture de perfiles: ${JSON.stringify(opts)}`);
			} },
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => true, getAvailable: () => [] },
	} as unknown as ExtensionContext;
	const emit = (name: string, event: unknown = {}) => emitLikePi(events.get(name) ?? [], name, event, context);
	/** Carga las extensiones y arranca la sesión, como al abrir OMI. Se puede volver a llamar: arranca de cero. */
	const attach = async () => {
		busHandlers.clear(); events.clear(); tools.clear(); commands.clear();
		const io = testIo({ homeDir: home, cwd: root });
		for (const extension of [profilesExtension(io, args, { ...(deps.profiles ? { profiles: deps.profiles } : {}), ...(deps.background ? { background: deps.background } : {}) }), questionsExtension()]) {
			if (typeof extension === "function") await extension(pi); else await extension.factory(pi);
		}
		await emit("session_start");
	};
	await attach();
	return { home, root, manager, context, messages, profileScreens, asked, uiControl, tools, busEvents, emit, emitBus, attach,
		activeTools: () => activeTools,
		/** Los nombres de los comandos registrados. */
		commandNames: () => [...commands.keys()] };
}
