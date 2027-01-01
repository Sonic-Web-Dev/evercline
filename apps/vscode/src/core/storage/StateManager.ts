import { isDeepStrictEqual } from "node:util"
import type { ApiConfiguration, ModelInfo } from "@shared/api"
import type { HistoryItem } from "@shared/HistoryItem"
import {
	ApiHandlerSettingsKeys,
	type GlobalState,
	type GlobalStateAndSettings,
	type GlobalStateAndSettingsKey,
	isSecretKey,
	isSettingsKey,
	type LocalState,
	type LocalStateKey,
	LocalStateKeys,
	type RemoteConfigFields,
	type SecretKey,
	SecretKeys,
	type Secrets,
	type Settings,
	type SettingsKey,
} from "@shared/storage/state-keys"
import type { StorageContext } from "@shared/storage/storage-context"
import chokidar, { FSWatcher } from "chokidar"
import { initializeDistinctId } from "@/services/logging/distinctId"
import { Logger } from "@/shared/services/Logger"
import { AgentConfigLoader } from "../task/tools/subagent/AgentConfigLoader"
import {
	getTaskHistoryStateFilePath,
	peekTaskHistoryState,
	readTaskSettingsFromStorage,
	updateTaskHistoryState,
	writeTaskSettingsToStorage,
} from "./disk"
import { STATE_MANAGER_NOT_INITIALIZED } from "./error-messages"
import { getGitHeadPath, getProjectProfilePath, loadProjectProfile, type ProjectProfile } from "./project-profile"
import { filterAllowedRemoteConfigFields } from "./remote-config/utils"
import {
	applyTaskHistoryChanges,
	diffTaskHistory,
	hasTaskHistoryChanges,
	snapshotTaskHistory,
	type TaskHistorySnapshot,
} from "./taskHistoryChanges"
import { readGlobalStateFromStorage, readSecretsFromStorage, readWorkspaceStateFromStorage } from "./utils/state-helpers"
export interface PersistenceErrorEvent {
	error: Error
}

/**
 * A change to settings that sessions inherit from global state, e.g. the model picked in the sidebar.
 */
export interface SharedSettingsChangeEvent {
	/** The settings whose global value changed. */
	readonly keys: ReadonlySet<SettingsKey>
	/**
	 * Whether the session resolves a different value because of the change. A session that
	 * overrides every changed setting is not affected. Pass undefined for the shared instance.
	 */
	affects(sessionId: string | undefined): boolean
}

export interface SessionScopeOptions {
	/**
	 * When true, the session keeps its own mode and model selection in memory instead of
	 * writing them to global state. Used by editor tabs; the sidebar leaves this off.
	 */
	isolated?: boolean
	/**
	 * When true, the session takes a copy of the model settings it would inherit when it is
	 * created and resolves model settings from that copy only. Later changes to the global or
	 * project model settings (the sidebar picks another model) do not reach it. Used by editor
	 * tabs. Requires `isolated`.
	 */
	ownModelSettings?: boolean
	/**
	 * When true, the session keeps its own rule, workflow and skill toggles in memory instead of
	 * using the workspace's. Used by an editor tab with its own working directory: the stored
	 * toggles list the workspace's files, and refreshing them for another directory would drop them.
	 */
	ownWorkspaceToggles?: boolean
	/**
	 * Working directory of the session, when it has its own. It is added to the API configuration
	 * so that a provider running a local process (Claude Code) starts it in that directory.
	 */
	cwd?: string
}

/** The workspace state keys a session can hold for itself (see SessionScopeOptions.ownWorkspaceToggles). */
const WORKSPACE_TOGGLE_KEYS = new Set<string>(LocalStateKeys)

/** The settings a session can hold a full copy of (see SessionScopeOptions.ownModelSettings). */
const MODEL_SETTINGS_KEYS = new Set<string>(ApiHandlerSettingsKeys)

/**
 * Settings scope for one session (the sidebar or an editor tab).
 * Each session resolves its own task settings and, when isolated, its own overrides.
 */
interface SessionScope {
	readonly id: string
	readonly isolated: boolean
	/** When true, model settings are resolved from `overrides` only and never inherited. */
	readonly ownsModelSettings: boolean
	/** Task whose settings this session currently resolves. */
	taskId?: string
	/** In-memory overrides for this session only (never persisted by StateManager). */
	overrides: Partial<Settings>
	/** Rule, workflow and skill toggles of this session only. Undefined when it uses the workspace's. */
	workspaceToggles?: Partial<LocalState>
	/** Working directory of this session only. Undefined when it uses the workspace. */
	readonly cwd?: string
}

/**
 * In-memory state manager for fast state access.
 * Provides immediate reads/writes with async disk persistence.
 *
 * All persistent storage is backed by file-based stores via StorageContext.
 * This is shared across all platforms (VSCode, CLI, JetBrains).
 *
 * MULTI-INSTANCE BEHAVIOR:
 * StateManager reads from disk ONLY during initialize(). After that, all reads come from
 * the in-memory cache. Writes update both the cache and disk, but other running instances
 * won't see those changes because they don't re-read from disk.
 *
 * This means: If you have multiple VS Code windows open, each has its own StateManager
 * instance with its own cache. Changing a setting (like plan/act mode) in Window A writes
 * to disk, but Window B keeps using its cached value. Window B only sees the change after
 * restart (when it re-initializes from disk).
 *
 * This is intentional for performance (avoids constant disk reads) and provides natural
 * isolation between concurrent instances. Task-specific state is independent anyway since
 * each window typically runs different tasks.
 */
export class StateManager {
	private static instance: StateManager | null = null

	private globalStateCache: GlobalStateAndSettings = {} as GlobalStateAndSettings
	/** Task settings keyed by task ID, so concurrent sessions never read each other's task. */
	private taskSettingsCache = new Map<string, Partial<Settings>>()
	/** Process-wide overrides (e.g. CLI flags). Not tied to a session. */
	private sessionOverrideCache: Partial<Settings> = {}
	/** Scope used when the state manager is accessed directly rather than through forSession(). */
	private readonly rootScope: SessionScope = { id: "root", isolated: false, ownsModelSettings: false, overrides: {} }
	private readonly sessionScopes = new Map<string, SessionScope>()
	private readonly sessionViews = new Map<string, StateManager>()
	private remoteConfigCache: Partial<RemoteConfigFields> = {} as RemoteConfigFields
	private secretsCache: Secrets = {} as Secrets
	private workspaceStateCache: LocalState = {} as LocalState
	/** Per-project overrides loaded from <workspace>/.evercline/project.json (in-memory only). */
	private projectProfileCache: ProjectProfile | undefined

	/**
	 * File-backed storage context. All reads/writes to persistent state go through here.
	 * Do NOT access VSCode's ExtensionContext for storage — use this instead.
	 */
	private storage: StorageContext
	private isInitialized = false

	// Cache TTL: 1 hour - long enough to prevent duplicate fetches, short enough to see new models
	private readonly MODEL_CACHE_TTL_MS = 60 * 60 * 1000

	// In-memory model info cache (not persisted to disk)
	// These are for dynamic providers that fetch models from APIs
	private modelInfoCache: {
		clineModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		openRouterModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		groqModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		basetenModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		huggingFaceModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		requestyModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		huaweiCloudMaasModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		hicapModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		aihubmixModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		liteLlmModels: { data: Record<string, ModelInfo>; timestamp: number } | null
		vercelModels: { data: Record<string, ModelInfo>; timestamp: number } | null
	} = {
		clineModels: null,
		openRouterModels: null,
		groqModels: null,
		basetenModels: null,
		huggingFaceModels: null,
		requestyModels: null,
		huaweiCloudMaasModels: null,
		hicapModels: null,
		aihubmixModels: null,
		liteLlmModels: null,
		vercelModels: null,
	}

