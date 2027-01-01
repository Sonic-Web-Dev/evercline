import { strict as assert } from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import * as clineRules from "@core/context/instructions/user-instructions/cline-rules"
import * as externalRules from "@core/context/instructions/user-instructions/external-rules"
import * as ruleHelpers from "@core/context/instructions/user-instructions/rule-helpers"
import * as workflows from "@core/context/instructions/user-instructions/workflows"
import CheckpointTracker from "@integrations/checkpoints/CheckpointTracker"
import * as openFileIntegration from "@integrations/misc/open-file"
import * as fileSearch from "@services/search/file-search"
import type { ApiConfiguration } from "@shared/api"
import { EmptyRequest, StringRequest } from "@shared/proto/cline/common"
import { FileSearchRequest, RelativePathsRequest, RuleFileRequest } from "@shared/proto/cline/file"
import { GetTaskHistoryRequest } from "@shared/proto/cline/task"
import {
	CheckoutBranchRequest,
	CreateWorktreeIncludeRequest,
	CreateWorktreeRequest,
	DeleteWorktreeRequest,
	MergeWorktreeRequest,
} from "@shared/proto/cline/worktree"
import { ClineDefaultTool } from "@shared/tools"
import * as fsInfo from "@utils/fs-info"
import * as git from "@utils/git"
import * as gitWorktree from "@utils/git-worktree"
import * as pathUtils from "@utils/path"
import chokidar from "chokidar"
import { afterEach, beforeEach, describe, it } from "mocha"
import { simpleGit } from "simple-git"
import sinon from "sinon"
import { URI } from "vscode-uri"
import { ClineEnv } from "@/config"
import { buildApiHandler } from "@/core/api"
import { FileContextTracker } from "@/core/context/context-tracking/FileContextTracker"
import * as mentions from "@/core/mentions"
import * as disk from "@/core/storage/disk"
import * as remoteConfigFetch from "@/core/storage/remote-config/fetch"
import { StateManager } from "@/core/storage/StateManager"
import * as taskModule from "@/core/task"
import { MessageStateHandler } from "@/core/task/message-state"
import * as taskLock from "@/core/task/TaskLockUtils"
import { TaskState } from "@/core/task/TaskState"
import { AutoApprove } from "@/core/task/tools/autoApprove"
import { ApplyPatchHandler } from "@/core/task/tools/handlers/ApplyPatchHandler"
import { ListCodeDefinitionNamesToolHandler } from "@/core/task/tools/handlers/ListCodeDefinitionNamesToolHandler"
import { ListFilesToolHandler } from "@/core/task/tools/handlers/ListFilesToolHandler"
import { ReadFileToolHandler } from "@/core/task/tools/handlers/ReadFileToolHandler"
import { SearchFilesToolHandler } from "@/core/task/tools/handlers/SearchFilesToolHandler"
import { WriteToFileToolHandler } from "@/core/task/tools/handlers/WriteToFileToolHandler"
import type { ToolValidator } from "@/core/task/tools/ToolValidator"
import type { StronglyTypedUIHelpers } from "@/core/task/tools/types/UIHelpers"
import { HostProvider } from "@/hosts/host-provider"
import { TaskCheckpointManager } from "@/integrations/checkpoints"
import * as claudeCodeRun from "@/integrations/claude-code/run"
import { singleFileDiagnosticsToProblemsString } from "@/integrations/diagnostics"
import { FileEditProvider } from "@/integrations/editor/FileEditProvider"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { ClineAccountService } from "@/services/account/ClineAccountService"
import { BannerService } from "@/services/banner/BannerService"
import * as telemetry from "@/services/telemetry"
import type { ClineExtensionContext } from "@/shared/cline"
import type { ClineMessage } from "@/shared/ExtensionMessage"
import type { HistoryItem } from "@/shared/HistoryItem"
import { PatchActionType } from "@/shared/Patch"
import { CommandContext, type Diagnostic, DiagnosticSeverity } from "@/shared/proto/index.cline"
import { Logger } from "@/shared/services/Logger"
import type { StorageContext } from "@/shared/storage/storage-context"
import { parseTabRestoreState, TAB_RESTORE_STATE_VERSION } from "@/shared/TabRestoreState"
import { addToCline } from "../commands/addToCline"
import { explainWithCline } from "../commands/explainWithCline"
import { fixWithCline } from "../commands/fixWithCline"
import { improveWithCline } from "../commands/improveWithCline"
import { createRuleFile } from "../file/createRuleFile"
import { getRelativePaths } from "../file/getRelativePaths"
import { ifFileExistsRelativePath } from "../file/ifFileExistsRelativePath"
import { openFileRelativePath } from "../file/openFileRelativePath"
import { openMention } from "../file/openMention"
import { refreshRules } from "../file/refreshRules"
import { searchCommits } from "../file/searchCommits"
import { searchFiles } from "../file/searchFiles"
import { Controller } from "../index"
import { getSessionCwd } from "../session-cwd"
import { getTaskHistory } from "../task/getTaskHistory"
import * as addToInput from "../ui/subscribeToAddToInput"
import { checkoutBranch } from "../worktree/checkoutBranch"
import { createWorktree } from "../worktree/createWorktree"
import { createWorktreeInclude } from "../worktree/createWorktreeInclude"
import { deleteWorktree } from "../worktree/deleteWorktree"
import { getAvailableBranches } from "../worktree/getAvailableBranches"
import { getWorktreeDefaults } from "../worktree/getWorktreeDefaults"
import { getWorktreeIncludeStatus } from "../worktree/getWorktreeIncludeStatus"
import { listWorktrees } from "../worktree/listWorktrees"
import { mergeWorktree } from "../worktree/mergeWorktree"

const managers: StateManager[] = []
const temporaryDirs: string[] = []

// A real folder, so path resolution and file access are exercised for real
async function makeDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "evercline-session-cwd-")))
	temporaryDirs.push(dir)
	return dir
}

