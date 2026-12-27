import type { Controller } from "./index"

/**
 * Working directory of the session a request came from, when that session has its own (an editor
 * tab opened on a folder). Returns undefined for a session that works in the window's workspace,
 * so callers fall back to the workspace lookup they already use.
 *
 * Request handlers receive the controller of the session that sent the request. Use this instead
 * of resolving paths against the first workspace folder, which is wrong for such a tab.
 */
export function getSessionCwd(controller: Pick<Controller, "getSessionCwd"> | undefined): string | undefined {
	// Handlers are also called with partial controllers (CLI, tests), so the method may be missing
	return controller?.getSessionCwd?.() || undefined
}
