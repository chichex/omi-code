// Carga del detalle GitHub; los modales conservan el renderer del workspace.
// El detalle de un issue (d) o un PR (Enter) es de sólo lectura: no clasifica, no crea worktree ni arranca nada (#133).
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readGithubDetail, type GithubItem, type GitSnapshot } from "./data.ts";
import { githubDetail, type InfoDetail } from "./details.ts";
import { notice } from "./modals.ts";
import type { WorkspaceView } from "./navigation.ts";
interface GithubList { items: GithubItem[] | undefined; selected: number }
interface InspectorOptions {
 state: () => { ctx: ExtensionContext; git: GitSnapshot | undefined; github: Record<"issues" | "prs", GithubList>; view: WorkspaceView };
 active: () => boolean; gitIdentity: () => string; changed: () => void; modalBusy: () => boolean;
 signal: AbortSignal; offline: boolean | undefined; info: (detail: InfoDetail) => Promise<boolean>;
}
export class GithubInspector {
 busy = false;
 private options: InspectorOptions;
 constructor(options: InspectorOptions) { this.options = options; }
 async show(kind: "issues" | "prs"): Promise<void> {
  const { git, github, ctx } = this.options.state();
  const { active, gitIdentity, changed, info } = this.options;
  const item = github[kind].items?.[github[kind].selected]; const snapshot = git;
  if (!item || !snapshot || this.busy || this.options.modalBusy() || !active() || !ctx.isProjectTrusted()) return;
  this.busy = true; const identity = gitIdentity(); changed();
  const current = () => active() && identity === gitIdentity() && this.options.state().view === kind && this.options.state().github[kind].items?.[this.options.state().github[kind].selected]?.number === item.number;
  try {
   const signal = AbortSignal.any([this.options.signal, AbortSignal.timeout(6000)]);
   if (this.options.offline) throw new Error("Offline");
   const body = await readGithubDetail(snapshot, kind === "issues" ? "issue" : "pr", item.number, signal);
   if (!current()) return;
   await info(githubDetail({ kind, item, body }));
  } catch { if (current()) await info({ title: "GitHub · detalle no disponible", content: [notice("Revisá gh, autenticación o red. El detalle también puede ser demasiado grande.", "warning")], options: { color: "warning", subtitle: "GitHub · no se pudo cargar el detalle" } }); }
  finally { this.busy = false; changed(); }
 }
}
