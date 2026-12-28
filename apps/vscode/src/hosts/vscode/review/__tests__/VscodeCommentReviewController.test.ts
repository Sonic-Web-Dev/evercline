import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import * as vscode from "vscode"
import type { Controller } from "@/core/controller"
import { setupCommentController } from "@/core/controller/task/explainChangesShared"
import * as addToInput from "@/core/controller/ui/subscribeToAddToInput"
import { WebviewProvider } from "@/core/webview"
import { HostProvider } from "@/hosts/host-provider"
import { ExtensionRegistryInfo } from "@/registry"
import type { ApiConfiguration } from "@/shared/api"
import { VscodeWebviewProvider } from "../../VscodeWebviewProvider"
import {
	disposeVscodeCommentReviewController,
	getVscodeCommentReviewController,
	releaseVscodeCommentReviewSession,
} from "../VscodeCommentReviewController"

interface FakeThread {
	uri: { fsPath: string }
	range: vscode.Range
	comments: any[]
	canReply: boolean
	collapsibleState: number
	dispose: sinon.SinonSpy
}

const bodies = (thread: { comments: any[] }) => thread.comments.map((comment) => comment.body.value)

// The reply handler answers without being awaited, so let its promise settle
const afterReplies = () => new Promise((resolve) => setImmediate(resolve))

// The editor's comment API: records every thread that is created and every command handler that is registered
function installEditor() {
	const threads: FakeThread[] = []
	const commentController = {
		options: undefined as unknown,
		commentingRangeProvider: undefined as unknown,
		createCommentThread: (uri: { fsPath: string }, range: vscode.Range, comments: any[]) => {
			const thread: FakeThread = { uri, range, comments, canReply: false, collapsibleState: 0, dispose: sinon.spy() }
			threads.push(thread)
			return thread
		},
		dispose: sinon.spy(),
	}
	const createCommentController = sinon.stub(vscode.comments as any, "createCommentController").returns(commentController)
	const handlers = new Map<string, (...args: any[]) => Promise<void>>()
	const registerCommand = sinon.stub(vscode.commands as any, "registerCommand").callsFake((...args: unknown[]) => {
		handlers.set(args[0] as string, args[1] as (...handlerArgs: any[]) => Promise<void>)
		return { dispose: sinon.spy() }
	})
	const { commands } = ExtensionRegistryInfo
	return {
		threads,
		commentController,
		createCommentController,
		registerCommand,
		// What VS Code does when the user sends a reply in a comment thread
		reply: (thread: { comments: any[] }, text: string) => handlers.get(commands.ReviewReply)!({ thread, text }),
		// What VS Code does when the user clicks "add to chat" on a comment thread
		addToChat: (thread: unknown) => handlers.get(commands.ReviewAddToChat)!(thread),
	}
}

// A thread the user started on a line of their own; no session created it
function userThread(): { uri: { fsPath: string }; range: vscode.Range; comments: any[] } {
	return {
		uri: { fsPath: "/repo/own.ts" },
		range: new vscode.Range(new vscode.Position(4, 0), new vscode.Position(4, 0)),
		comments: [],
	}
}