	// Debounced persistence state
	private pendingGlobalState = new Set<GlobalStateAndSettingsKey>()
	private pendingTaskState = new Map<string, Set<SettingsKey>>()
	/**
	 * Keys of a task that keep their cached value when a disk read of its settings returns.
	 * One set per read in flight; see loadTaskSettingsInto().
	 */
	private readonly taskKeysNewerThanRead = new Map<string, Set<Set<SettingsKey>>>()
	/**
	 * Keys of a task that a closing session is writing to disk and that are no longer pending.
	 * One set per write in flight; see clearTaskSettingsFor() and loadTaskSettingsInto().
	 */
	private readonly taskKeysBeingSaved = new Map<string, Set<Set<SettingsKey>>>()
	private pendingSecrets = new Set<SecretKey>()
	private pendingWorkspaceState = new Set<LocalStateKey>()
	private persistenceTimeout: NodeJS.Timeout | null = null
	private readonly PERSISTENCE_DELAY_MS = 500
	private taskHistoryWatcher: FSWatcher | null = null
	/** The task history when it last matched the file. What differs from it is this window's to save. */
	private syncedTaskHistory: TaskHistorySnapshot = new Map()
	/** Runs task history reads and writes one at a time. Never rejects. */
	private taskHistoryQueue: Promise<void> = Promise.resolve()
	private projectProfileWatcher: FSWatcher | null = null
	/** Watches the workspace's .git/HEAD so ${git.branch} profile tokens re-resolve on branch switch. */
	private gitHeadWatcher: FSWatcher | null = null
	/** Monotonic counter used to discard stale async project-profile reloads. */
	private projectProfileLoadGeneration = 0
	private agentConfigLoader?: AgentConfigLoader

	// Listeners for persistence errors
	private readonly persistenceErrorListeners = new Set<(event: PersistenceErrorEvent) => void | Promise<void>>()

	// Listeners that sync external state changes with the UI clients (one per session)
	private readonly externalChangeListeners = new Set<() => void | Promise<void>>()

	// Listeners told when a setting that sessions inherit from global state changed (one per session)
	private readonly sharedSettingsChangeListeners = new Set<(event: SharedSettingsChangeEvent) => void | Promise<void>>()
	/** Counts changes to inherited settings, so a session can tell whether it already shows the latest. */
	private sharedSettingsVersion = 0
	/** Changes to inherited settings that have not been announced yet; see trackSharedSettingsChange(). */
	private pendingSharedSettingsChange: { keys: Set<SettingsKey>; sessions: Set<string | undefined> } | null = null
	private sharedSettingsChangeTimeout: NodeJS.Timeout | null = null

	private constructor(storage: StorageContext) {
		this.storage = storage
	}

	/**
	 * Initialize the cache by loading data from the file-backed StorageContext.
	 */
	public static async initialize(storage: StorageContext): Promise<StateManager> {
		if (!StateManager.instance) {
			StateManager.instance = new StateManager(storage)
		}

		if (StateManager.instance.isInitialized) {
			throw new Error("StateManager has already been initialized.")
		}
		StateManager.instance.storage = storage

		try {
			await initializeDistinctId(storage)

			// Load all extension state from file-backed stores
			const globalState = await readGlobalStateFromStorage(storage.globalState)
			const secrets = readSecretsFromStorage(storage.secrets)
			const workspaceState = readWorkspaceStateFromStorage(storage.workspaceState)

			// Populate the cache with all extension state and secrets fields
			// Use populate method to avoid triggering persistence during initialization
			StateManager.instance.populateCache(globalState, secrets, workspaceState)

			// Load per-project profile overrides (<workspace>/.evercline/project.json)
			StateManager.instance.projectProfileCache = await loadProjectProfile(storage.workspacePath)

			// Start watcher for taskHistory.json so external edits update cache (no persist loop)
			await StateManager.instance.setupTaskHistoryWatcher()

			// Watch the project profile for live edits
			StateManager.instance.setupProjectProfileWatcher()

			StateManager.instance.isInitialized = true

			StateManager.instance.agentConfigLoader = AgentConfigLoader.getInstance()
			await StateManager.instance.agentConfigLoader.ready()
			await StateManager.instance.agentConfigLoader.watch()
		} catch (error) {
			Logger.error("[StateManager] Failed to initialize:", error)
			throw error
		}

		return StateManager.instance
	}

	public static get(): StateManager {
		if (!StateManager.instance) {
			throw new Error("StateManager has not been initialized")
		}
		return StateManager.instance
	}

	/**
	 * Register callbacks for state manager events
	 */
	public registerCallbacks(callbacks: {
		onPersistenceError?: (event: PersistenceErrorEvent) => void | Promise<void>
		onSyncExternalChange?: () => void | Promise<void>
		onSharedSettingsChange?: (event: SharedSettingsChangeEvent) => void | Promise<void>
	}): () => void {
		const { onPersistenceError, onSyncExternalChange, onSharedSettingsChange } = callbacks
		if (onPersistenceError) {
			this.persistenceErrorListeners.add(onPersistenceError)
		}
		if (onSyncExternalChange) {
			this.externalChangeListeners.add(onSyncExternalChange)
		}
		if (onSharedSettingsChange) {
			this.sharedSettingsChangeListeners.add(onSharedSettingsChange)
		}
		// Several sessions register at once, so each caller removes only its own listeners.
		return () => {
			if (onPersistenceError) {
				this.persistenceErrorListeners.delete(onPersistenceError)
			}
			if (onSyncExternalChange) {
				this.externalChangeListeners.delete(onSyncExternalChange)
			}
			if (onSharedSettingsChange) {
				this.sharedSettingsChangeListeners.delete(onSharedSettingsChange)
			}
		}
	}

	/**
	 * Number of changes made to settings that sessions inherit from global state.
	 * A session that read its state at the current number already has every change.
	 */
	public getSharedSettingsVersion(): number {
		return this.sharedSettingsVersion
	}

	/**
	 * Call before writing `updates` to global state, then call the returned function after the write.
	 *
	 * A session only refreshes itself after it changes a setting. When the setting is one that other
	 * sessions inherit (the sidebar picks a model that an editor tab follows), those sessions would
	 * keep showing and using the old value. This records which sessions now resolve a different value
	 * and announces them once the current call stack has finished, so writes made in a row are
	 * announced together.
	 */
	private trackSharedSettingsChange(updates: Partial<GlobalStateAndSettings>, alsoWritesRemoteConfig = false): () => void {
		// A remote selection outranks global state, so a write to it can change what sessions
		// resolve even when the global value stays the same.
		const remoteConfig = this.remoteConfigCache as Record<string, unknown>
		const changedKeys = Object.keys(updates).filter(
			(key): key is SettingsKey =>
				isSettingsKey(key) &&
				(!isDeepStrictEqual(this.globalStateCache[key], updates[key]) ||
					(alsoWritesRemoteConfig &&
						remoteConfig[key] !== undefined &&
						!isDeepStrictEqual(remoteConfig[key], updates[key]))),
		)
		if (changedKeys.length === 0) {
			return () => undefined
		}
		const scopes = [this.rootScope, ...this.sessionScopes.values()]
		const valuesBefore = scopes.map((scope) => changedKeys.map((key) => this.readSetting(scope, key)))

		return () => {
			this.sharedSettingsVersion++
			if (!this.pendingSharedSettingsChange) {
				this.pendingSharedSettingsChange = { keys: new Set(), sessions: new Set() }
			}
			const pending = this.pendingSharedSettingsChange
			for (const key of changedKeys) {
				pending.keys.add(key)
			}
			scopes.forEach((scope, scopeIndex) => {
				// An override, a project pin or remote config can outrank the global value
				const resolvesNewValue = changedKeys.some(
					(key, keyIndex) => !isDeepStrictEqual(this.readSetting(scope, key), valuesBefore[scopeIndex][keyIndex]),
				)
				if (resolvesNewValue) {
					pending.sessions.add(scope === this.rootScope ? undefined : scope.id)
				}
			})
			if (!this.sharedSettingsChangeTimeout) {
				this.sharedSettingsChangeTimeout = setTimeout(() => this.announceSharedSettingsChange(), 0)
			}
		}
	}

