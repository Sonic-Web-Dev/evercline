import { strict as assert } from "node:assert"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import { ExplainChangesRequest } from "@shared/proto/cline/task"
import { ClineDefaultTool } from "@shared/tools"
import { afterEach, describe, it } from "mocha"
import { simpleGit } from "simple-git"
import sinon from "sinon"
import * as coreApi from "@/core/api"
import { TaskState } from "@/core/task/TaskState"
import { GenerateExplanationToolHandler } from "@/core/task/tools/handlers/GenerateExplanationToolHandler"
import type { TaskConfig } from "@/core/task/tools/types/TaskConfig"
import { HostProvider } from "@/hosts/host-provider"
import type { Controller } from "../../index"
import { explainChanges } from "../explainChanges"

const temporaryDirs: string[] = []

// Tests that run git get more time than the default
const GIT_TEST_TIMEOUT_MS = 20_000

// The host as an explanation uses it. Returns the stub that is asked for a session's comment controller.
function installHost() {
	const commentController = {
		clearAllComments: sinon.spy(),
		ensureCommentsViewDisabled: sinon.stub().resolves(),
		setOnReplyCallback: sinon.spy(),
		startStreamingComment: sinon.spy(),
		appendToStreamingComment: sinon.spy(),
		endStreamingComment: sinon.spy(),
		closeDiffViews: sinon.stub().resolves(),
	}
	const createCommentReviewController = sinon.stub().returns(commentController)
	sinon.stub(HostProvider, "get").returns({ createCommentReviewController } as unknown as HostProvider)
	sinon.stub(HostProvider, "diff").get(() => ({ openMultiFileDiff: sinon.stub().resolves({}) }))
	sinon.stub(HostProvider, "window").get(() => ({ showMessage: sinon.stub().resolves({}) }))
	// The explanation itself is not under test: the model returns nothing
	sinon.stub(coreApi, "buildApiHandler").returns({ createMessage: async function* () {} } as never)
	return { createCommentReviewController, commentController }
}

// A session whose task has one changed file between two checkpoints
function controllerWithChanges(sessionId: string | undefined): Controller {
	const messages = [
		{ ts: 1, say: "checkpoint_created", lastCheckpointHash: "first" },
		{ ts: 2, say: "completion_result", lastCheckpointHash: "second" },
	]
	const messageStateHandler = { getClineMessages: () => messages, getApiConversationHistory: () => [] }
	const checkpointTracker = {
		getDiffSet: sinon.stub().resolves([{ relativePath: "a.ts", absolutePath: "/repo/a.ts", before: "old", after: "new" }]),
	}
	return {
		task: {
			taskState: new TaskState(),
			checkpointManager: {
				config: { enableCheckpoints: true },
				services: { messageStateHandler },
				state: { checkpointTracker },
			},
		},
		stateManager: { getApiConfiguration: () => ({}), getSessionId: () => sessionId },
	} as unknown as Controller
}

// A real git repository with one commit and one uncommitted change
async function makeRepoWithChange(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "evercline-explain-session-")))
	temporaryDirs.push(dir)
	const repo = simpleGit(dir)
	await repo.init()
	await repo.addConfig("user.name", "Test")
	await repo.addConfig("user.email", "test@example.com")
	await repo.addConfig("commit.gpgsign", "false")
	await fs.writeFile(path.join(dir, "a.txt"), "one")
	await repo.add(".")
	await repo.commit("first")
	await fs.writeFile(path.join(dir, "a.txt"), "two")
	return dir
}

describe("Explaining changes in a session", () => {
	afterEach(async () => {
		sinon.restore()
		for (const dir of temporaryDirs.splice(0)) {
			await fs.rm(dir, { recursive: true, force: true })
		}
	})

	it("puts the comments of the Explain Changes button in the comment controller of the session that asked", async () => {
		const { createCommentReviewController, commentController } = installHost()

		await explainChanges(controllerWithChanges("tab-1"), ExplainChangesRequest.create({ messageTs: 2 }))

		sinon.assert.calledOnceWithExactly(createCommentReviewController, "tab-1")
		// Only that session's earlier comments are cleared
		sinon.assert.calledOnce(commentController.clearAllComments)

		// The sidebar has no session id of its own
		await explainChanges(controllerWithChanges(undefined), ExplainChangesRequest.create({ messageTs: 2 }))
		assert.deepEqual(createCommentReviewController.secondCall.args, [undefined])
	})

	it("puts the comments of the generate_explanation tool in the comment controller of the session the task runs in", async () => {
		const { createCommentReviewController } = installHost()
		const dir = await makeRepoWithChange()
		const config = {
			cwd: dir,
			taskState: new TaskState(),
			callbacks: { say: sinon.stub().resolves(undefined) },
			services: { stateManager: { getApiConfiguration: () => ({}), getSessionId: () => "tab-1" } },
			messageState: { getApiConversationHistory: () => [] },
		} as unknown as TaskConfig
		const block = {
			type: "tool_use",
			name: ClineDefaultTool.GENERATE_EXPLANATION,
			params: { title: "Changes", from_ref: "HEAD" },
			partial: false,
		} as unknown as ToolUse

		const result = await new GenerateExplanationToolHandler().execute(config, block)

		assert.match(String(result), /for 1 changed file/)
		sinon.assert.calledOnceWithExactly(createCommentReviewController, "tab-1")
	}).timeout(GIT_TEST_TIMEOUT_MS)
})