describe("VscodeCommentReviewController", () => {
	afterEach(() => {
		// Drops the controllers of every session, so the next test starts without any
		disposeVscodeCommentReviewController()
		sinon.restore()
	})

	it("gives each session its own controller on one shared editor comment controller", () => {
		const editor = installEditor()

		const sidebar = getVscodeCommentReviewController()
		const tabOne = getVscodeCommentReviewController("tab-1")
		const tabTwo = getVscodeCommentReviewController("tab-2")

		assert.notEqual(sidebar, tabOne)
		assert.notEqual(tabOne, tabTwo)
		assert.equal(getVscodeCommentReviewController("tab-1"), tabOne)
		assert.equal(getVscodeCommentReviewController(), sidebar)
		assert.equal(tabOne.sessionId, "tab-1")
		assert.equal(sidebar.sessionId, undefined)
		// VS Code allows one comment controller per id and one handler per command
		sinon.assert.calledOnce(editor.createCommentController)
		sinon.assert.calledTwice(editor.registerCommand)
	})

	it("clears only the comments of the session that asks", () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "from the sidebar" })
		tab.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "from the tab" })
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 5, endLine: 5, comment: "also from the tab" })
		const [sidebarThread, tabThreadA, tabThreadB] = editor.threads

		tab.clearCommentsForFile("/repo/b.ts")
		sinon.assert.calledOnce(tabThreadB.dispose)
		sinon.assert.notCalled(tabThreadA.dispose)
		assert.equal(tab.getThreadCount(), 1)

		tab.clearAllComments()

		sinon.assert.calledOnce(tabThreadA.dispose)
		sinon.assert.notCalled(sidebarThread.dispose)
		assert.equal(tab.getThreadCount(), 0)
		assert.equal(sidebar.getThreadCount(), 1)
	})

	it("keeps another session's comments when a session starts explaining its own changes", async () => {
		const editor = installEditor()
		sinon.stub(HostProvider, "get").returns({
			createCommentReviewController: (sessionId?: string) => getVscodeCommentReviewController(sessionId),
		} as unknown as HostProvider)
		const sidebar = getVscodeCommentReviewController()
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "from the sidebar" })
		const tab = getVscodeCommentReviewController("tab-1")
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 3, comment: "an earlier explanation in the tab" })
		const [sidebarThread, earlierTabThread] = editor.threads

		const commentController = await setupCommentController({} as ApiConfiguration, [], "context", "tab-1")

		assert.equal(commentController, tab)
		// The tab's earlier explanation is replaced; the sidebar's stays
		sinon.assert.calledOnce(earlierTabThread.dispose)
		sinon.assert.notCalled(sidebarThread.dispose)
		assert.equal(sidebar.getThreadCount(), 1)
	})

	it("streams each session's comment into its own thread when two sessions explain at the same time", () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")

		sidebar.startStreamingComment("/repo/a.ts", 1, 2)
		tab.startStreamingComment("/repo/b.ts", 3, 4)
		sidebar.appendToStreamingComment("sidebar ")
		tab.appendToStreamingComment("tab ")
		sidebar.appendToStreamingComment("text")
		tab.appendToStreamingComment("text")
		tab.endStreamingComment()
		// The tab finished; the sidebar's comment is still open
		sidebar.appendToStreamingComment(" continues")
		sidebar.endStreamingComment()

		const [sidebarThread, tabThread] = editor.threads
		assert.deepEqual(bodies(sidebarThread), ["sidebar text continues"])
		assert.deepEqual(bodies(tabThread), ["tab text"])
	})

	it("answers a reply with the handler of the session that created the thread", async () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		const sidebarReply = sinon.stub().callsFake(async (...args: unknown[]) => {
			;(args[5] as (chunk: string) => void)("answer from the sidebar")
		})
		const tabReply = sinon.stub().callsFake(async (...args: unknown[]) => {
			;(args[5] as (chunk: string) => void)("answer from the tab")
		})
		sidebar.setOnReplyCallback(sidebarReply)
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "sidebar comment" })
		// The tab sets up its explanation after the sidebar did
		tab.setOnReplyCallback(tabReply)
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 4, comment: "tab comment" })
		const [sidebarThread, tabThread] = editor.threads

		await editor.reply(sidebarThread, "why?")
		await afterReplies()

		sinon.assert.calledOnce(sidebarReply)
		sinon.assert.notCalled(tabReply)
		const [filePath, startLine, endLine, replyText, existingComments] = sidebarReply.firstCall.args
		assert.deepEqual([filePath, startLine, endLine, replyText], ["/repo/a.ts", 1, 2, "why?"])
		assert.deepEqual(existingComments, ["Cline: sidebar comment"])
		assert.deepEqual(bodies(sidebarThread), ["sidebar comment", "why?", "answer from the sidebar"])
		assert.deepEqual(bodies(tabThread), ["tab comment"])

		await editor.reply(tabThread, "and here?")
		await afterReplies()
		sinon.assert.calledOnce(tabReply)
		sinon.assert.calledOnce(sidebarReply)
		assert.deepEqual(bodies(tabThread), ["tab comment", "and here?", "answer from the tab"])
	})

	it("answers a reply on a thread the user started with the session that explained changes last", async () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		const sidebarReply = sinon.stub().resolves()
		const tabReply = sinon.stub().resolves()
		const ownThread = userThread()

		// No session has explained anything yet: the reply is shown and nothing answers
		await editor.reply(ownThread, "first question")
		assert.deepEqual(bodies(ownThread), ["first question"])

		sidebar.setOnReplyCallback(sidebarReply)
		tab.setOnReplyCallback(tabReply)
		await editor.reply(ownThread, "second question")
		await afterReplies()

		sinon.assert.calledOnce(tabReply)
		sinon.assert.notCalled(sidebarReply)
		assert.equal(tabReply.firstCall.args[0], "/repo/own.ts")
	})

	it("adds a thread's conversation to the chat of the session that created it", async () => {
		const editor = installEditor()
		const send = sinon.stub(addToInput, "sendAddToInputEvent").resolves()
		const sidebarController = { name: "sidebar" } as unknown as Controller
		const tabController = { name: "tab" } as unknown as Controller
		const otherTabController = { name: "other tab" } as unknown as Controller
		sinon.stub(WebviewProvider, "getInstance").returns({ controller: sidebarController } as WebviewProvider)
		sinon
			.stub(WebviewProvider, "getInstanceBySessionId")
			.callsFake((sessionId: string) =>
				sessionId === "tab-1" ? ({ controller: tabController } as WebviewProvider) : undefined,
			)
		// The user is looking at another tab when they click "add to chat"
		sinon.stub(WebviewProvider, "getLastActiveInstance").returns({ controller: otherTabController } as WebviewProvider)
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "sidebar comment" })
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 4, comment: "tab comment" })
		const [sidebarThread, tabThread] = editor.threads

		await editor.addToChat(tabThread)
		await editor.addToChat(sidebarThread)
		// A thread the user started belongs to no session, so it goes to the one they last used
		await editor.addToChat(userThread())

		assert.equal(send.callCount, 3)
		assert.equal(send.firstCall.args[1], tabController)
		assert.match(send.firstCall.args[0], /`\/repo\/b\.ts` \(lines 4-5\)/)
		assert.match(send.firstCall.args[0], /\*\*Cline:\*\* tab comment/)
		assert.equal(send.secondCall.args[1], sidebarController)
		assert.match(send.secondCall.args[0], /`\/repo\/a\.ts` \(lines 2-3\)/)
		assert.equal(send.thirdCall.args[1], otherTabController)
	})

	it("adds to the chat of the session the user last used when the thread's session has been closed", async () => {
		const editor = installEditor()
		const send = sinon.stub(addToInput, "sendAddToInputEvent").resolves()
		const lastUsedController = { name: "last used" } as unknown as Controller
		sinon.stub(WebviewProvider, "getInstanceBySessionId").returns(undefined)
		sinon.stub(WebviewProvider, "getLastActiveInstance").returns({ controller: lastUsedController } as WebviewProvider)
		const tab = getVscodeCommentReviewController("tab-1")
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 4, comment: "tab comment" })

		await editor.addToChat(editor.threads[0])

		assert.equal(send.firstCall.args[1], lastUsedController)
	})

	it("removes a closed session's comments, ignores what its explanation still streams and leaves other sessions alone", async () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		const sidebarReply = sinon.stub().resolves()
		const tabReply = sinon.stub().resolves()
		sidebar.setOnReplyCallback(sidebarReply)
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "sidebar comment" })
		tab.setOnReplyCallback(tabReply)
		tab.startStreamingComment("/repo/b.ts", 3, 4)
		tab.appendToStreamingComment("partial")
		const [sidebarThread, tabThread] = editor.threads

		releaseVscodeCommentReviewSession("tab-1")

		sinon.assert.calledOnce(tabThread.dispose)
		sinon.assert.notCalled(sidebarThread.dispose)
		assert.equal(sidebar.getThreadCount(), 1)
		sinon.assert.notCalled(editor.commentController.dispose)

		// The explanation of the closed tab is still running and keeps calling its controller
		tab.appendToStreamingComment(" more")
		tab.endStreamingComment()
		tab.startStreamingComment("/repo/c.ts", 5, 6)
		tab.addReviewComment({ filePath: "/repo/c.ts", startLine: 7, endLine: 8, comment: "late" })
		assert.equal(editor.threads.length, 2)
		assert.deepEqual(bodies(tabThread), ["partial"])
		assert.equal(tab.getThreadCount(), 0)

		// The closed tab no longer answers replies on threads the user started
		await editor.reply(userThread(), "question")
		await afterReplies()
		sinon.assert.notCalled(tabReply)

		// A tab restored with the same id starts with a controller of its own
		const reopened = getVscodeCommentReviewController("tab-1")
		assert.notEqual(reopened, tab)
		reopened.addReviewComment({ filePath: "/repo/d.ts", startLine: 1, endLine: 1, comment: "new" })
		assert.equal(reopened.getThreadCount(), 1)

		// Releasing a session that has no comments does nothing
		releaseVscodeCommentReviewSession("tab-unknown")
		assert.equal(sidebar.getThreadCount(), 1)
	})

	it("removes the review comments of an editor tab when the tab is closed, and keeps the sidebar's", async () => {
		const editor = installEditor()
		sinon.stub(WebviewProvider.prototype, "dispose").resolves()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "sidebar comment" })
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 4, comment: "tab comment" })
		const [sidebarThread, tabThread] = editor.threads
		const providerOf = (kind: "primary" | "tab", sessionId: string) =>
			Object.assign(Object.create(VscodeWebviewProvider.prototype), {
				kind,
				sessionId,
				disposables: [],
				isDisposed: false,
			}) as VscodeWebviewProvider

		await providerOf("tab", "tab-1").dispose()

		sinon.assert.calledOnce(tabThread.dispose)
		sinon.assert.notCalled(sidebarThread.dispose)

		// The sidebar view can be closed and reopened; its comments stay until it explains again
		await providerOf("primary", "primary").dispose()
		sinon.assert.notCalled(sidebarThread.dispose)
		assert.equal(sidebar.getThreadCount(), 1)
	})

	it("disposes the comments of every session and what they share when the extension shuts down", () => {
		const editor = installEditor()
		const sidebar = getVscodeCommentReviewController()
		const tab = getVscodeCommentReviewController("tab-1")
		sidebar.addReviewComment({ filePath: "/repo/a.ts", startLine: 1, endLine: 2, comment: "sidebar comment" })
		tab.addReviewComment({ filePath: "/repo/b.ts", startLine: 3, endLine: 4, comment: "tab comment" })
		const commandDisposables = editor.registerCommand.returnValues as { dispose: sinon.SinonSpy }[]

		disposeVscodeCommentReviewController()

		for (const thread of editor.threads) {
			sinon.assert.calledOnce(thread.dispose)
		}
		sinon.assert.calledOnce(editor.commentController.dispose)
		assert.equal(commandDisposables.length, 2)
		for (const disposable of commandDisposables) {
			sinon.assert.calledOnce(disposable.dispose)
		}

		// A controller asked for afterwards is a new one, on a new editor comment controller
		assert.notEqual(getVscodeCommentReviewController(), sidebar)
		sinon.assert.calledTwice(editor.createCommentController)
	})
})