	private announceSharedSettingsChange(): void {
		this.sharedSettingsChangeTimeout = null
		const pending = this.pendingSharedSettingsChange
		this.pendingSharedSettingsChange = null
		if (!pending || pending.sessions.size === 0) {
			return
		}
		const event: SharedSettingsChangeEvent = {
			keys: pending.keys,
			affects: (sessionId) => pending.sessions.has(sessionId),
		}
		for (const listener of [...this.sharedSettingsChangeListeners]) {
			try {
				void Promise.resolve(listener(event)).catch((error) => {
					Logger.error("[StateManager] Shared settings change listener failed:", error)
				})
			} catch (error) {
				Logger.error("[StateManager] Shared settings change listener failed:", error)
			}
		}
	}

	private async notifyExternalChange(): Promise<void> {
		for (const listener of [...this.externalChangeListeners]) {
			try {
				await listener()
			} catch (error) {
				Logger.error("[StateManager] External change listener failed:", error)
			}
		}
	}

	private notifyPersistenceError(event: PersistenceErrorEvent): void {
		for (const listener of [...this.persistenceErrorListeners]) {
			try {
				void Promise.resolve(listener(event)).catch((error) => {
					Logger.error("[StateManager] Persistence error listener failed:", error)
				})
			} catch (error) {
				Logger.error("[StateManager] Persistence error listener failed:", error)
			}
		}
	}

	/**
	 * Set method for global state keys - updates cache immediately and schedules debounced persistence
	 */
	setGlobalState<K extends keyof GlobalStateAndSettings>(key: K, value: GlobalStateAndSettings[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		const announceChange = this.trackSharedSettingsChange({ [key]: value } as Partial<GlobalStateAndSettings>)

		// Update cache immediately for instant access
		this.globalStateCache[key] = value
		announceChange()

		// Add to pending persistence set and schedule debounced write
		this.pendingGlobalState.add(key)
		this.scheduleDebouncedPersistence()
	}

	/**
	 * Batch set method for global state keys - updates cache immediately and schedules debounced persistence
	 */
	setGlobalStateBatch(updates: Partial<GlobalStateAndSettings>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		const announceChange = this.trackSharedSettingsChange(updates)

		// Update cache in one go
		// Using object.assign to because typescript is not able to infer the type of the updates object when using Object.entries
		Object.assign(this.globalStateCache, updates)
		announceChange()

		// Then track the keys for persistence
		Object.keys(updates).forEach((key) => {
			this.pendingGlobalState.add(key as GlobalStateAndSettingsKey)
		})

		// Schedule debounced persistence
		this.scheduleDebouncedPersistence()
	}

	private setRemoteConfigState(updates: Partial<GlobalStateAndSettings>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Only change an existing remote selection. Promoting a local preference
		// into this cache would make it outrank present and future project pins.
		const allowed = filterAllowedRemoteConfigFields(updates)
		for (const key of ["planModeApiProvider", "actModeApiProvider"] as const) {
			if (
				allowed[key] !== undefined &&
				this.remoteConfigCache[key] !== undefined &&
				this.getProjectProfileSetting(key) === undefined
			) {
				this.remoteConfigCache[key] = allowed[key]
			}
		}
	}

	/**
	 * Set method for task settings keys - updates cache immediately and schedules debounced persistence
	 */
	setTaskSettings<K extends keyof Settings>(taskId: string, key: K, value: Settings[K]): void {
		this.writeTaskSetting(this.rootScope, taskId, key, value)
	}

	/**
	 * Batch set method for task settings keys - updates cache immediately and schedules debounced persistence
	 */
	setTaskSettingsBatch(taskId: string, updates: Partial<Settings>): void {
		this.writeTaskSettings(this.rootScope, taskId, updates)
	}

	/**
	 * Load task settings from disk into cache
	 */
	async loadTaskSettings(taskId: string): Promise<void> {
		await this.loadTaskSettingsInto(this.rootScope, taskId)
	}

	/**
	 * Clear task settings cache - ensures pending changes are persisted first
	 */
	async clearTaskSettings(): Promise<void> {
		await this.clearTaskSettingsFor(this.rootScope)
	}

	// ------------------------------------------------------------------
	// Session scopes
	// ------------------------------------------------------------------

	/**
	 * Get a view of this state manager scoped to one session (the sidebar or an editor tab).
	 *
	 * The view shares all global state, secrets and workspace state with this instance, but
	 * resolves its own task settings and, when `isolated`, keeps its own mode and model
	 * selection. Everything not listed in the scoped table below runs against this instance,
	 * so a view can be passed anywhere a StateManager is expected.
	 */
	public forSession(sessionId: string, options: SessionScopeOptions = {}): StateManager {
		const existing = this.sessionViews.get(sessionId)
		if (existing) {
			return existing
		}

		const isolated = options.isolated ?? false
		const scope: SessionScope = {
			id: sessionId,
			isolated,
			ownsModelSettings: isolated && (options.ownModelSettings ?? false),
			overrides: {},
			workspaceToggles: options.ownWorkspaceToggles ? {} : undefined,
			cwd: options.cwd || undefined,
		}
		if (scope.ownsModelSettings) {
			// The model the session starts with. From here on it is the session's own.
			scope.overrides = this.inheritedModelSettings(scope)
		}
		this.sessionScopes.set(sessionId, scope)

		const scoped: { [K in keyof StateManager]?: StateManager[K] } = {
			getSessionId: () => scope.id,
			getGlobalSettingsKey: (key) => this.readSetting(scope, key),
			getApiConfiguration: () => {
				if (!this.isInitialized) {
					throw new Error(STATE_MANAGER_NOT_INITIALIZED)
				}
				return this.constructApiConfigurationFromCache(scope)
			},
			setApiConfiguration: (apiConfiguration) => this.writeApiConfiguration(scope, apiConfiguration),
			setTaskSettings: (taskId, key, value) => this.writeTaskSetting(scope, taskId, key, value),
			setTaskSettingsBatch: (taskId, updates) => this.writeTaskSettings(scope, taskId, updates),
			loadTaskSettings: (taskId) => this.loadTaskSettingsInto(scope, taskId),
			clearTaskSettings: () => this.clearTaskSettingsFor(scope),
			setScopedSetting: (key, value) => this.writeScopedSetting(scope, key, value),
			setScopedSettingsBatch: (updates) => this.writeScopedSettings(scope, updates),
			getScopeOverrides: () => ({ ...scope.overrides }),
			hasOwnModelSettings: () => scope.ownsModelSettings,
			replaceScopeOverrides: (overrides, modelSettingsComplete) =>
				this.replaceScopeOverridesIn(scope, overrides, modelSettingsComplete),
			clearScopeOverrides: (keys) => this.clearScopeOverridesIn(scope, keys),
			getWorkspaceStateKey: (key) => this.readWorkspaceState(scope, key),
			setWorkspaceState: (key, value) => this.writeWorkspaceState(scope, key, value),
			setWorkspaceStateBatch: (updates) => this.writeWorkspaceStateBatch(scope, updates),
		}

		const view = new Proxy<StateManager>(this, {
			get: (target, prop) => {
				if (typeof prop === "string" && Object.hasOwn(scoped, prop)) {
					return scoped[prop as keyof StateManager]
				}
				// Unscoped members run against the shared instance so its fields stay the single source of truth.
				const value = Reflect.get(target, prop, target)
				return typeof value === "function" ? value.bind(target) : value
			},
			set: (target, prop, value) => Reflect.set(target, prop, value, target),
		})
		this.sessionViews.set(sessionId, view)
		return view
	}

	/**
	 * Release a session scope created by forSession(). Pending task settings are persisted first.
	 */
	public async disposeSession(sessionId: string): Promise<void> {
		const scope = this.sessionScopes.get(sessionId)
		if (!scope) {
			return
		}
		await this.clearTaskSettingsFor(scope)
		this.sessionScopes.delete(sessionId)
		this.sessionViews.delete(sessionId)
	}

	/**
	 * Identifier of the session this instance is scoped to, or undefined for the shared instance.
	 */
	getSessionId(): string | undefined {
		return undefined
	}

	/**
	 * Set a setting the user chose in this session (e.g. Plan/Act mode).
	 * Isolated sessions keep the value to themselves; otherwise it is written to global state.
	 */
	setScopedSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
		this.writeScopedSetting(this.rootScope, key, value)
	}

