import * as vscode from "vscode"
import type { Controller } from "@/core/controller"
import { sendAddToInputEvent } from "@/core/controller/ui/subscribeToAddToInput"
import { WebviewProvider } from "@/core/webview"
import { CommentReviewController, type OnReplyCallback, type ReviewComment } from "@/integrations/editor/CommentReviewController"
import { ExtensionRegistryInfo } from "@/registry"
import { Logger } from "@/shared/services/Logger"
import { DIFF_VIEW_URI_SCHEME } from "../VscodeDiffViewProvider"

/**
 * Cline's GitHub avatar URL
 */
const CLINE_AVATAR_URL = "https://avatars.githubusercontent.com/u/184127137"

/**
 * The message that hands the conversation of a comment thread over to the main chat
 */
function describeThreadForChat(thread: vscode.CommentThread, filePath: string): string {
	const startLine = thread.range.start.line + 1 // Convert to 1-indexed for display
	const endLine = thread.range.end.line + 1

	// Collect all comments from the thread
	const conversation = thread.comments
		.map((c) => {
			const author = c.author.name === "You" ? "User" : c.author.name
			const body = typeof c.body === "string" ? c.body : c.body.value
			return `**${author}:** ${body}`
		})
		.join("\n\n")

	// Format the context message
	return `The following is a conversation from a code review comment on \`${filePath}\` (lines ${startLine}-${endLine}). The user would like to continue this discussion with you:

---

${conversation}

---

Please continue helping the user with their question about this code.`
}

/**
 * The session the user last used, or undefined when no session exists yet
 * (the text then goes to every subscriber).
 */
function lastActiveController(): Controller | undefined {
	try {
		return WebviewProvider.getLastActiveInstance().controller
	} catch {
		return undefined
	}
}

/**
 * What the review comments of every session share.
 *
 * VS Code allows one comment controller per id and one handler per command, so these exist once.
 * The comment threads themselves belong to the session that created them: each session has its own
 * VscodeCommentReviewController, and a reply or "add to chat" on a thread goes to the session that owns it.
 */
class VscodeCommentReviewHost implements vscode.Disposable {
	readonly commentController: vscode.CommentController
	/** One controller per session. The key is the session id; undefined is the session that has none (the sidebar). */
	private readonly sessions = new Map<string | undefined, VscodeCommentReviewController>()
	/** The session whose explanation each comment thread belongs to */
	private readonly threadOwners = new Map<vscode.CommentThread, VscodeCommentReviewController>()
	/** The session that set up an explanation most recently. It answers replies on threads no session created. */
	private lastConfiguredSession?: VscodeCommentReviewController
	private readonly disposables: vscode.Disposable[] = []

	constructor() {
		// Create the comment controller
		this.commentController = vscode.comments.createCommentController(
			ExtensionRegistryInfo.commentController,
			"Cline AI Review",
		)

		// Configure options for the reply input
		this.commentController.options = {
			placeHolder: "Ask a question about this code...",
			prompt: "Reply to Cline",
		}

		// Configure the commenting range provider (optional - allows commenting on any line)
		this.commentController.commentingRangeProvider = {
			provideCommentingRanges: (document: vscode.TextDocument, _token: vscode.CancellationToken): vscode.Range[] => {
				// Allow commenting on any line in the document
				const lineCount = document.lineCount
				return [new vscode.Range(0, 0, lineCount - 1, 0)]
			},
		}

		// Register reply command - this is called when user clicks the Reply button
		this.disposables.push(
			vscode.commands.registerCommand(ExtensionRegistryInfo.commands.ReviewReply, async (reply: vscode.CommentReply) => {
				await this.handleReply(reply)
			}),
		)

		// Register add to chat command - sends the conversation to Cline's main chat
		this.disposables.push(
			vscode.commands.registerCommand(
				ExtensionRegistryInfo.commands.ReviewAddToChat,
				async (thread: vscode.CommentThread) => {
					await this.handleAddToChat(thread)
				},
			),
		)
	}

