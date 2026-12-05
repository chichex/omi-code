// Vocabulario visual común de la TUI (#122): cada estado tiene un símbolo, una etiqueta y un color, siempre juntos.
// El color guía la vista pero nunca es la única señal: el símbolo y el texto bastan en un terminal sin color.
// Las vistas nuevas lo usan en vez de decidir su propio verde o ámbar; las anteriores migran por pantalla.
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";

export type Semantic = "ok" | "running" | "waiting" | "attention" | "blocked" | "failed" | "stale" | "unknown" | "empty" | "na" | "loading";
interface Look { symbol: string; label: string; color: ThemeColor }

/** Qué significa cada estado. Cargado, vacío, en espera, desactualizado, desconocido, no aplica, bloqueo y fallo no se confunden. */
export const SEMANTICS: Record<Semantic, Look> = {
	ok: { symbol: "✓", label: "ok", color: "success" },
	running: { symbol: "●", label: "en curso", color: "accent" },
	waiting: { symbol: "◷", label: "en espera", color: "warning" },
	attention: { symbol: "△", label: "requiere atención", color: "warning" },
	blocked: { symbol: "■", label: "bloqueado", color: "error" },
	failed: { symbol: "✗", label: "falló", color: "error" },
	stale: { symbol: "↻", label: "desactualizado", color: "warning" },
	unknown: { symbol: "?", label: "desconocido", color: "muted" },
	empty: { symbol: "·", label: "vacío", color: "dim" },
	na: { symbol: "–", label: "no aplica", color: "dim" },
	loading: { symbol: "…", label: "consultando", color: "muted" },
};
export type Permission = "ask" | "auto" | "manual" | "na";
/** Quién decide un efecto: pide tu sí, sigue sin preguntar, espera tu comando o no corresponde. Un permiso no es un estado. */
export const PERMISSIONS: Record<Permission, Look> = {
	ask: { symbol: "◆", label: "requiere confirmación", color: "accent" },
	auto: { symbol: "▶", label: "automático", color: "warning" },
	manual: { symbol: "○", label: "manual", color: "muted" },
	na: { symbol: "–", label: "no aplica", color: "dim" },
};

const paint = (theme: Theme, look: Look, label: string | undefined): string => theme.fg(look.color, `${look.symbol} ${label ?? look.label}`);
/** Símbolo + etiqueta con el color del estado; `label` precisa el texto sin cambiar el símbolo ni el color. */
export function mark(theme: Theme, kind: Semantic, label?: string): string { return paint(theme, SEMANTICS[kind], label); }
export function permission(theme: Theme, kind: Permission, label?: string): string { return paint(theme, PERMISSIONS[kind], label); }