	/**
	 * Set several settings the user chose in this session (e.g. a model picked in a tab).
	 * Outside an isolated session this is the same as setGlobalStateBatch(). An isolated session
	 * keeps only the values that differ from what it would inherit, so setting a value back to
	 * the inherited one removes the override.
	 */
	setScopedSettingsBatch(updates: Partial<Settings>): void {
		this.writeScopedSettings(this.rootScope, updates)
	}

	/**
	 * Overrides held by this session only. Always empty for sessions that are not isolated.
	 */
	getScopeOverrides(): Partial<Settings> {
		return { ...this.rootScope.overrides }
	}

	/**
	 * Whether this session resolves model settings from its own copy instead of inheriting them
	 * (see SessionScopeOptions.ownModelSettings). Always false for the shared instance.
	 */
	hasOwnModelSettings(): boolean {
		return false
	}

	/**
	 * Replace this session's overrides (used when restoring a tab). Ignored unless the session is isolated.
	 *
	 * @param modelSettingsComplete For a session with its own model settings: true when `overrides`
	 * holds all of them, so a model setting that is absent is unset. Otherwise absent model settings
	 * are taken from what the session would inherit now (state saved before tabs kept a full copy).
	 */
	replaceScopeOverrides(overrides: Partial<Settings>, modelSettingsComplete = false): void {
		this.replaceScopeOverridesIn(this.rootScope, overrides, modelSettingsComplete)
	}

	/**
	 * Drop this session's overrides so it inherits project and global settings again.
	 * A session with its own model settings takes a new copy of the model settings that are dropped.
	 * @param keys Limit the reset to these keys; omit to clear every override.
	 */
	clearScopeOverrides(keys?: readonly SettingsKey[]): void {
		this.clearScopeOverridesIn(this.rootScope, keys)
	}