	/**
	 * The controller that holds a session's comments, created on first use
	 */
	sessionFor(sessionId: string | undefined): VscodeCommentReviewController {
		let session = this.sessions.get(sessionId)
		if (!session) {
			session = new VscodeCommentReviewController(this, sessionId)
			this.sessions.set(sessionId, session)
		}
		return session
	}

	findSession(sessionId: string | undefined): VscodeCommentReviewController | undefined {
		return this.sessions.get(sessionId)
	}

	/**
	 * Stop routing to a session whose controller has been disposed
	 */
	forgetSession(session: VscodeCommentReviewController): void {
		if (this.sessions.get(session.sessionId) === session) {
			this.sessions.delete(session.sessionId)
		}
		if (this.lastConfiguredSession === session) {
			this.lastConfiguredSession = undefined
		}
	}

	claimThread(thread: vscode.CommentThread, session: VscodeCommentReviewController): void {
		this.threadOwners.set(thread, session)
	}

	releaseThread(thread: vscode.CommentThread): void {
		this.threadOwners.delete(thread)
	}

	noteConfigured(session: VscodeCommentReviewController): void {
		this.lastConfiguredSession = session
	}

	/**
	 * Handle a reply from the user: the session that created the thread answers it
	 */
	private async handleReply(reply: vscode.CommentReply): Promise<void> {
		// The user can also start a thread of their own on any line; no session created that one
		const session = this.threadOwners.get(reply.thread) ?? this.lastConfiguredSession
		if (session) {
			await session.handleReply(reply)
			return
		}
		// Nothing can answer, so only show what the user wrote
		const userComment: vscode.Comment = {
			body: new vscode.MarkdownString(reply.text),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "You",
			},
		}
		reply.thread.comments = [...reply.thread.comments, userComment]
	}

	/**
	 * Handle adding the thread conversation to Cline's main chat
	 */
	private async handleAddToChat(thread: vscode.CommentThread): Promise<void> {
		const owner = this.threadOwners.get(thread)
		if (owner) {
			await owner.handleAddToChat(thread)
			return
		}
		// A thread no session created is not tied to one, so the text goes to the session the user last used
		await sendAddToInputEvent(describeThreadForChat(thread, thread.uri.fsPath), lastActiveController())
	}

	dispose(): void {
		for (const session of [...this.sessions.values()]) {
			session.dispose()
		}
		this.commentController.dispose()
		for (const disposable of this.disposables) {
			disposable.dispose()
		}
	}
}

/**
 * VS Code implementation of CommentReviewController.
 *
 * Uses VS Code's Comment API to create inline comment threads on files.
 * Comments appear in VS Code's Comments Panel and inline in editors.
 *
 * There is one instance per session (the sidebar or an editor tab). It holds only that session's
 * comment threads, streaming comment and reply handler, so two sessions explaining changes at the
 * same time neither clear each other's comments nor write into each other's thread.
 */
export class VscodeCommentReviewController extends CommentReviewController implements vscode.Disposable {
	private threads: Map<string, vscode.CommentThread> = new Map()
	/** Maps thread to its absolute file path (needed because virtual URIs don't contain the full path) */
	private threadFilePaths: Map<vscode.CommentThread, string> = new Map()
	private onReplyCallback?: OnReplyCallback
	private isDisposed = false

	/** The currently streaming comment thread */
	private streamingThread: vscode.CommentThread | null = null
	private streamingContent: string = ""

	constructor(
		private readonly host: VscodeCommentReviewHost,
		/** Session these comments belong to; undefined for the session that has no id (the sidebar) */
		readonly sessionId?: string,
	) {
		super()
	}

	/**
	 * Set the callback for handling user replies
	 */
	setOnReplyCallback(callback: OnReplyCallback): void {
		this.onReplyCallback = callback
		this.host.noteConfigured(this)
	}

	/**
	 * Ensure the comments.openView setting is set to "never" to prevent
	 * the Comments panel from auto-opening when comments are added.
	 */
	async ensureCommentsViewDisabled(): Promise<void> {
		const config = vscode.workspace.getConfiguration("comments")
		const currentValue = config.get<string>("openView")
		if (currentValue !== "never") {
			await config.update("openView", "never", vscode.ConfigurationTarget.Global)
		}
	}