// A real git repository with one commit on main, plus any other branches asked for
async function makeRepo(...branches: string[]): Promise<string> {
	const dir = await makeDir()
	const repo = simpleGit(dir)
	await repo.init()
	await repo.raw(["symbolic-ref", "HEAD", "refs/heads/main"])
	await repo.addConfig("user.name", "Test")
	await repo.addConfig("user.email", "test@example.com")
	await repo.addConfig("commit.gpgsign", "false")
	await fs.writeFile(path.join(dir, "a.txt"), "one")
	await repo.add(".")
	await repo.commit("first")
	for (const branch of branches) {
		await repo.branch([branch])
	}
	return dir
}

// Tests that run git get more time than the default
const GIT_TEST_TIMEOUT_MS = 20_000

// A state manager that is ready to accept writes, with all disk access stubbed out
function installStateManager(): StateManager {
	const manager = Reflect.construct(StateManager, [
		{
			globalStateBackingStore: { setBatch: sinon.spy() },
			secrets: { setBatch: sinon.spy() },
			workspaceState: { setBatch: sinon.spy() },
		} as unknown as StorageContext,
	]) as StateManager
	Object.assign(manager, { isInitialized: true, globalStateCache: { taskHistory: [] } })
	sinon.stub(disk, "updateTaskHistoryState").callsFake(async (update) => void update([]))
	sinon.stub(disk, "writeTaskSettingsToStorage").resolves()
	sinon.stub(disk, "readTaskSettingsFromStorage").resolves({} as any)
	sinon.stub(StateManager, "get").returns(manager)
	sinon.stub(BannerService, "get").returns({
		addSession: () => () => undefined,
		getActiveBanners: () => [],
		getWelcomeBanners: () => [],
	} as unknown as BannerService)
	sinon.stub(ClineAccountService, "getInstance").returns({} as ClineAccountService)
	sinon.stub(ClineEnv, "config").returns({ environment: "production" } as ReturnType<typeof ClineEnv.config>)
	sinon.stub(openAiCodexOAuthManager, "isAuthenticated").resolves(false)
	managers.push(manager)
	return manager
}

// An editor tab session, optionally opened on a folder of its own
function createTabController(sessionId: string, cwd?: string): Controller {
	const owner = { authService: {}, ocaAuthService: {}, mcpHub: {} } as unknown as Controller
	return new Controller({} as ClineExtensionContext, { sessionId, kind: "tab", sharedServicesOwner: owner, cwd })
}

// The window's workspace folders as the host reports them (none means no folder is open)
function stubWorkspaceFolder(...folders: string[]) {
	sinon.stub(HostProvider, "workspace").get(() => ({
		// A fresh list each time: callers take the first folder off the list they are given
		getWorkspacePaths: async () => ({ paths: [...folders] }),
		saveOpenDocumentIfDirty: async () => ({}),
		getDiagnostics: async () => ({ fileDiagnostics: [] }),
	}))
}

// Telemetry calls made by the code under test go nowhere
function stubTelemetry() {
	sinon.stub(telemetry, "telemetryService").value({
		captureButtonClick: () => undefined,
		captureMentionSearchResults: () => undefined,
		captureMentionFailed: () => undefined,
		captureWorktreeCreated: () => undefined,
		captureWorktreeMergeAttempted: () => undefined,
	} as unknown as typeof telemetry.telemetryService)
}

const errorOnLineThree = {
	severity: DiagnosticSeverity.DIAGNOSTIC_ERROR,
	message: "boom",
	range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
} as Diagnostic