	private writeScopedSetting<K extends keyof Settings>(scope: SessionScope, key: K, value: Settings[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		if (!scope.isolated) {
			const updates: Partial<Settings> = {}
			updates[key] = value
			this.setGlobalStateBatch(updates)
			return
		}
		if (value === undefined) {
			delete scope.overrides[key]
		} else {
			scope.overrides[key] = value
		}
	}

	private writeScopedSettings(scope: SessionScope, updates: Partial<Settings>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		if (!scope.isolated) {
			this.setGlobalStateBatch(updates)
			return
		}
		for (const [key, value] of Object.entries(updates)) {
			const settingsKey = key as keyof Settings
			// A session with its own model settings keeps a value that equals the inherited one:
			// dropping it would make the session follow later changes to the inherited value.
			const keepsEqualValue = scope.ownsModelSettings && MODEL_SETTINGS_KEYS.has(key)
			if (
				value === undefined ||
				(!keepsEqualValue && isDeepStrictEqual(value, this.readBaseSetting(scope, settingsKey)))
			) {
				delete scope.overrides[settingsKey]
			} else {
				Object.assign(scope.overrides, { [settingsKey]: value })
			}
		}
	}

	private replaceScopeOverridesIn(scope: SessionScope, overrides: Partial<Settings>, modelSettingsComplete = false): void {
		if (!scope.isolated) {
			return
		}
		scope.overrides =
			scope.ownsModelSettings && !modelSettingsComplete
				? { ...this.inheritedModelSettings(scope), ...overrides }
				: { ...overrides }
	}

	private clearScopeOverridesIn(scope: SessionScope, keys?: readonly SettingsKey[]): void {
		if (!keys) {
			scope.overrides = scope.ownsModelSettings ? this.inheritedModelSettings(scope) : {}
			return
		}
		for (const key of keys) {
			delete scope.overrides[key]
		}
		if (scope.ownsModelSettings) {
			Object.assign(
				scope.overrides,
				this.inheritedModelSettings(
					scope,
					keys.filter((key) => MODEL_SETTINGS_KEYS.has(key)),
				),
			)
		}
	}

	/**
	 * A copy of the model settings a session would inherit right now (unset ones are left out).
	 */
	private inheritedModelSettings(
		scope: SessionScope,
		keys: readonly SettingsKey[] = ApiHandlerSettingsKeys,
	): Partial<Settings> {
		const settings: Partial<Settings> = {}
		for (const key of keys) {
			const value = this.readBaseSetting(scope, key)
			if (value !== undefined) {
				// Copied, so that a later change to a shared object (model info) does not reach the session
				Object.assign(settings, { [key]: structuredClone(value) })
			}
		}
		return settings
	}

	private taskSettingsFor(taskId: string): Partial<Settings> {
		let settings = this.taskSettingsCache.get(taskId)
		if (!settings) {
			settings = {}
			this.taskSettingsCache.set(taskId, settings)
		}
		return settings
	}

	private isTaskSettingsInUse(taskId: string): boolean {
		if (this.rootScope.taskId === taskId) {
			return true
		}
		for (const scope of this.sessionScopes.values()) {
			if (scope.taskId === taskId) {
				return true
			}
		}
		return false
	}

	private writeTaskSetting<K extends keyof Settings>(scope: SessionScope, taskId: string, key: K, value: Settings[K]): void {
		const updates: Partial<Settings> = {}
		updates[key] = value
		this.writeTaskSettings(scope, taskId, updates)
	}

	private writeTaskSettings(scope: SessionScope, taskId: string, updates: Partial<Settings>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Update cache immediately for instant access
		Object.assign(this.taskSettingsFor(taskId), updates)
		// A disk read of this task that is still in flight returns older values for these keys
		for (const newerKeys of this.taskKeysNewerThanRead.get(taskId) ?? []) {
			for (const key of Object.keys(updates)) {
				newerKeys.add(key as SettingsKey)
			}
		}
		// A session with no task loaded adopts the one being written, so the values are readable straight away.
		if (!scope.taskId) {
			scope.taskId = taskId
		}

		// Then track the keys for persistence
		if (!this.pendingTaskState.has(taskId)) {
			this.pendingTaskState.set(taskId, new Set())
		}
		Object.keys(updates).forEach((key) => {
			this.pendingTaskState.get(taskId)!.add(key as SettingsKey)
		})

		// Schedule debounced persistence
		this.scheduleDebouncedPersistence()
	}

	private async loadTaskSettingsInto(scope: SessionScope, taskId: string): Promise<void> {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		scope.taskId = taskId
		// Keys whose cached value is newer than what the read below returns: those another session changed
		// and has not persisted yet, and those written while the read is in flight (added by writeTaskSettings).
		// A write can be persisted before the read returns, so the pending keys alone do not identify them.
		const newerKeys = new Set<SettingsKey>(this.pendingTaskState.get(taskId))
		// Keys a closing session is still writing are no longer pending, but the file may not have them yet
		for (const savingKeys of this.taskKeysBeingSaved.get(taskId) ?? []) {
			for (const key of savingKeys) {
				newerKeys.add(key)
			}
		}
		let readsInFlight = this.taskKeysNewerThanRead.get(taskId)
		if (!readsInFlight) {
			readsInFlight = new Set()
			this.taskKeysNewerThanRead.set(taskId, readsInFlight)
		}
		readsInFlight.add(newerKeys)
		try {
			const taskSettings = await readTaskSettingsFromStorage(taskId)
			// Populate task cache with loaded settings, except the keys that have a newer cached value
			const cached = this.taskSettingsFor(taskId)
			for (const [key, value] of Object.entries(taskSettings)) {
				if (!newerKeys.has(key as SettingsKey)) {
					Object.assign(cached, { [key]: value })
				}
			}
		} catch (error) {
			// If reading fails, just use empty cache
			Logger.error("[StateManager] Failed to load task settings, defaulting to globally selected settings.", error)
		} finally {
			readsInFlight.delete(newerKeys)
			if (readsInFlight.size === 0) {
				this.taskKeysNewerThanRead.delete(taskId)
			}
		}
	}

	private async clearTaskSettingsFor(scope: SessionScope): Promise<void> {
		const taskId = scope.taskId
		if (!taskId) {
			return
		}
		scope.taskId = undefined

		// If this task has pending settings, persist them first
		const pendingKeys = this.pendingTaskState.get(taskId)
		this.pendingTaskState.delete(taskId)
		if (pendingKeys && pendingKeys.size > 0) {
			// A load of this task that starts before the write finishes can still read the old file,
			// so it has to keep the cached values of these keys (they are no longer pending).
			let savesInFlight = this.taskKeysBeingSaved.get(taskId)
			if (!savesInFlight) {
				savesInFlight = new Set()
				this.taskKeysBeingSaved.set(taskId, savesInFlight)
			}
			savesInFlight.add(pendingKeys)
			try {
				await this.persistTaskStateBatch(new Map([[taskId, pendingKeys]]))
			} catch (error) {
				Logger.error("[StateManager] Failed to persist task settings before clearing:", error)
			} finally {
				savesInFlight.delete(pendingKeys)
				if (savesInFlight.size === 0) {
					this.taskKeysBeingSaved.delete(taskId)
				}
			}
		}

		// Another session may still have the same task open; keep its settings readable.
		if (!this.isTaskSettingsInUse(taskId) && !this.pendingTaskState.has(taskId)) {
			this.taskSettingsCache.delete(taskId)
		}
	}

	/**
	 * Set method for secret keys - updates cache immediately and schedules debounced persistence
	 */
	setSecret<K extends keyof Secrets>(key: K, value: Secrets[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Update cache immediately for instant access
		this.secretsCache[key] = value

		// Add to pending persistence set and schedule debounced write
		this.pendingSecrets.add(key)
		this.scheduleDebouncedPersistence()
	}

	/**
	 * Batch set method for secret keys - updates cache immediately and schedules debounced persistence
	 */
	setSecretsBatch(updates: Partial<Secrets>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Update cache immediately for all keys
		Object.entries(updates).forEach(([key, value]) => {
			// Skip unchanged values as we don't want to trigger unnecessary
			// writes & incorrectly fire an onDidChange events.
			const current = this.secretsCache[key as keyof Secrets]
			if (current === value) {
				return
			}
			this.secretsCache[key as keyof Secrets] = value
			this.pendingSecrets.add(key as SecretKey)
		})

		// Schedule debounced persistence
		this.scheduleDebouncedPersistence()
	}

	/**
	 * Set method for workspace state keys - updates cache immediately and schedules debounced persistence
	 */
	setWorkspaceState<K extends keyof LocalState>(key: K, value: LocalState[K]): void {
		this.writeWorkspaceState(this.rootScope, key, value)
	}

	/**
	 * Batch set method for workspace state keys - updates cache immediately and schedules debounced persistence
	 */
	setWorkspaceStateBatch(updates: Partial<LocalState>): void {
		this.writeWorkspaceStateBatch(this.rootScope, updates)
	}

	/**
	 * Whether a workspace state key is held by the session itself rather than by the workspace.
	 */
	private holdsOwnWorkspaceState(
		scope: SessionScope,
		key: string,
	): scope is SessionScope & { workspaceToggles: Partial<LocalState> } {
		return scope.workspaceToggles !== undefined && WORKSPACE_TOGGLE_KEYS.has(key)
	}

	private writeWorkspaceState<K extends keyof LocalState>(scope: SessionScope, key: K, value: LocalState[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		if (this.holdsOwnWorkspaceState(scope, key)) {
			// In memory only: these toggles belong to a directory that is not the workspace
			scope.workspaceToggles[key] = value
			return
		}

		// Update cache immediately for instant access
		this.workspaceStateCache[key] = value

		// Add to pending persistence set and schedule debounced write
		this.pendingWorkspaceState.add(key)
		this.scheduleDebouncedPersistence()
	}

	private writeWorkspaceStateBatch(scope: SessionScope, updates: Partial<LocalState>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		let changedSharedState = false
		// Update cache immediately for all keys
		Object.entries(updates).forEach(([key, value]) => {
			if (this.holdsOwnWorkspaceState(scope, key)) {
				scope.workspaceToggles[key as keyof LocalState] = value
				return
			}
			this.workspaceStateCache[key as keyof LocalState] = value
			this.pendingWorkspaceState.add(key as LocalStateKey)
			changedSharedState = true
		})

		// Schedule debounced persistence
		if (changedSharedState) {
			this.scheduleDebouncedPersistence()
		}
	}

	private readWorkspaceState<K extends keyof LocalState>(scope: SessionScope, key: K): LocalState[K] {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		if (this.holdsOwnWorkspaceState(scope, key)) {
			// A toggle map that was never written is empty, which means every file is enabled
			return (scope.workspaceToggles[key] ?? {}) as LocalState[K]
		}
		return this.workspaceStateCache[key]
	}

	/**
	 * Set a session-scoped override for a settings key.
	 * Session overrides are in-memory only and are NEVER persisted to disk.
	 * They take precedence after remote config but before task-specific and global settings.
	 *
	 * Use this for CLI flags like --yolo that should apply for the current
	 * process lifetime only, without modifying the user's saved settings.
	 */
	setSessionOverride<K extends keyof Settings>(key: K, value: Settings[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		this.sessionOverrideCache[key] = value
	}

	/**
	 * Set method for remote config field - updates cache immediately (no persistence)
	 * Remote config is read-only from the extension's perspective and only stored in memory
	 */
	setRemoteConfigField<K extends keyof RemoteConfigFields>(key: K, value: RemoteConfigFields[K]): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Update cache immediately for instant access (no persistence needed)
		this.remoteConfigCache[key] = value
	}

	/**
	 * Get method for remote config settings - returns cache immediately (no persistence)
	 * Remote config is read-only from the extension's perspective and only stored in memory
	 */
	getRemoteConfigSettings(): Partial<RemoteConfigFields> {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		return this.remoteConfigCache
	}

	/**
	 * Clear remote config cache
	 * Used when switching organizations or when remote config is no longer applicable
	 */
	clearRemoteConfig(): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		this.remoteConfigCache = {} as GlobalStateAndSettings
	}

	/**
	 * Atomically replace the entire remote config cache.
	 * Use this instead of clearRemoteConfig() + setRemoteConfigField() loops
	 * to avoid a window where the cache is empty and concurrent readers get stale data.
	 */
	replaceRemoteConfig(newCache: Partial<RemoteConfigFields>): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		this.remoteConfigCache = { ...newCache }
	}

	/**
	 * Set models cache for a specific provider (in-memory only, not persisted)
	 */
	setModelsCache(
		provider:
			| "cline"
			| "openRouter"
			| "groq"
			| "baseten"
			| "huggingFace"
			| "requesty"
			| "huaweiCloudMaas"
			| "hicap"
			| "aihubmix"
			| "liteLlm"
			| "vercel",
		models: Record<string, ModelInfo>,
	): void {
		const cacheKey = `${provider}Models` as keyof typeof this.modelInfoCache
		this.modelInfoCache[cacheKey] = { data: models, timestamp: Date.now() }
	}

	getModelsCache(
		provider:
			| "cline"
			| "openRouter"
			| "groq"
			| "baseten"
			| "huggingFace"
			| "requesty"
			| "huaweiCloudMaas"
			| "hicap"
			| "aihubmix"
			| "liteLlm"
			| "vercel",
	): Record<string, ModelInfo> | null {
		const cacheKey = `${provider}Models` as keyof typeof this.modelInfoCache
		const cached = this.modelInfoCache[cacheKey]

		if (!cached) {
			return null
		}

		// Check if cache has expired
		if (Date.now() - cached.timestamp > this.MODEL_CACHE_TTL_MS) {
			this.modelInfoCache[cacheKey] = null
			return null
		}

		return cached.data
	}

	/**
	 * Get model info by provider and model ID (from in-memory cache)
	 */
	getModelInfo(
		provider:
			| "openRouter"
			| "groq"
			| "baseten"
			| "huggingFace"
			| "requesty"
			| "huaweiCloudMaas"
			| "hicap"
			| "aihubmix"
			| "liteLlm",
		modelId: string,
	): ModelInfo | undefined {
		const cacheKey = `${provider}Models` as keyof typeof this.modelInfoCache
		const cached = this.modelInfoCache[cacheKey]

		if (!cached) {
			return undefined
		}

		// Check if cache has expired
		if (Date.now() - cached.timestamp > this.MODEL_CACHE_TTL_MS) {
			this.modelInfoCache[cacheKey] = null
			return undefined
		}

		return cached.data[modelId]
	}

	/**
	 * Initialize chokidar watcher for the taskHistory.json file
	 * Updates in-memory cache on external changes without writing back to disk.
	 */
	private async setupTaskHistoryWatcher(): Promise<void> {
		try {
			const historyFile = await getTaskHistoryStateFilePath()

			// Close any existing watcher before creating a new one
			if (this.taskHistoryWatcher) {
				await this.taskHistoryWatcher.close()
				this.taskHistoryWatcher = null
			}

			this.taskHistoryWatcher = chokidar.watch(historyFile, {
				persistent: true,
				ignoreInitial: true,
				atomic: true,
				awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
			})

			const syncTaskHistoryFromDisk = async () => {
				try {
					await this.loadTaskHistoryChanges()
				} catch (err) {
					Logger.error("[StateManager] Failed to reload task history on change:", err)
				}
			}

			this.taskHistoryWatcher
				.on("add", () => syncTaskHistoryFromDisk())
				.on("change", () => syncTaskHistoryFromDisk())
				.on("unlink", () => syncTaskHistoryFromDisk())
				.on("error", (error) => Logger.error("[StateManager] TaskHistory watcher error:", error))
		} catch (err) {
			Logger.error("[StateManager] Failed to set up taskHistory watcher:", err)
		}
	}

	private enqueueTaskHistoryWork<T>(work: () => Promise<T>): Promise<T> {
		const result = this.taskHistoryQueue.then(work)
		this.taskHistoryQueue = result.then(
			() => undefined,
			() => undefined,
		)
		return result
	}

	/**
	 * Take over what other windows changed in the task history file, keeping changes made here that
	 * are not saved yet.
	 */
	private async loadTaskHistoryChanges(): Promise<void> {
		const changed = await this.enqueueTaskHistoryWork(async () => {
			if (!this.isInitialized) {
				return false
			}
			const onDisk = await peekTaskHistoryState()
			if (!onDisk) {
				// Keep what is in memory. The next save replaces the unreadable file with it.
				Logger.warn("[StateManager] The task history file cannot be parsed, keeping the history in memory")
				return false
			}
			const cached = this.globalStateCache["taskHistory"] ?? []
			const merged = applyTaskHistoryChanges(onDisk, diffTaskHistory(this.syncedTaskHistory, cached))
			this.syncedTaskHistory = snapshotTaskHistory(onDisk)
			if (JSON.stringify(merged) === JSON.stringify(cached)) {
				return false
			}
			this.globalStateCache["taskHistory"] = merged
			return true
		})
		// Outside the queue, so a listener can save task history itself
		if (changed) {
			await this.notifyExternalChange()
		}
	}

	/**
	 * Save the task history changes made here, on top of whatever the file contains now.
	 */
	private async persistTaskHistory(): Promise<void> {
		const changed = await this.enqueueTaskHistoryWork(async () => {
			let cachedAtWrite: TaskHistorySnapshot = new Map()
			let written: HistoryItem[] = []
			let writtenSnapshot: TaskHistorySnapshot = new Map()
			await updateTaskHistoryState((onDisk) => {
				const cached = this.globalStateCache["taskHistory"] ?? []
				cachedAtWrite = snapshotTaskHistory(cached)
				// An unreadable file has nothing to merge with, so it is replaced by what is in memory
				written = onDisk ? applyTaskHistoryChanges(onDisk, diffTaskHistory(this.syncedTaskHistory, cached)) : [...cached]
				writtenSnapshot = snapshotTaskHistory(written)
				return written
			})
			this.syncedTaskHistory = writtenSnapshot
			// The history can have changed again during the write
			const cached = this.globalStateCache["taskHistory"] ?? []
			const merged = applyTaskHistoryChanges(written, diffTaskHistory(cachedAtWrite, cached))
			const tookOverChanges = JSON.stringify(merged) !== JSON.stringify(cached)
			this.globalStateCache["taskHistory"] = merged
			return tookOverChanges
		})
		if (changed) {
			await this.notifyExternalChange()
		}
	}

	/**
	 * Initialize chokidar watcher for the project profile file
	 * (<workspace>/.evercline/project.json). Updates in-memory cache on changes.
	 */
	private setupProjectProfileWatcher(): void {
		try {
			const workspacePath = this.storage.workspacePath
			if (!workspacePath) {
				return
			}
			const profilePath = getProjectProfilePath(workspacePath)

			// Close any existing watchers before creating new ones
			if (this.projectProfileWatcher) {
				this.projectProfileWatcher.close()
				this.projectProfileWatcher = null
			}
			if (this.gitHeadWatcher) {
				this.gitHeadWatcher.close()
				this.gitHeadWatcher = null
			}

			this.projectProfileWatcher = chokidar.watch(profilePath, {
				persistent: true,
				ignoreInitial: true,
				atomic: true,
				awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
			})

			const syncProjectProfileFromDisk = async () => {
				// Tag each reload so a slow read can't clobber the result of a
				// newer event (e.g. stale "change" completing after "unlink").
				const generation = ++this.projectProfileLoadGeneration
				try {
					const profile = await loadProjectProfile(workspacePath)
					if (generation !== this.projectProfileLoadGeneration) {
						return
					}
					const changed = JSON.stringify(profile) !== JSON.stringify(this.projectProfileCache)
					this.projectProfileCache = profile
					if (changed) {
						await this.notifyExternalChange()
					}
				} catch (err) {
					Logger.error("[StateManager] Failed to reload project profile on change:", err)
				}
			}

			this.projectProfileWatcher
				.on("add", () => syncProjectProfileFromDisk())
				.on("change", () => syncProjectProfileFromDisk())
				.on("unlink", async () => {
					this.projectProfileLoadGeneration++
					this.projectProfileCache = undefined
					await this.notifyExternalChange()
				})
				// Reconcile once the initial scan completes: catches edits made
				// between the initial loadProjectProfile() and watcher readiness.
				.on("ready", () => syncProjectProfileFromDisk())
				.on("error", (error) => Logger.error("[StateManager] ProjectProfile watcher error:", error))

			// Watch the workspace's git HEAD (worktree-aware) so dynamic profile
			// tokens such as ${git.branch} re-resolve when the user switches
			// branches mid-session. The sync is a no-op when nothing changed.
			getGitHeadPath(workspacePath)
				.then((gitHeadPath) => {
					if (!gitHeadPath || this.gitHeadWatcher) {
						return
					}
					this.gitHeadWatcher = chokidar.watch(gitHeadPath, {
						persistent: true,
						ignoreInitial: true,
						atomic: true,
						awaitWriteFinish: { stabilityThreshold: 300, pollInterval: 100 },
					})
					this.gitHeadWatcher
						.on("add", () => syncProjectProfileFromDisk())
						.on("change", () => syncProjectProfileFromDisk())
						.on("error", (error) => Logger.error("[StateManager] Git HEAD watcher error:", error))
				})
				.catch((err) => Logger.error("[StateManager] Failed to set up git HEAD watcher:", err))
		} catch (err) {
			Logger.error("[StateManager] Failed to set up project profile watcher:", err)
		}
	}

	/**
	 * Get the per-project profile loaded from <workspace>/.evercline/project.json, if any.
	 */
	getProjectProfile(): ProjectProfile | undefined {
		return this.projectProfileCache
	}

	/**
	 * Convenience method for getting API configuration
	 * Ensures cache is initialized if not already done
	 */
	getApiConfiguration(): ApiConfiguration {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Construct API configuration from cached component keys
		return this.constructApiConfigurationFromCache(this.rootScope)
	}

	/**
	 * Convenience method for setting API configuration
	 * Automatically categorizes keys based on STATE_DEFINITION and SecretKeys
	 */
	setApiConfiguration(apiConfiguration: ApiConfiguration): void {
		this.writeApiConfiguration(this.rootScope, apiConfiguration)
	}

	/**
	 * Apply an API configuration for a session.
	 * Secrets are always shared. Settings go to global state, except in an isolated session,
	 * where only the values that differ from what the session would inherit are kept as overrides.
	 */
	private writeApiConfiguration(scope: SessionScope, apiConfiguration: ApiConfiguration): void {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}

		// Automatically categorize the API configuration keys
		const { settingsUpdates, secretsUpdates } = Object.entries(apiConfiguration).reduce(
			(acc, [key, value]) => {
				if (key === undefined || value === undefined) {
					return acc // Skip undefined values
				}

				if (isSecretKey(key)) {
					// This is a secret key
					acc.secretsUpdates[key as keyof Secrets] = value as any
				} else if (isSettingsKey(key)) {
					if (scope.isolated) {
						// Full settings payloads echo inherited values too; matching the inherited
						// value means "no override", which also undoes an earlier one.
						const settingsKey = key as keyof Settings
						if (!scope.ownsModelSettings && isDeepStrictEqual(value, this.readBaseSetting(scope, settingsKey))) {
							delete scope.overrides[settingsKey]
						} else {
							Object.assign(scope.overrides, { [settingsKey]: value })
						}
						return acc
					}
					// Full settings payloads echo the effective profile, including cloned objects.
					// A different value is a change to the underlying global preference.
					const pinned = this.getProjectProfileSetting(key)
					if (pinned !== undefined && isDeepStrictEqual(value, pinned)) {
						return acc
					}
					acc.settingsUpdates[key as keyof Settings] = value as any
				}

				return acc
			},
			{ settingsUpdates: {} as Partial<Settings>, secretsUpdates: {} as Partial<Secrets> },
		)

		// Batch update settings (stored in global state)
		if (Object.keys(settingsUpdates).length > 0) {
			// Read what every session resolves before either cache changes. The remote write
			// comes first, so tracking only the global write would see the new value both times.
			const announceChange = this.trackSharedSettingsChange(settingsUpdates, true)
			this.setRemoteConfigState(settingsUpdates)
			this.setGlobalStateBatch(settingsUpdates)
			announceChange()
		}

		// Batch update secrets
		if (Object.keys(secretsUpdates).length > 0) {
			this.setSecretsBatch(secretsUpdates)
		}
	}