	/**
	 * Add a review comment to a file
	 */
	addReviewComment(comment: ReviewComment): void {
		// The session was closed while its explanation was still being generated
		if (this.isDisposed) {
			return
		}
		// Use virtual diff URI if relativePath and fileContent are provided
		// This allows comments to attach to the diff view's virtual documents
		let uri: vscode.Uri
		if (comment.relativePath && comment.fileContent !== undefined) {
			uri = vscode.Uri.parse(`${DIFF_VIEW_URI_SCHEME}:${comment.relativePath}`).with({
				query: Buffer.from(comment.fileContent).toString("base64"),
			})
		} else {
			uri = vscode.Uri.file(comment.filePath)
		}
		const range = new vscode.Range(
			new vscode.Position(comment.startLine, 0),
			new vscode.Position(comment.endLine, Number.MAX_SAFE_INTEGER),
		)

		// Create the comment object
		const commentObj: vscode.Comment = {
			body: new vscode.MarkdownString(comment.comment),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "Cline",
				iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
			},
		}

		// Create the thread
		const thread = this.host.commentController.createCommentThread(uri, range, [commentObj])

		// Configure thread
		thread.canReply = true
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded

		// Store for later management
		const threadKey = this.getThreadKey(comment.filePath, comment.startLine, comment.endLine)
		this.threads.set(threadKey, thread)
		// Store absolute file path for reply handling (virtual URIs don't contain the full path)
		this.threadFilePaths.set(thread, comment.filePath)
		this.host.claimThread(thread, this)
	}

	/**
	 * Start a streaming review comment - creates the thread immediately with placeholder text
	 * @param revealComment - If true, opens the document and scrolls to show the comment (default: false)
	 */
	startStreamingComment(
		filePath: string,
		startLine: number,
		endLine: number,
		relativePath?: string,
		fileContent?: string,
		revealComment: boolean = false,
	): void {
		// The session was closed while its explanation was still being generated
		if (this.isDisposed) {
			return
		}
		// Use virtual diff URI if relativePath and fileContent are provided
		let uri: vscode.Uri
		if (relativePath && fileContent !== undefined) {
			uri = vscode.Uri.parse(`${DIFF_VIEW_URI_SCHEME}:${relativePath}`).with({
				query: Buffer.from(fileContent).toString("base64"),
			})
		} else {
			uri = vscode.Uri.file(filePath)
		}
		const range = new vscode.Range(new vscode.Position(startLine, 0), new vscode.Position(endLine, Number.MAX_SAFE_INTEGER))

		// Create with placeholder
		const commentObj: vscode.Comment = {
			body: new vscode.MarkdownString("_Thinking..._"),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "Cline",
				iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
			},
		}

		// Create the thread
		const thread = this.host.commentController.createCommentThread(uri, range, [commentObj])
		thread.canReply = true
		thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded

		// Store for streaming updates
		this.streamingThread = thread
		this.streamingContent = ""

		// Store for later management
		const threadKey = this.getThreadKey(filePath, startLine, endLine)
		this.threads.set(threadKey, thread)
		this.threadFilePaths.set(thread, filePath)
		this.host.claimThread(thread, this)

		// Open the virtual document and scroll to show the comment in center (only if requested)
		if (revealComment) {
			this.revealCommentInDocument(thread)
		}
	}

	/**
	 * Open the document containing the comment and scroll to show it in center.
	 * This is used during streaming to show each comment as it's added.
	 */
	private async revealCommentInDocument(thread: vscode.CommentThread): Promise<void> {
		try {
			// Open the document (works with virtual URIs)
			const doc = await vscode.workspace.openTextDocument(thread.uri)

			// Show the document and scroll to the comment
			// Use the start of the range so the comment appears in center (not the code block)
			const commentPosition = new vscode.Range(thread.range.start, thread.range.start)
			const editor = await vscode.window.showTextDocument(doc, {
				selection: commentPosition,
				preserveFocus: false,
				preview: true,
			})

			// Reveal with the start position in center so the comment bubble is visible
			editor.revealRange(commentPosition, vscode.TextEditorRevealType.InCenter)
		} catch (error) {
			// Ignore errors - this is not critical
			Logger.error("[VscodeCommentReviewController] Error revealing comment:", error)
		}
	}

	/**
	 * Append text to the currently streaming comment
	 */
	appendToStreamingComment(chunk: string): void {
		if (!this.streamingThread) {
			return
		}

		this.streamingContent += chunk

		// Update the comment body - reassigning comments triggers VS Code to refresh the UI
		const commentObj: vscode.Comment = {
			body: new vscode.MarkdownString(this.streamingContent || "_Thinking..._"),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "Cline",
				iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
			},
		}
		// Create a new array to ensure VS Code detects the change
		this.streamingThread.comments = [...[commentObj]]
	}

	/**
	 * End the current streaming comment
	 */
	endStreamingComment(): void {
		if (!this.streamingThread) {
			return
		}

		// Finalize with trimmed content
		const finalContent = this.streamingContent.trim() || "_No comment generated_"
		const commentObj: vscode.Comment = {
			body: new vscode.MarkdownString(finalContent),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "Cline",
				iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
			},
		}
		this.streamingThread.comments = [commentObj]

		// Clear streaming state
		this.streamingThread = null
		this.streamingContent = ""
	}

	/**
	 * Add multiple review comments at once
	 */
	addReviewComments(comments: ReviewComment[]): void {
		comments.forEach((comment) => this.addReviewComment(comment))
	}

	/**
	 * Clear all review comments of this session
	 */
	clearAllComments(): void {
		for (const thread of this.threads.values()) {
			this.threadFilePaths.delete(thread)
			this.host.releaseThread(thread)
			thread.dispose()
		}
		this.threads.clear()
	}

	/**
	 * Clear this session's comments for a specific file
	 */
	clearCommentsForFile(filePath: string): void {
		const keysToRemove: string[] = []
		for (const [key, thread] of this.threads.entries()) {
			if (key.startsWith(filePath + ":")) {
				this.threadFilePaths.delete(thread)
				this.host.releaseThread(thread)
				thread.dispose()
				keysToRemove.push(key)
			}
		}
		for (const key of keysToRemove) {
			this.threads.delete(key)
		}
	}

	/**
	 * Get the number of active comment threads of this session
	 */
	getThreadCount(): number {
		return this.threads.size
	}

	/**
	 * Handle a reply from the user. Called for the threads of this session.
	 */
	async handleReply(reply: vscode.CommentReply): Promise<void> {
		const thread = reply.thread
		const replyText = reply.text

		// Add user's reply to the thread immediately
		const userComment: vscode.Comment = {
			body: new vscode.MarkdownString(replyText),
			mode: vscode.CommentMode.Preview,
			author: {
				name: "You",
			},
		}
		thread.comments = [...thread.comments, userComment]

		// If we have a callback, get AI response
		if (this.onReplyCallback) {
			// Use stored absolute path (virtual URIs don't contain the full path)
			const filePath = this.threadFilePaths.get(thread) || thread.uri.fsPath
			const startLine = thread.range.start.line
			const endLine = thread.range.end.line

			// Collect existing comments for context (exclude the user's reply we just added)
			const existingComments = thread.comments.slice(0, -1).map((c) => {
				const author = c.author.name
				const body = typeof c.body === "string" ? c.body : c.body.value
				return `${author}: ${body}`
			})

			// Add an empty streaming comment that will be updated as chunks arrive
			let streamingContent = ""
			const updateStreamingComment = (content: string) => {
				const streamingComment: vscode.Comment = {
					body: new vscode.MarkdownString(content || "_Thinking..._"),
					mode: vscode.CommentMode.Preview,
					author: {
						name: "Cline",
						iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
					},
				}
				thread.comments = [...thread.comments.slice(0, -1), streamingComment]
			}

			// Add initial thinking placeholder
			const thinkingComment: vscode.Comment = {
				body: new vscode.MarkdownString("_Thinking..._"),
				mode: vscode.CommentMode.Preview,
				author: {
					name: "Cline",
					iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
				},
			}
			thread.comments = [...thread.comments, thinkingComment]

			// Fire off the AI request with streaming callback
			this.onReplyCallback(filePath, startLine, endLine, replyText, existingComments, (chunk) => {
				// Append chunk and update the comment
				streamingContent += chunk
				updateStreamingComment(streamingContent)
			})
				.then(() => {
					// Ensure final content is displayed
					if (streamingContent) {
						updateStreamingComment(streamingContent)
					}
				})
				.catch((error) => {
					// Show error
					const errorComment: vscode.Comment = {
						body: new vscode.MarkdownString(
							`_Error getting response: ${error instanceof Error ? error.message : "Unknown error"}_`,
						),
						mode: vscode.CommentMode.Preview,
						author: {
							name: "Cline",
							iconPath: vscode.Uri.parse(CLINE_AVATAR_URL),
						},
					}
					thread.comments = [...thread.comments.slice(0, -1), errorComment]
				})
		}
	}

	/**
	 * Handle adding the thread conversation to Cline's main chat. Called for the threads of this session.
	 */
	async handleAddToChat(thread: vscode.CommentThread): Promise<void> {
		const filePath = this.threadFilePaths.get(thread) || thread.uri.fsPath
		// The conversation continues in the session the explanation was made for, which has its context
		await sendAddToInputEvent(describeThreadForChat(thread, filePath), this.findChatController())
	}

	/**
	 * The controller of this session, or of the session the user last used when this one is no longer open
	 */
	private findChatController(): Controller | undefined {
		try {
			const owner =
				this.sessionId === undefined
					? WebviewProvider.getInstance()
					: WebviewProvider.getInstanceBySessionId(this.sessionId)
			if (owner) {
				return owner.controller
			}
		} catch {
			// No primary session exists
		}
		return lastActiveController()
	}

	private getThreadKey(filePath: string, startLine: number, endLine: number): string {
		return `${filePath}:${startLine}:${endLine}`
	}

	/**
	 * Close all tabs that use the cline-diff URI scheme (both diff views and regular text documents)
	 */
	async closeDiffViews(): Promise<void> {
		const tabs = vscode.window.tabGroups.all
			.flatMap((tg) => tg.tabs)
			.filter((tab) => {
				// Check for diff view tabs
				if (tab.input instanceof vscode.TabInputTextDiff && tab.input?.original?.scheme === DIFF_VIEW_URI_SCHEME) {
					return true
				}
				// Check for regular text document tabs with cline-diff scheme (opened during comment reveal)
				if (tab.input instanceof vscode.TabInputText && tab.input?.uri?.scheme === DIFF_VIEW_URI_SCHEME) {
					return true
				}
				return false
			})
		for (const tab of tabs) {
			try {
				await vscode.window.tabGroups.close(tab)
			} catch (error) {
				// Tab might already be closed
				Logger.warn("Failed to close diff tab:", error)
			}
		}
	}

	/**
	 * Remove this session's comments and stop accepting new ones.
	 * The comment controller and commands shared with other sessions stay in place.
	 */
	dispose(): void {
		this.isDisposed = true
		this.clearAllComments()
		this.streamingThread = null
		this.streamingContent = ""
		this.onReplyCallback = undefined
		this.host.forgetSession(this)
	}
}

// What every session's comments share, created with the first comment controller
let host: VscodeCommentReviewHost | undefined

/**
 * Get or create the VscodeCommentReviewController of a session
 * @param sessionId The session the comments are for; omit for the session that has no id (the sidebar)
 */
export function getVscodeCommentReviewController(sessionId?: string): VscodeCommentReviewController {
	if (!host) {
		host = new VscodeCommentReviewHost()
	}
	return host.sessionFor(sessionId)
}

/**
 * Remove the comments of a session that has been closed
 */
export function releaseVscodeCommentReviewSession(sessionId?: string): void {
	host?.findSession(sessionId)?.dispose()
}

/**
 * Dispose the comment controllers of every session and what they share
 */
export function disposeVscodeCommentReviewController(): void {
	if (host) {
		host.dispose()
		host = undefined
	}
}
