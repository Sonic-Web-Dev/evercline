import { strict as assert } from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { HistoryItem } from "@shared/HistoryItem"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { HostProvider } from "@/hosts/host-provider"
import type { StorageContext } from "@/shared/storage/storage-context"
import { setVscodeHostProviderMock } from "@/test/host-provider-test-utils"
import * as disk from "../disk"
import { StateManager } from "../StateManager"

function historyItem(id: string, extra: Partial<HistoryItem> = {}): HistoryItem {
	return { id, ts: 1, task: `Task ${id}`, tokensIn: 0, tokensOut: 0, totalCost: 0, ...extra }
}

/** A window that has just started: its cache holds what the history file contains. */
async function openWindow(): Promise<StateManager> {
	const store = { setBatch: () => undefined }
	const manager = Reflect.construct(StateManager, [
		{ globalStateBackingStore: store, secrets: store, workspaceState: store } as unknown as StorageContext,
	]) as StateManager
	Reflect.get(manager, "populateCache").call(manager, { taskHistory: await disk.readTaskHistoryFromState() }, {}, {})
	Object.assign(manager, { isInitialized: true })
	return manager
}

/** What the file watcher runs when the history file changes */
const fileChanged = (manager: StateManager): Promise<void> => Reflect.get(manager, "loadTaskHistoryChanges").call(manager)

const cached = (manager: StateManager) => manager.getGlobalStateKey("taskHistory")
const ids = (items: HistoryItem[]) => items.map((item) => item.id).sort()

/** Adds an entry the way Controller.updateTaskHistory() does: in place */
function add(manager: StateManager, item: HistoryItem) {
	const history = cached(manager)
	history.push(item)
	manager.setGlobalState("taskHistory", history)
}

function remove(manager: StateManager, id: string) {
	manager.setGlobalState(
		"taskHistory",
		cached(manager).filter((item) => item.id !== id),
	)
}

describe("StateManager task history shared by several windows", function () {
	this.timeout(20_000)
	let dir: string
	let windows: StateManager[]

	const open = async () => {
		const manager = await openWindow()
		windows.push(manager)
		return manager
	}

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-"))
		windows = []
		setVscodeHostProviderMock({ globalStorageFsPath: dir })
	})

	afterEach(async () => {
		sinon.restore()
		await Promise.all(windows.map((manager) => manager.dispose()))
		HostProvider.reset()
		await fs.rm(dir, { recursive: true, force: true })
	})

	it("keeps an entry another window added, when saving from a stale copy", async () => {
		await disk.writeTaskHistoryToState([historyItem("old")])
		const a = await open()
		const b = await open()

		add(a, historyItem("from-a"))
		await a.flushPendingState()
		// b has not seen a's entry
		add(b, historyItem("from-b"))
		await b.flushPendingState()

		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["from-a", "from-b", "old"])
		assert.deepEqual(ids(cached(b)), ["from-a", "from-b", "old"])
	})

	it("keeps every entry when windows save at the same time", async () => {
		const managers = await Promise.all([open(), open(), open(), open()])
		managers.forEach((manager, index) => add(manager, historyItem(`task-${index}`)))

		await Promise.all(managers.map((manager) => manager.flushPendingState()))

		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["task-0", "task-1", "task-2", "task-3"])
	})

	it("keeps an unsaved entry when another window's change is loaded", async () => {
		const a = await open()
		const b = await open()
		add(b, historyItem("from-b"))
		add(a, historyItem("from-a"))
		await a.flushPendingState()

		await fileChanged(b)
		assert.deepEqual(ids(cached(b)), ["from-a", "from-b"])

		await b.flushPendingState()
		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["from-a", "from-b"])
	})

	it("does not bring back a task another window deleted", async () => {
		await disk.writeTaskHistoryToState([historyItem("keep"), historyItem("gone")])
		const a = await open()
		const b = await open()

		remove(a, "gone")
		await a.flushPendingState()
		// b still has the deleted task in memory
		add(b, historyItem("from-b"))
		await b.flushPendingState()

		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["from-b", "keep"])
		assert.deepEqual(ids(cached(b)), ["from-b", "keep"])
	})

	it("saves an entry edited in place without undoing another window's edit", async () => {
		await disk.writeTaskHistoryToState([historyItem("one"), historyItem("two")])
		const a = await open()
		const b = await open()

		cached(a)[0].totalCost = 5
		a.setGlobalState("taskHistory", cached(a))
		await a.flushPendingState()
		cached(b)[1].isFavorited = true
		b.setGlobalState("taskHistory", cached(b))
		await b.flushPendingState()

		assert.deepEqual(await disk.readTaskHistoryFromState(), [
			historyItem("one", { totalCost: 5 }),
			historyItem("two", { isFavorited: true }),
		])
	})

	it("saves a change made while a save is running", async () => {
		const manager = await open()
		const update = disk.updateTaskHistoryState
		const stub = sinon.stub(disk, "updateTaskHistoryState").callsFake(async (change) => {
			await update(change)
			if (stub.callCount === 1) {
				add(manager, historyItem("second"))
			}
		})

		add(manager, historyItem("first"))
		await manager.flushPendingState()
		assert.deepEqual(ids(cached(manager)), ["first", "second"])

		// It is still pending, although the first save cleared the pending marks when it finished
		await manager.flushPendingState()
		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["first", "second"])
	})

	it("tells its sessions about entries it took over while saving", async () => {
		const a = await open()
		const b = await open()
		const onSyncExternalChange = sinon.spy()
		b.registerCallbacks({ onSyncExternalChange })

		add(b, historyItem("from-b"))
		await b.flushPendingState()
		sinon.assert.notCalled(onSyncExternalChange)

		add(a, historyItem("from-a"))
		await a.flushPendingState()
		add(b, historyItem("from-b-2"))
		await b.flushPendingState()
		sinon.assert.calledOnce(onSyncExternalChange)
	})

	it("keeps the history in memory when the file cannot be parsed", async () => {
		await disk.writeTaskHistoryToState([historyItem("old")])
		const manager = await open()
		await fs.writeFile(await disk.getTaskHistoryStateFilePath(), "{not json")

		await fileChanged(manager)
		assert.deepEqual(ids(cached(manager)), ["old"])

		add(manager, historyItem("new"))
		await manager.flushPendingState()
		assert.deepEqual(ids(await disk.readTaskHistoryFromState()), ["new", "old"])
	})
})