	/**
	 * Get method for global settings keys - reads from in-memory cache
	 * Precedence: remote config > session scope override > project profile > process override > task settings > global settings
	 */
	getGlobalSettingsKey<K extends keyof Settings>(key: K): Settings[K] {
		return this.readSetting(this.rootScope, key)
	}

	/**
	 * Get method for global state keys - reads from in-memory cache
	 */
	getGlobalStateKey<K extends keyof GlobalState>(key: K): GlobalState[K] {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		if (this.remoteConfigCache[key] !== undefined) {
			return this.remoteConfigCache[key] as GlobalState[K]
		}
		return this.globalStateCache[key]
	}

	/**
	 * Get method for secret keys - reads from in-memory cache
	 */
	getSecretKey<K extends keyof Secrets>(key: K): Secrets[K] {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		return this.secretsCache[key]
	}

	/**
	 * Get method for workspace state keys - reads from in-memory cache
	 */
	getWorkspaceStateKey<K extends keyof LocalState>(key: K): LocalState[K] {
		return this.readWorkspaceState(this.rootScope, key)
	}

	/**
	 * Reinitialize the state manager by clearing all state and reloading from disk
	 * Used for error recovery when write operations fail
	 */
	async reInitialize(currentTaskId?: string): Promise<void> {
		if (this.persistenceTimeout) {
			await this.persistPendingState()
		}
		// Clear all cached data and pending state
		await this.dispose()

		// Reinitialize from the same storage context
		await StateManager.initialize(this.storage)

		// If there's an active task, reload its settings
		if (currentTaskId) {
			await this.loadTaskSettings(currentTaskId)
		}

		// Sessions keep their task across disposal, but dispose() drops every cached task setting.
		// Reload each distinct task a session still has open, so it does not fall back to global settings.
		const reloadedTaskIds = new Set<string>(currentTaskId ? [currentTaskId] : [])
		for (const scope of this.sessionScopes.values()) {
			if (scope.taskId && !reloadedTaskIds.has(scope.taskId)) {
				reloadedTaskIds.add(scope.taskId)
				await this.loadTaskSettingsInto(scope, scope.taskId)
			}
		}
	}