describe("A session with its own working directory", () => {
	beforeEach(() => {
		// A workspace lookup that reaches the host would mean the session's directory was ignored
		sinon.stub(pathUtils, "getWorkspacePath").resolves("/window-workspace")
	})

	afterEach(async () => {
		// Disposal cancels the debounced persistence timer so it cannot fire after the test
		for (const manager of managers.splice(0)) {
			await manager.dispose()
		}
		sinon.restore()
		for (const dir of temporaryDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	describe("controller", () => {
		it("reports the folder and saves it with the tab's restore data", async () => {
			installStateManager()
			const dir = await makeDir()
			const tab = createTabController("tab-1", dir)

			assert.equal(tab.getSessionCwd(), dir)
			assert.equal(getSessionCwd(tab), dir)

			const saved = (await tab.getStateToPostToWebview()).tabRestoreState
			assert.deepEqual(saved, {
				version: TAB_RESTORE_STATE_VERSION,
				sessionId: "tab-1",
				taskId: undefined,
				overrides: {},
				modelSettingsComplete: true,
				cwd: dir,
			})
			assert.equal(parseTabRestoreState(JSON.parse(JSON.stringify(saved)))?.cwd, dir)
		})

		it("has no folder of its own unless it was opened on one", async () => {
			installStateManager()
			const tab = createTabController("tab-1")

			assert.equal(tab.getSessionCwd(), undefined)
			assert.deepEqual((await tab.getStateToPostToWebview()).tabRestoreState, {
				version: TAB_RESTORE_STATE_VERSION,
				sessionId: "tab-1",
				taskId: undefined,
				overrides: {},
				modelSettingsComplete: true,
			})
			// Handlers are also called with partial controllers (CLI, tests)
			assert.equal(getSessionCwd({} as Controller), undefined)
			assert.equal(getSessionCwd(undefined), undefined)
		})

		it("builds its workspace from the folder and leaves the stored workspace roots alone", async () => {
			const manager = installStateManager()
			const dir = await makeDir()
			const windowRoots = [{ path: "/window-workspace", name: "window-workspace", vcs: "none" }] as any
			manager.setGlobalState("workspaceRoots", windowRoots)
			const tab = createTabController("tab-1", dir)

			const workspaceManager = await tab.ensureWorkspaceManager()

			assert.deepEqual(
				workspaceManager?.getRoots().map((root) => root.path),
				[dir],
			)
			assert.equal(workspaceManager?.getPrimaryRoot()?.path, dir)
			// Hooks and the other sessions read these, so they must still describe the window
			assert.deepEqual(manager.getGlobalStateKey("workspaceRoots"), windowRoots)
		})
	})

	describe("rule toggles", () => {
		it("keeps its own, so refreshing them does not drop the workspace's", async () => {
			const manager = installStateManager()
			const dir = await makeDir()
			const agentsFile = path.join(dir, disk.GlobalFileNames.agentsRulesFile)
			await fs.writeFile(agentsFile, "# Agents")
			const workspaceToggles = { "/window-workspace/AGENTS.md": false }
			manager.setWorkspaceState("localAgentsRulesToggles", workspaceToggles)
			const tab = createTabController("tab-1", dir)

			assert.deepEqual(tab.stateManager.getWorkspaceStateKey("localAgentsRulesToggles"), {})
			const { agentsLocalToggles } = await externalRules.refreshExternalRulesToggles(tab, dir)

			assert.deepEqual(agentsLocalToggles, { [agentsFile]: true })
			assert.deepEqual(tab.stateManager.getWorkspaceStateKey("localAgentsRulesToggles"), { [agentsFile]: true })
			assert.deepEqual(manager.getWorkspaceStateKey("localAgentsRulesToggles"), workspaceToggles)

			tab.stateManager.setWorkspaceStateBatch({ workflowToggles: { [path.join(dir, "flow.md")]: false } })
			assert.equal(manager.getWorkspaceStateKey("workflowToggles"), undefined)
		})

		it("shares the workspace's when the tab works in the workspace", async () => {
			const manager = installStateManager()
			const dir = await makeDir()
			await fs.writeFile(path.join(dir, disk.GlobalFileNames.agentsRulesFile), "# Agents")
			manager.setWorkspaceState("localAgentsRulesToggles", { "/window-workspace/AGENTS.md": false })
			const tab = createTabController("tab-1")

			assert.deepEqual(tab.stateManager.getWorkspaceStateKey("localAgentsRulesToggles"), {
				"/window-workspace/AGENTS.md": false,
			})
			// Refreshing for another directory replaces the shared toggles: this is what a tab on its
			// own folder must not do to the workspace
			await externalRules.refreshExternalRulesToggles(tab, dir)
			assert.deepEqual(Object.keys(manager.getWorkspaceStateKey("localAgentsRulesToggles")), [
				path.join(dir, disk.GlobalFileNames.agentsRulesFile),
			])
		})
	})

	describe("requests from its webview", () => {
		it("opens a chat file link in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			const openFile = sinon.stub(openFileIntegration, "openFile")

			await openFileRelativePath(createTabController("tab-1", dir), StringRequest.create({ value: "src/a.ts" }))
			sinon.assert.calledOnceWithExactly(openFile, path.resolve(dir, "src/a.ts"))

			await openFileRelativePath({} as Controller, StringRequest.create({ value: "src/a.ts" }))
			assert.equal(openFile.secondCall.args[0], path.resolve("/window-workspace", "src/a.ts"))
		})

		it("looks for a file in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			await fs.writeFile(path.join(dir, "notes.txt"), "hello")
			const request = StringRequest.create({ value: "notes.txt" })

			assert.equal((await ifFileExistsRelativePath(createTabController("tab-1", dir), request)).value, true)
			assert.equal((await ifFileExistsRelativePath({} as Controller, request)).value, false)
		})

		it("treats the folder as the current workspace in the history filter", async () => {
			const manager = installStateManager()
			const dir = await makeDir()
			const item = (id: string, cwd: string): HistoryItem => ({
				id,
				ts: Number(id),
				task: `Task ${id}`,
				tokensIn: 0,
				tokensOut: 0,
				totalCost: 0,
				cwdOnTaskInitialization: cwd,
			})
			manager.setGlobalState("taskHistory", [item("1", dir), item("2", "/window-workspace")])
			const request = GetTaskHistoryRequest.create({ currentWorkspaceOnly: true })

			const inTab = await getTaskHistory(createTabController("tab-1", dir), request)
			assert.deepEqual(
				inTab.tasks.map((task) => task.id),
				["1"],
			)
			const inWorkspaceTab = await getTaskHistory(createTabController("tab-2"), request)
			assert.deepEqual(
				inWorkspaceTab.tasks.map((task) => task.id),
				["2"],
			)
		})
	})

	describe("restore data", () => {
		const saved = (changes: Record<string, unknown>) => ({
			version: TAB_RESTORE_STATE_VERSION,
			sessionId: "tab-1",
			taskId: "1700000000000",
			overrides: { mode: "plan" },
			...changes,
		})

		it("keeps a saved folder", () => {
			assert.equal(parseTabRestoreState(saved({ cwd: "/projects/api" }))?.cwd, "/projects/api")
		})

		it("drops a folder that is not a usable path and still restores the rest", () => {
			for (const cwd of [42, "", null, ["/a"], "/a\0b", `/${"x".repeat(5000)}`]) {
				const restored = parseTabRestoreState(saved({ cwd }))
				assert.equal(restored?.taskId, "1700000000000")
				assert.deepEqual(restored?.overrides, { mode: "plan" })
				assert.equal(restored && "cwd" in restored, false, `cwd ${JSON.stringify(cwd)?.slice(0, 20)}`)
			}
		})
	})

	describe("task", () => {
		it("auto-approves reads inside the folder as local, not as external", async () => {
			const dir = await makeDir()
			stubWorkspaceFolder(await makeDir())
			const stateManager = {
				getGlobalSettingsKey: (key: string) =>
					key === "autoApprovalSettings" ? { actions: { readFiles: true, readFilesExternally: false } } : false,
				getGlobalStateKey: () => false,
			} as unknown as StateManager
			const inFolder = new AutoApprove(stateManager, dir)
			const inWorkspace = new AutoApprove(stateManager)
			const read = ClineDefaultTool.FILE_READ

			assert.equal(await inFolder.shouldAutoApproveToolWithPath(read, "src/a.ts"), true)
			assert.equal(await inFolder.shouldAutoApproveToolWithPath(read, path.join(dir, "src", "a.ts")), true)
			assert.equal(await inFolder.shouldAutoApproveToolWithPath(read, "../outside.ts"), false)
			// Without the folder, the same file is outside the workspace and needs approval
			assert.equal(await inWorkspace.shouldAutoApproveToolWithPath(read, path.join(dir, "src", "a.ts")), false)
		})

		it("edits files in the folder", async () => {
			const dir = await makeDir()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			const provider = new FileEditProvider()
			provider.setWorkingDirectory(dir)
			provider.editType = "create"

			await provider.open(path.join("made", "new.txt"))

			assert.equal((await fs.stat(path.join(dir, "made", "new.txt"))).isFile(), true)
			await assert.rejects(fs.stat(path.join(workspace, "made")), { code: "ENOENT" })
		})

		it("reports problems relative to the folder", async () => {
			const dir = await makeDir()
			const diagnostic = {
				severity: DiagnosticSeverity.DIAGNOSTIC_ERROR,
				message: "boom",
				range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } },
			} as Diagnostic

			const problems = await singleFileDiagnosticsToProblemsString(path.join(dir, "src", "a.ts"), [diagnostic], dir)

			assert.equal(problems, "src/a.ts\n- [Error] Line 3: boom")
		})

		it("watches tracked files in the folder", async () => {
			const dir = await makeDir()
			const watcher = { on: () => watcher, close: async () => undefined }
			const watch = sinon.stub(chokidar, "watch").returns(watcher as any)
			const tracker = new FileContextTracker({} as Controller, "task-1", dir)

			await tracker.setupFileWatcher("src/a.ts")

			assert.equal(watch.firstCall.args[0], path.resolve(dir, "src/a.ts"))
		})

		it("records the folder in task history", async () => {
			const dir = await makeDir()
			sinon.stub(disk, "saveClineMessages").resolves()
			sinon.stub(disk, "ensureTaskDirectoryExists").resolves(dir)
			const updateTaskHistory = sinon.stub().resolves([])
			const handler = new MessageStateHandler({
				taskId: "task-1",
				ulid: "ulid-1",
				taskState: new TaskState(),
				updateTaskHistory,
				cwd: dir,
			})
			handler.setClineMessages([{ ts: 1, type: "say", say: "task", text: "Fix the build" } as ClineMessage])

			await handler.saveClineMessagesAndUpdateHistory()

			assert.equal(updateTaskHistory.firstCall.args[0].cwdOnTaskInitialization, dir)
		})
	})

	describe("editor commands", () => {
		const selection = (filePath: string) =>
			CommandContext.create({
				filePath,
				selectedText: "const a = 1",
				language: "ts",
				diagnostics: [errorOnLineThree],
			})
		const added = (mention: string, problemsPath: string) =>
			[mention, "```", "const a = 1", "```", "Problems:", problemsPath, "- [Error] Line 3: boom"].join("\n")

		it("adds a selection to the chat with paths relative to the folder", async () => {
			installStateManager()
			stubTelemetry()
			const dir = await makeDir()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			const addToInputEvent = sinon.stub(addToInput, "sendAddToInputEvent").resolves()
			const tab = createTabController("tab-1", dir)

			await addToCline(tab, selection(path.join(dir, "src", "a.ts")))
			assert.equal(addToInputEvent.firstCall.args[0], added(`@/${path.join("src", "a.ts")}`, "src/a.ts"))
			assert.equal(addToInputEvent.firstCall.args[1], tab)

			// A session without its own folder still writes paths relative to the window's workspace
			await addToCline({} as Controller, selection(path.join(workspace, "src", "b.ts")))
			assert.equal(addToInputEvent.secondCall.args[0], added(`@/${path.join("src", "b.ts")}`, "src/b.ts"))
		})

		it("starts fix, explain and improve tasks with paths relative to the folder", async () => {
			installStateManager()
			stubTelemetry()
			const dir = await makeDir()
			const tab = createTabController("tab-1", dir)
			const initTask = sinon.stub(tab, "initTask").resolves(undefined)
			const request = selection(path.join(dir, "src", "a.ts"))
			const mention = `@/${path.join("src", "a.ts")}`

			await fixWithCline(tab, request)
			await explainWithCline(tab, request)
			await improveWithCline(tab, request)

			const prompts = initTask.getCalls().map((call) => call.args[0] ?? "")
			assert.equal(prompts.length, 3)
			assert.ok(prompts[0].startsWith(`Fix the following code in ${mention}\n`), prompts[0])
			assert.ok(prompts[0].endsWith("Problems:\nsrc/a.ts\n- [Error] Line 3: boom"), prompts[0])
			assert.ok(prompts[1].startsWith(`Explain the following code from ${mention}:\n`), prompts[1])
			assert.ok(prompts[2].startsWith(`Improve the following code from ${mention} (`), prompts[2])
		})
	})

	describe("file and rule requests from its webview", () => {
		it("turns a dropped file into a path relative to the folder", async () => {
			installStateManager()
			sinon.stub(Logger, "error")
			const dir = await makeDir()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			await fs.mkdir(path.join(dir, "src"))
			await fs.writeFile(path.join(dir, "src", "a.ts"), "")
			await fs.writeFile(path.join(workspace, "b.ts"), "")
			const dropped = [path.join(dir, "src", "a.ts"), path.join(dir, "src"), path.join(workspace, "b.ts")]
			const request = RelativePathsRequest.create({ uris: dropped.map((file) => URI.file(file).toString()) })

			// The workspace file is outside the tab's folder, so the tab drops it
			assert.deepEqual((await getRelativePaths(createTabController("tab-1", dir), request)).paths, ["/src/a.ts", "/src/"])
			assert.deepEqual((await getRelativePaths({} as Controller, request)).paths, ["/b.ts"])
		})

		it("opens a file mention in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			const openFile = sinon.stub(openFileIntegration, "openFile")

			await mentions.openMention("/notes.txt", dir)
			sinon.assert.calledOnceWithExactly(openFile, path.resolve(dir, "notes.txt"))

			const coreOpenMention = sinon.stub(mentions, "openMention").resolves()
			await openMention(createTabController("tab-1", dir), StringRequest.create({ value: "/notes.txt" }))
			sinon.assert.calledOnceWithExactly(coreOpenMention, "/notes.txt", dir)
		})

		it("searches commits in the folder's repository", async () => {
			installStateManager()
			const dir = await makeDir()
			const search = sinon.stub(git, "searchCommits").resolves([])
			const request = StringRequest.create({ value: "fix" })

			await searchCommits(createTabController("tab-1", dir), request)
			await searchCommits({} as Controller, request)

			assert.deepEqual(
				search.getCalls().map((call) => call.args),
				[
					["fix", dir],
					["fix", "/window-workspace"],
				],
			)
		})

		it("searches files in the folder", async () => {
			installStateManager()
			stubTelemetry()
			sinon.stub(fsInfo, "getFsInfo").resolves({} as any)
			const dir = await makeDir()
			const found = { items: [], source: "ripgrep" } as any
			const acrossRoots = sinon.stub(fileSearch, "searchWorkspaceFilesMultiroot").resolves(found)
			const inOneFolder = sinon.stub(fileSearch, "searchWorkspaceFiles").resolves(found)
			const request = FileSearchRequest.create({ query: "a", mentionsRequestId: "1" })

			await searchFiles(createTabController("tab-1", dir), request)
			assert.deepEqual(
				acrossRoots.firstCall.args[1].getRoots().map((root) => root.path),
				[dir],
			)

			// The search used when no workspace manager is available
			const withoutManager = { ensureWorkspaceManager: async () => undefined, getSessionCwd: () => dir }
			await searchFiles(withoutManager as unknown as Controller, request)
			assert.equal(inOneFolder.firstCall.args[1], dir)

			// Let the search telemetry, which is not awaited, finish before the stubs are removed
			await new Promise((resolve) => setImmediate(resolve))
		})

		it("lists the folder's rules", async () => {
			installStateManager()
			const dir = await makeDir()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			const clineRefresh = sinon.stub(clineRules, "refreshClineRulesToggles").resolves({
				globalToggles: {},
				localToggles: {},
			} as any)
			const externalRefresh = sinon.stub(externalRules, "refreshExternalRulesToggles").resolves({
				cursorLocalToggles: {},
				windsurfLocalToggles: {},
				agentsLocalToggles: {},
			} as any)
			const workflowRefresh = sinon.stub(workflows, "refreshWorkflowToggles").resolves({
				localWorkflowToggles: {},
				globalWorkflowToggles: {},
			} as any)
			const directories = (refresh: sinon.SinonStub) => refresh.getCalls().map((call) => call.args[1])

			await refreshRules(createTabController("tab-1", dir), EmptyRequest.create())
			await refreshRules({} as Controller, EmptyRequest.create())

			assert.deepEqual(directories(clineRefresh), [dir, workspace])
			assert.deepEqual(directories(externalRefresh), [dir, workspace])
			assert.deepEqual(directories(workflowRefresh), [dir, workspace])
		})

		it("creates a workspace rule file in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			const rulePath = path.join(dir, ".clinerules", "style.md")
			const create = sinon.stub(ruleHelpers, "createRuleFile").resolves({ filePath: rulePath, fileExists: true } as any)
			const openFile = sinon.stub(openFileIntegration, "openFile")
			sinon.stub(HostProvider, "window").get(() => ({ showMessage: async () => ({}) }))
			const request = RuleFileRequest.create({ isGlobal: false, filename: "style.md", type: "cline" })

			const created = await createRuleFile(createTabController("tab-1", dir), request)

			sinon.assert.calledOnceWithExactly(create, false, "style.md", dir, "cline")
			sinon.assert.calledOnceWithExactly(openFile, rulePath)
			assert.equal(created.filePath, rulePath)
		})
	})

	describe("tool messages", () => {
		it("counts a path in the task's folder as inside the workspace", async () => {
			const dir = await makeDir()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			const inFolder = path.join(dir, "src", "a.ts")

			assert.equal(await pathUtils.isLocatedInWorkspace(inFolder, dir), true)
			assert.equal(await pathUtils.isLocatedInWorkspace(inFolder), false)
			assert.equal(await pathUtils.isLocatedInWorkspace(path.join(workspace, "b.ts"), dir), true)
			assert.equal(await pathUtils.isLocatedInWorkspace("../outside.ts", dir), false)
		})

		it("does not mark a listing in the folder as outside the workspace when the window has no folder open", async () => {
			const dir = await makeDir()
			stubWorkspaceFolder()
			const say = sinon.stub().resolves()
			const uiHelpers = {
				getConfig: () => ({ cwd: dir, isSubagentExecution: false }),
				removeClosingTag: (_block: unknown, _tag: string, text?: string) => text,
				shouldAutoApproveToolWithPath: async () => true,
				removeLastPartialMessageIfExistsWithType: async () => undefined,
				say,
			} as unknown as StronglyTypedUIHelpers
			const list = (listedPath: string) =>
				new ListFilesToolHandler({} as ToolValidator).handlePartialBlock(
					{
						type: "tool_use",
						name: ClineDefaultTool.LIST_FILES,
						params: { path: listedPath },
						partial: true,
					} as unknown as ToolUse,
					uiHelpers,
				)

			await list("src")
			await list(path.dirname(dir))

			const shown = say.getCalls().map((call) => JSON.parse(call.args[1]))
			assert.equal(shown[0].path, "src")
			assert.deepEqual(
				shown.map((message) => message.operationIsLocatedInWorkspace),
				[true, false],
			)
		})

		// What a tool handler is given to show its message
		function toolUi(config: Record<string, unknown>) {
			const taskConfig = { isSubagentExecution: false, ...config }
			const say = sinon.stub().resolves()
			const uiHelpers = {
				getConfig: () => taskConfig,
				removeClosingTag: (_block: unknown, _tag: string, text?: string) => text,
				shouldAutoApproveToolWithPath: async () => true,
				removeLastPartialMessageIfExistsWithType: async () => undefined,
				say,
			} as unknown as StronglyTypedUIHelpers
			const shown = () => say.getCalls().map((call) => JSON.parse(call.args[1]))
			return { uiHelpers, shown }
		}
		const toolUse = (name: ClineDefaultTool, params: Record<string, string>) =>
			({ type: "tool_use", name, params, partial: true }) as unknown as ToolUse
		const allowAllPaths = { checkClineIgnorePath: () => ({ ok: true }) } as unknown as ToolValidator

		it("does the same for reading a file, searching and listing code definitions", async () => {
			const dir = await makeDir()
			stubWorkspaceFolder()
			const handlers = [
				{ handler: new ReadFileToolHandler(allowAllPaths), name: ClineDefaultTool.FILE_READ },
				{ handler: new SearchFilesToolHandler(allowAllPaths), name: ClineDefaultTool.SEARCH },
				{ handler: new ListCodeDefinitionNamesToolHandler(allowAllPaths), name: ClineDefaultTool.LIST_CODE_DEF },
			]

			for (const { handler, name } of handlers) {
				const { uiHelpers, shown } = toolUi({ cwd: dir })

				await handler.handlePartialBlock(toolUse(name, { path: "src", regex: "a" }), uiHelpers)
				await handler.handlePartialBlock(toolUse(name, { path: path.dirname(dir), regex: "a" }), uiHelpers)

				assert.deepEqual(
					shown().map((message) => message.operationIsLocatedInWorkspace),
					[true, false],
					name,
				)
			}
		})

		it("does the same for a file write, and opens the editor on the file in the folder", async () => {
			const dir = await makeDir()
			stubWorkspaceFolder()
			const diffViewProvider = {
				isEditing: false,
				editType: undefined,
				originalContent: "",
				open: sinon.stub().resolves(),
				update: sinon.stub().resolves(),
				revertChanges: sinon.stub().resolves(),
				reset: sinon.stub().resolves(),
			}
			const { uiHelpers, shown } = toolUi({
				cwd: dir,
				isMultiRootEnabled: false,
				services: { diffViewProvider },
				api: { getModel: () => ({ id: "test-model" }) },
			})
			const handler = new WriteToFileToolHandler(allowAllPaths)
			const write = (filePath: string) =>
				handler.handlePartialBlock(toolUse(ClineDefaultTool.FILE_NEW, { path: filePath, content: "hello" }), uiHelpers)

			await write(path.join("src", "new.ts"))
			await write(path.join(path.dirname(dir), "outside.ts"))

			assert.equal(shown()[0].tool, "newFileCreated")
			assert.deepEqual(
				shown().map((message) => message.operationIsLocatedInWorkspace),
				[true, false],
			)
			assert.equal(diffViewProvider.open.firstCall.args[0], path.resolve(dir, "src", "new.ts"))
		})

		it("does the same for a patch, in its preview and in its summary", async () => {
			const dir = await makeDir()
			stubWorkspaceFolder()
			const outside = path.join(path.dirname(dir), "outside.ts")
			const ask = sinon.stub().resolves({})
			const { uiHelpers } = toolUi({
				cwd: dir,
				isMultiRootEnabled: false,
				services: { diffViewProvider: { editType: undefined, originalContent: "" } },
				callbacks: { ask },
			})
			const handler = new ApplyPatchHandler(allowAllPaths)
			const preview = (filePath: string) =>
				handler.handlePartialBlock(
					toolUse(ClineDefaultTool.APPLY_PATCH, {
						input: ["*** Begin Patch", `*** Add File: ${filePath}`, "+hello", "*** End Patch"].join("\n"),
					}),
					uiHelpers,
				)

			await preview("src/new.ts")
			await preview(outside)

			assert.deepEqual(
				ask.getCalls().map((call) => JSON.parse(call.args[1]).operationIsLocatedInWorkspace),
				[true, false],
			)

			// The messages shown once the patch has been applied
			const summarize = Reflect.get(handler, "generateChangeSummary") as (
				changes: Record<string, { type: PatchActionType; newContent?: string }>,
				cwd?: string,
			) => Promise<{ operationIsLocatedInWorkspace?: boolean }[]>
			const summary = await summarize.call(
				handler,
				{ "src/new.ts": { type: PatchActionType.ADD, newContent: "hello" }, [outside]: { type: PatchActionType.DELETE } },
				dir,
			)
			assert.deepEqual(
				summary.map((message) => message.operationIsLocatedInWorkspace),
				[true, false],
			)
		})
	})

	describe("worktree view", () => {
		it("lists the worktrees of the folder's repository, whatever is open in the window", async () => {
			installStateManager()
			const dir = await makeDir()
			stubWorkspaceFolder("/window-a", "/window-b")
			sinon.stub(gitWorktree, "getGitRootPath").resolves(dir)
			const list = sinon.stub(gitWorktree, "listWorktrees").resolves({
				worktrees: [{ path: dir, branch: "main", commitHash: "abc", isCurrent: true }],
				isGitRepo: true,
			} as any)

			const inTab = await listWorktrees(createTabController("tab-1", dir), EmptyRequest.create())
			sinon.assert.calledOnceWithExactly(list, dir)
			assert.equal(inTab.isMultiRoot, false)
			assert.deepEqual(
				inTab.worktrees.map((worktree) => worktree.path),
				[dir],
			)

			// Without a folder of its own, a session in a window with several folders has no worktree view
			const inWindow = await listWorktrees({} as Controller, EmptyRequest.create())
			assert.equal(inWindow.isMultiRoot, true)
			sinon.assert.calledOnce(list)
		})

		it("reads branches from the folder's repository", async () => {
			installStateManager()
			const dir = await makeDir()
			const branches = sinon.stub(gitWorktree, "getAvailableBranches").resolves({
				localBranches: ["main"],
				remoteBranches: [],
				currentBranch: "main",
			} as any)

			const inTab = await getAvailableBranches(createTabController("tab-1", dir), EmptyRequest.create())
			await getAvailableBranches({} as Controller, EmptyRequest.create())

			assert.equal(inTab.currentBranch, "main")
			assert.deepEqual(
				branches.getCalls().map((call) => call.args[0]),
				[dir, "/window-workspace"],
			)
		})

		// Makes a real folder the window's workspace, for handlers that work on the files in it
		function useWindowWorkspace(workspace: string) {
			const lookup = pathUtils.getWorkspacePath as sinon.SinonStub
			lookup.resolves(workspace)
		}
		const currentBranch = async (repo: string) => (await simpleGit(repo).revparse(["--abbrev-ref", "HEAD"])).trim()
		const localBranches = async (repo: string) => (await simpleGit(repo).branchLocal()).all

		it("checks out a branch in the folder's repository", async () => {
			installStateManager()
			const dir = await makeRepo("feature")
			const workspace = await makeRepo("feature")
			useWindowWorkspace(workspace)
			const request = CheckoutBranchRequest.create({ branch: "feature" })

			const inTab = await checkoutBranch(createTabController("tab-1", dir), request)
			assert.equal(inTab.success, true, inTab.message)
			assert.equal(await currentBranch(dir), "feature")
			assert.equal(await currentBranch(workspace), "main")

			await checkoutBranch({} as Controller, request)
			assert.equal(await currentBranch(workspace), "feature")
		}).timeout(GIT_TEST_TIMEOUT_MS)

		it("creates a worktree from the folder's repository", async () => {
			installStateManager()
			stubTelemetry()
			const dir = await makeDir()
			const create = sinon.stub(gitWorktree, "createWorktree").resolves({
				success: true,
				message: "Worktree created",
			} as any)
			const list = sinon.stub(gitWorktree, "listWorktrees").resolves({ worktrees: [], isGitRepo: true } as any)
			const options = { branch: "feature", baseBranch: "main", createNewBranch: true }
			const request = CreateWorktreeRequest.create({ path: "/worktrees/feature", ...options })

			const created = await createWorktree(createTabController("tab-1", dir), request)
			await createWorktree({} as Controller, request)

			assert.equal(created.success, true, created.message)
			assert.deepEqual(
				create.getCalls().map((call) => call.args),
				[
					[dir, "/worktrees/feature", options],
					["/window-workspace", "/worktrees/feature", options],
				],
			)
			assert.deepEqual(
				list.getCalls().map((call) => call.args),
				[[dir], ["/window-workspace"]],
			)
		})

		it("reads and writes the worktree include file in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			const workspace = await makeDir()
			useWindowWorkspace(workspace)
			await fs.writeFile(path.join(dir, ".gitignore"), "node_modules\n")
			const tab = createTabController("tab-1", dir)

			const before = await getWorktreeIncludeStatus(tab, EmptyRequest.create())
			assert.equal(before.exists, false)
			assert.equal(before.hasGitignore, true)
			assert.equal(before.gitignoreContent, "node_modules\n")

			const written = await createWorktreeInclude(tab, CreateWorktreeIncludeRequest.create({ content: ".env\n" }))
			assert.equal(written.success, true, written.message)
			assert.equal(await fs.readFile(path.join(dir, ".worktreeinclude"), "utf-8"), ".env\n")
			assert.equal((await getWorktreeIncludeStatus(tab, EmptyRequest.create())).exists, true)

			// The window's workspace is left alone, and is what a session without a folder reads
			await assert.rejects(fs.stat(path.join(workspace, ".worktreeinclude")), { code: "ENOENT" })
			const inWindow = await getWorktreeIncludeStatus({} as Controller, EmptyRequest.create())
			assert.equal(inWindow.exists, false)
			assert.equal(inWindow.hasGitignore, false)
		})

		it("deletes a worktree and its branch from the folder's repository", async () => {
			installStateManager()
			const dir = await makeRepo("feature")
			const workspace = await makeRepo("feature")
			useWindowWorkspace(workspace)
			sinon.stub(HostProvider, "get").returns({ globalStorageFsPath: await makeDir() } as unknown as HostProvider)
			const remove = sinon.stub(gitWorktree, "deleteWorktree").resolves({
				success: true,
				message: "Worktree deleted",
			} as any)
			const worktreePath = path.join(await makeDir(), "feature")
			const request = DeleteWorktreeRequest.create({
				path: worktreePath,
				force: false,
				deleteBranch: true,
				branchName: "feature",
			})

			const deleted = await deleteWorktree(createTabController("tab-1", dir), request)

			sinon.assert.calledOnceWithExactly(remove, dir, worktreePath, false)
			assert.equal(deleted.message, "Worktree deleted and deleted branch 'feature'")
			assert.deepEqual(await localBranches(dir), ["main"])
			assert.deepEqual(await localBranches(workspace), ["feature", "main"])
		}).timeout(GIT_TEST_TIMEOUT_MS)

		it("suggests a new worktree path named after the folder", async () => {
			installStateManager()
			sinon.stub(disk, "getDocumentsPath").resolves("/documents")
			const dir = await makeDir()
			const prefix = (name: string) => `${path.join("/documents", "EverCline", "Worktrees", name)}-`

			const inTab = await getWorktreeDefaults(createTabController("tab-1", dir), EmptyRequest.create())
			const inWindow = await getWorktreeDefaults({} as Controller, EmptyRequest.create())

			assert.ok(inTab.suggestedPath.startsWith(prefix(path.basename(dir))), inTab.suggestedPath)
			assert.equal(inTab.suggestedPath.length, prefix(path.basename(dir)).length + 5)
			assert.ok(inWindow.suggestedPath.startsWith(prefix("window-workspace")), inWindow.suggestedPath)
		})

		it("merges a worktree into the branch checked out in the folder's repository", async () => {
			installStateManager()
			stubTelemetry()
			const dir = await makeRepo()
			useWindowWorkspace(await makeRepo())
			const worktreePath = path.join(await makeDir(), "feature")
			await simpleGit(dir).raw(["worktree", "add", "-b", "feature", worktreePath])
			await fs.writeFile(path.join(worktreePath, "b.txt"), "two")
			const worktree = simpleGit(worktreePath)
			await worktree.add(".")
			await worktree.commit("second")
			const request = MergeWorktreeRequest.create({ worktreePath, targetBranch: "main", deleteAfterMerge: false })

			const merged = await mergeWorktree(createTabController("tab-1", dir), request)

			assert.equal(merged.success, true, merged.message)
			assert.equal(merged.sourceBranch, "feature")
			assert.equal(await fs.readFile(path.join(dir, "b.txt"), "utf-8"), "two")

			// The window's repository has main checked out too, but it does not have the worktree's branch
			const inWindow = await mergeWorktree({} as Controller, request)
			assert.equal(inWindow.success, false, inWindow.message)
		}).timeout(GIT_TEST_TIMEOUT_MS)
	})

	describe("model provider", () => {
		it("gets the folder in the session's API configuration only", async () => {
			const manager = installStateManager()
			const dir = await makeDir()

			assert.equal(createTabController("tab-1", dir).stateManager.getApiConfiguration().cwd, dir)
			assert.equal("cwd" in createTabController("tab-2").stateManager.getApiConfiguration(), false)
			assert.equal("cwd" in manager.getApiConfiguration(), false)
		})

		it("runs Claude Code in the folder", async () => {
			installStateManager()
			const dir = await makeDir()
			const run = sinon.stub(claudeCodeRun, "runClaudeCode").callsFake(async function* () {
				yield "ok"
			})
			// The handler is built the way a running task's handler is rebuilt after a model change
			const reply = async (controller: Controller) => {
				const configuration: ApiConfiguration = {
					...controller.stateManager.getApiConfiguration(),
					actModeApiProvider: "claude-code",
				}
				const chunks: unknown[] = []
				for await (const chunk of buildApiHandler(configuration, "act").createMessage("system", [])) {
					chunks.push(chunk)
				}
				return chunks
			}

			assert.deepEqual(await reply(createTabController("tab-1", dir)), [{ type: "text", text: "ok" }])
			await reply(createTabController("tab-2"))

			assert.equal(run.firstCall.args[0].cwd, dir)
			assert.equal("cwd" in run.secondCall.args[0], false)
		})
	})

	describe("changes view", () => {
		it("is given each file's path relative to the task's folder", async () => {
			const openMultiFileDiff = sinon.stub().resolves({})
			sinon.stub(HostProvider, "diff").get(() => ({ openMultiFileDiff }))
			const { openDiffView } = await import("../task/explainChangesShared")

			await openDiffView("Changes", [
				{ relativePath: "src/a.ts", absolutePath: "/folder/src/a.ts", before: "old", after: "new" },
			])

			assert.deepEqual(openMultiFileDiff.firstCall.args[0], {
				title: "Changes",
				diffs: [{ filePath: "/folder/src/a.ts", relativePath: "src/a.ts", leftContent: "old", rightContent: "new" }],
			})
		})

		it("is opened by the task's checkpoint manager from the folder's checkpoints, with the same paths", async () => {
			installStateManager()
			const dir = await makeDir()
			const openMultiFileDiff = sinon.stub().resolves({})
			sinon.stub(HostProvider, "diff").get(() => ({ openMultiFileDiff }))
			const changed = {
				relativePath: "src/a.ts",
				absolutePath: path.join(dir, "src", "a.ts"),
				before: "old",
				after: "new",
			}
			const tracker = { getDiffSet: sinon.stub().resolves([changed]) }
			const createTracker = sinon.stub(CheckpointTracker, "create").resolves(tracker as unknown as CheckpointTracker)
			const relinquishControl = sinon.stub()
			type ManagerArguments = ConstructorParameters<typeof TaskCheckpointManager>
			const manager = new TaskCheckpointManager(
				{ taskId: "task-1" },
				{ enableCheckpoints: true },
				{
					messageStateHandler: {
						getClineMessages: () => [{ ts: 1, type: "say", say: "completion_result", lastCheckpointHash: "abc" }],
						setCheckpointTracker: () => undefined,
					},
					taskState: new TaskState(),
					workspaceManager: await createTabController("tab-1", dir).ensureWorkspaceManager(),
				} as unknown as ManagerArguments[2],
				{ relinquishControl } as unknown as ManagerArguments[3],
				{},
			)

			await manager.presentMultifileDiff(1, false)

			sinon.assert.calledOnceWithExactly(createTracker, "task-1", true, dir)
			sinon.assert.calledOnceWithExactly(tracker.getDiffSet, "abc")
			assert.deepEqual(openMultiFileDiff.firstCall.args[0], {
				title: "Changes since snapshot",
				diffs: [{ filePath: changed.absolutePath, relativePath: "src/a.ts", leftContent: "old", rightContent: "new" }],
			})
			sinon.assert.calledOnce(relinquishControl)
		})
	})

	describe("starting a task", () => {
		// The task itself is replaced, so only what the controller hands to it is checked
		function stubTask() {
			sinon.stub(remoteConfigFetch, "fetchRemoteConfig").resolves()
			sinon.stub(taskLock, "tryAcquireTaskLockWithRetry").resolves({ acquired: false, skipped: true } as any)
			const startTask = sinon.stub()
			const created = sinon.stub(taskModule, "Task").callsFake((...args: any[]) => ({
				taskId: args[0].taskId,
				taskState: { abandoned: false },
				startTask,
				abortTask: async () => undefined,
			}))
			return { created, startTask }
		}

		it("gives the task the folder as its working directory", async () => {
			const manager = installStateManager()
			const dir = await makeDir()
			const windowRoots = [{ path: "/window-workspace", name: "window-workspace", vcs: "none" }] as any
			manager.setGlobalState("workspaceRoots", windowRoots)
			const { created, startTask } = stubTask()
			const tab = createTabController("tab-1", dir)

			const taskId = await tab.initTask("Fix the build")

			sinon.assert.calledOnce(created)
			const given = created.firstCall.args[0]
			assert.equal(given.cwd, dir)
			assert.deepEqual(
				given.workspaceManager.getRoots().map((root: { path: string }) => root.path),
				[dir],
			)
			assert.equal(given.stateManager, tab.stateManager)
			assert.equal(given.taskId, taskId)
			sinon.assert.calledOnceWithExactly(startTask, "Fix the build", undefined, undefined)
			// Hooks and the other sessions read these, so they must still describe the window
			assert.deepEqual(manager.getGlobalStateKey("workspaceRoots"), windowRoots)
		})

		it("gives the task the window's workspace when the tab has no folder of its own", async () => {
			installStateManager()
			const workspace = await makeDir()
			stubWorkspaceFolder(workspace)
			sinon
				.stub(telemetry, "telemetryService")
				.value(new Proxy({}, { get: () => () => undefined }) as unknown as typeof telemetry.telemetryService)
			const { created } = stubTask()

			await createTabController("tab-1").initTask("Fix the build")

			assert.equal(created.firstCall.args[0].cwd, workspace)
		})
	})
})
