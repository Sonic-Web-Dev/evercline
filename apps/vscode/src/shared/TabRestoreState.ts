import { ApiHandlerSettingsKeys, type Settings } from "./storage/state-keys"

/** Prefix of every editor tab session id. It keeps tab ids apart from the primary session's id. */
export const TAB_SESSION_ID_PREFIX = "tab-"

export const TAB_RESTORE_STATE_VERSION = 1

/**
 * What an editor tab needs to come back after a window reload.
 *
 * The extension sends this to the tab's webview with every state update. The webview stores it as
 * its webview state, which VS Code keeps for as long as the tab exists and hands back to the
 * extension when it restores the tab. Closing the tab discards it.
 */
export interface TabRestoreState {
	version: number
	sessionId: string
	/** Task that was open in the tab, if any. */
	taskId?: string
	/** The tab's own Plan/Act mode and model settings. Secrets are not settings, so they are never in here. */
	overrides: Partial<Settings>
	/**
	 * True when `overrides` holds every model setting of the tab, so one that is absent is unset.
	 * Absent in state saved before tabs kept a full copy of their model settings: there `overrides`
	 * holds only what differed from the sidebar, and the rest is taken from the sidebar on restore.
	 */
	modelSettingsComplete?: boolean
	/** The tab's own working directory (absolute path). Absent when the tab works in the window's workspace. */
	cwd?: string
}

/** Longest working directory path that is accepted from saved state. */
const MAX_CWD_LENGTH = 4096

const TAB_SESSION_ID_PATTERN = new RegExp(`^${TAB_SESSION_ID_PREFIX}[A-Za-z0-9-]{1,64}$`)

/** The only settings a tab keeps to itself: its mode and its model selection. */
const RESTORABLE_OVERRIDE_KEYS = new Set<string>(["mode", ...ApiHandlerSettingsKeys])

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Reads the restore data a tab's webview saved before the window reloaded.
 *
 * The data may be missing (the webview never received a state update), written by another
 * version, or damaged, so anything that is not recognized is left out.
 *
 * @returns The restore data, or undefined when the tab has to start as a new session
 */
export function parseTabRestoreState(value: unknown): TabRestoreState | undefined {
	if (!isRecord(value) || value.version !== TAB_RESTORE_STATE_VERSION) {
		return undefined
	}
	const { sessionId, taskId, overrides } = value
	if (typeof sessionId !== "string" || !TAB_SESSION_ID_PATTERN.test(sessionId)) {
		return undefined
	}

	const restoredOverrides: Record<string, unknown> = {}
	if (isRecord(overrides)) {
		for (const [key, setting] of Object.entries(overrides)) {
			if (!RESTORABLE_OVERRIDE_KEYS.has(key) || setting === undefined) {
				continue
			}
			if (key === "mode" && setting !== "plan" && setting !== "act") {
				continue
			}
			restoredOverrides[key] = setting
		}
	}

	// Only the shape is checked here. Whether the directory still exists is for the caller to
	// decide, since this module is also loaded where there is no file system.
	const { cwd } = value
	const restoredCwd = isRestorableCwd(cwd) ? cwd : undefined

	return {
		version: TAB_RESTORE_STATE_VERSION,
		sessionId,
		taskId: typeof taskId === "string" && taskId.length > 0 ? taskId : undefined,
		overrides: restoredOverrides as Partial<Settings>,
		...(value.modelSettingsComplete === true ? { modelSettingsComplete: true } : {}),
		...(restoredCwd ? { cwd: restoredCwd } : {}),
	}
}

/**
 * Whether saved restore data names a working directory at all, usable or not. A tab that works in
 * the window's workspace saves none.
 *
 * When this is true and parseTabRestoreState returned no cwd, the tab had its own folder and that
 * folder cannot be restored.
 */
export function hasSavedCwd(value: unknown): boolean {
	return isRecord(value) && value.cwd !== undefined
}

/**
 * Whether a saved working directory can be restored. It has to be an absolute path: a relative one
 * would be resolved against whatever directory the extension host happens to run in.
 */
function isRestorableCwd(cwd: unknown): cwd is string {
	if (typeof cwd !== "string" || cwd.length === 0 || cwd.length > MAX_CWD_LENGTH || cwd.includes("\0")) {
		return false
	}
	// A POSIX root, a Windows drive root (C:\ or C:/) or a UNC share. This module is also loaded
	// where node:path is not available, so the check is done on the text.
	return cwd.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(cwd) || cwd.startsWith("\\\\")
}