	/**
	 * Dispose of the state manager
	 */
	async dispose(): Promise<void> {
		if (this.persistenceTimeout) {
			clearTimeout(this.persistenceTimeout)
			this.persistenceTimeout = null
		}
		if (this.sharedSettingsChangeTimeout) {
			clearTimeout(this.sharedSettingsChangeTimeout)
			this.sharedSettingsChangeTimeout = null
		}
		this.pendingSharedSettingsChange = null
		// Close file watchers if active
		if (this.taskHistoryWatcher) {
			await this.taskHistoryWatcher.close()
			this.taskHistoryWatcher = null
		}
		if (this.projectProfileWatcher) {
			await this.projectProfileWatcher.close()
			this.projectProfileWatcher = null
		}
		if (this.gitHeadWatcher) {
			await this.gitHeadWatcher.close()
			this.gitHeadWatcher = null
		}
		if (this.agentConfigLoader) {
			await this.agentConfigLoader.dispose()
			this.agentConfigLoader = undefined
		}
		// A write that has started finishes against the cache it belongs to
		await this.taskHistoryQueue

		this.syncedTaskHistory = new Map()
		this.pendingGlobalState.clear()
		this.pendingSecrets.clear()
		this.pendingWorkspaceState.clear()
		this.pendingTaskState.clear()

		this.globalStateCache = {} as GlobalStateAndSettings
		this.secretsCache = {} as Secrets
		this.workspaceStateCache = {} as LocalState
		// Session scopes and their overrides outlive a re-initialize; only cached task settings are dropped.
		this.taskSettingsCache.clear()
		this.rootScope.taskId = undefined
		this.remoteConfigCache = {} as GlobalStateAndSettings
		this.sessionOverrideCache = {}
		this.projectProfileCache = undefined

		this.isInitialized = false
	}

	/**
	 * Private method to persist all pending state changes
	 * Returns early if nothing is pending
	 */
	private async persistPendingState(): Promise<void> {
		// Early return if nothing to persist
		if (
			this.pendingGlobalState.size === 0 &&
			this.pendingSecrets.size === 0 &&
			this.pendingWorkspaceState.size === 0 &&
			this.pendingTaskState.size === 0
		) {
			return
		}

		// Execute all persistence operations in parallel
		await Promise.all([
			this.persistGlobalStateBatch(this.pendingGlobalState),
			this.persistSecretsBatch(this.pendingSecrets),
			this.persistWorkspaceStateBatch(this.pendingWorkspaceState),
			this.persistTaskStateBatch(this.pendingTaskState),
		])

		// Clear pending sets after successful persistence
		this.pendingGlobalState.clear()
		this.pendingSecrets.clear()
		this.pendingWorkspaceState.clear()
		this.pendingTaskState.clear()

		// A history change made during the write was marked as pending before the marks were cleared
		if (
			this.isInitialized &&
			hasTaskHistoryChanges(diffTaskHistory(this.syncedTaskHistory, this.globalStateCache["taskHistory"] ?? []))
		) {
			this.pendingGlobalState.add("taskHistory")
			this.scheduleDebouncedPersistence()
		}
	}

	/**
	 * Flush all pending state changes immediately to disk
	 * Bypasses the debounced persistence and forces immediate writes
	 */
	public async flushPendingState(): Promise<void> {
		// Cancel any pending timeout
		if (this.persistenceTimeout) {
			clearTimeout(this.persistenceTimeout)
			this.persistenceTimeout = null
		}

		// Execute persistence immediately
		await this.persistPendingState()
	}

	/**
	 * Schedule debounced persistence - simple timeout-based persistence
	 */
	private scheduleDebouncedPersistence(): void {
		// Clear existing timeout if one is pending
		if (this.persistenceTimeout) {
			clearTimeout(this.persistenceTimeout)
		}

		// Schedule a new timeout to persist pending changes
		const timeout = setTimeout(async () => {
			// A newer timer can be scheduled while this one is saving; it has to stay cancellable
			const clearOwnTimeout = () => {
				if (this.persistenceTimeout === timeout) {
					this.persistenceTimeout = null
				}
			}
			try {
				await this.persistPendingState()
				clearOwnTimeout()
			} catch (error) {
				Logger.error("[StateManager] Failed to persist pending changes:", error)
				clearOwnTimeout()

				// Notify persistence error listeners for error recovery
				this.notifyPersistenceError({ error: error })
			}
		}, this.PERSISTENCE_DELAY_MS)
		this.persistenceTimeout = timeout
	}

	/**
	 * Persist global state keys to the file-backed store.
	 * Uses setBatch for efficiency (single disk write).
	 */
	private async persistGlobalStateBatch(keys: Set<GlobalStateAndSettingsKey>): Promise<void> {
		// Separate taskHistory (goes to its own file) from regular global state
		const regularEntries: Record<string, any> = {}

		for (const key of keys) {
			if (key === "taskHistory") {
				// Route task history persistence to its own file
				await this.persistTaskHistory()
			} else {
				regularEntries[key] = this.globalStateCache[key]
			}
		}

		// Batch write all regular keys in a single disk operation
		if (Object.keys(regularEntries).length > 0) {
			this.storage.globalStateBackingStore.setBatch(regularEntries)
		}
	}

	/**
	 * Private method to batch persist task state keys with a single write operation
	 */
	private async persistTaskStateBatch(pendingTaskStates: Map<string, Set<SettingsKey>>): Promise<void> {
		if (pendingTaskStates.size === 0) {
			return
		}
		// Persist each task's settings
		await Promise.all(
			Array.from(pendingTaskStates.entries()).map(([taskId, keys]) => {
				if (keys.size === 0) {
					return Promise.resolve()
				}
				const settingsToWrite: Record<string, any> = {}
				for (const key of keys) {
					const value = this.taskSettingsCache.get(taskId)?.[key]
					if (value !== undefined) {
						settingsToWrite[key] = value
					}
				}
				return writeTaskSettingsToStorage(taskId, settingsToWrite)
			}),
		)
	}

	/**
	 * Persist secrets to the file-backed store.
	 * Uses setBatch for efficiency (single disk write).
	 */
	private async persistSecretsBatch(keys: Set<SecretKey>): Promise<void> {
		const entries: Record<string, string | undefined> = {}
		for (const key of keys) {
			const value = this.secretsCache[key]
			entries[key] = value || undefined // Convert empty strings to undefined (delete)
		}
		this.storage.secrets.setBatch(entries)
	}

	/**
	 * Persist workspace state to the file-backed store.
	 * Uses setBatch for efficiency (single disk write).
	 */
	private async persistWorkspaceStateBatch(keys: Set<LocalStateKey>): Promise<void> {
		const entries: Record<string, any> = {}
		for (const key of keys) {
			entries[key] = this.workspaceStateCache[key]
		}
		this.storage.workspaceState.setBatch(entries)
	}

	/**
	 * Private method to populate cache with all extension state without triggering persistence
	 * Used during initialization
	 */
	private populateCache(globalState: GlobalState, secrets: Secrets, workspaceState: LocalState): void {
		Object.assign(this.globalStateCache, globalState)
		this.syncedTaskHistory = snapshotTaskHistory(globalState.taskHistory ?? [])
		Object.assign(this.secretsCache, secrets)
		Object.assign(this.workspaceStateCache, workspaceState)
	}

	/**
	 * Resolve a setting for a session.
	 * Precedence: remote config > session scope override > project profile > process override > task settings > global settings
	 */
	private readSetting<K extends keyof Settings>(scope: SessionScope, key: K): Settings[K] {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		const remoteValue = this.remoteConfigCache[key]
		if (remoteValue !== undefined) {
			return remoteValue as Settings[K]
		}
		const scopeValue = scope.overrides[key]
		if (scopeValue !== undefined) {
			return scopeValue as Settings[K]
		}
		if (scope.ownsModelSettings && MODEL_SETTINGS_KEYS.has(key)) {
			// The session's copy is all it resolves: a model setting it does not hold is unset
			return undefined as Settings[K]
		}
		return this.readBaseSetting(scope, key)
	}

	/**
	 * The value a session inherits when it has no override of its own.
	 * Precedence: project profile > process override > task settings > global settings
	 */
	private readBaseSetting<K extends keyof Settings>(scope: SessionScope, key: K): Settings[K] {
		const profileValue = this.getProjectProfileSetting(key)
		if (profileValue !== undefined) {
			return profileValue
		}
		const processValue = this.sessionOverrideCache[key]
		if (processValue !== undefined) {
			return processValue as Settings[K]
		}
		const taskValue = scope.taskId ? this.taskSettingsCache.get(scope.taskId)?.[key] : undefined
		if (taskValue !== undefined) {
			return taskValue as Settings[K]
		}
		return this.globalStateCache[key]
	}

	/**
	 * Helper to read a settings key from the project profile's model overrides.
	 * Only ApiHandlerOptionSettings keys can be present (enforced at load time).
	 */
	private getProjectProfileSetting<K extends keyof Settings>(key: K): Settings[K] | undefined {
		const model = this.projectProfileCache?.model as Partial<Settings> | undefined
		return model?.[key]
	}

	/**
	 * Helper to get a secret value
	 */
	private getSecret<K extends keyof Secrets>(key: K): Secrets[K] {
		return this.secretsCache[key]
	}

	/**
	 * Construct API configuration from cached component keys
	 */
	private constructApiConfigurationFromCache(scope: SessionScope): ApiConfiguration {
		// Build secrets object
		const secrets = Object.fromEntries(SecretKeys.map((key) => [key, this.getSecret(key)])) as Secrets

		// Preserve legacy fallback behavior for LiteLLM API key:
		// if a remoteLiteLlmApiKey is set (via remote config), it should
		// take precedence over the local liteLlmApiKey.
		const remoteLiteLlmApiKey = this.secretsCache["remoteLiteLlmApiKey"]
		if (remoteLiteLlmApiKey !== undefined && remoteLiteLlmApiKey !== null && remoteLiteLlmApiKey !== "") {
			secrets.liteLlmApiKey = remoteLiteLlmApiKey
		}

		// Build API handler settings object with task override support
		const settings = Object.fromEntries(ApiHandlerSettingsKeys.map((key) => [key, this.readSetting(scope, key)]))

		return {
			...secrets,
			...settings,
			// Project identity for per-project usage attribution (e.g. Bedrock requestMetadata)
			projectId: this.projectProfileCache?.projectId,
			projectMeta: this.projectProfileCache?.meta,
			// A session with its own working directory (see SessionScopeOptions.cwd)
			...(scope.cwd ? { cwd: scope.cwd } : {}),
		} satisfies ApiConfiguration
	}

	/**
	 * Get all global state entries (for debugging/inspection)
	 */
	public getAllGlobalStateEntries(): Record<string, unknown> {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		return { ...this.globalStateCache }
	}

	/**
	 * Get all workspace state entries (for debugging/inspection)
	 */
	public getAllWorkspaceStateEntries(): Record<string, unknown> {
		if (!this.isInitialized) {
			throw new Error(STATE_MANAGER_NOT_INITIALIZED)
		}
		return { ...this.workspaceStateCache }
	}
}
