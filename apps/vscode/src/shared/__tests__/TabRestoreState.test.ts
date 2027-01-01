import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { describe, it } from "mocha"
import { parseTabRestoreState, TAB_RESTORE_STATE_VERSION, type TabRestoreState } from "../TabRestoreState"

function savedState(changes: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: TAB_RESTORE_STATE_VERSION,
		sessionId: "tab-1",
		taskId: "1700000000000",
		overrides: { mode: "plan", actModeApiProvider: "openrouter" },
		...changes,
	}
}

describe("parseTabRestoreState", () => {
	it("returns what a tab saved, after a round trip through JSON", () => {
		const saved: TabRestoreState = {
			version: TAB_RESTORE_STATE_VERSION,
			sessionId: `tab-${randomUUID()}`,
			taskId: "1700000000000",
			overrides: {
				mode: "plan",
				planModeApiProvider: "openrouter",
				planModeOpenRouterModelId: "some/model",
				planModeThinkingBudgetTokens: 2048,
			},
		}

		assert.deepEqual(parseTabRestoreState(JSON.parse(JSON.stringify(saved))), saved)
	})

	it("accepts a tab that had no task and no overrides", () => {
		assert.deepEqual(parseTabRestoreState({ version: TAB_RESTORE_STATE_VERSION, sessionId: "tab-1" }), {
			version: TAB_RESTORE_STATE_VERSION,
			sessionId: "tab-1",
			taskId: undefined,
			overrides: {},
		})
	})

	it("rejects a value that is not saved tab state", () => {
		for (const value of [undefined, null, "tab-1", 1, [], [savedState()]]) {
			assert.equal(parseTabRestoreState(value), undefined)
		}
	})

	it("rejects state written by another version", () => {
		assert.equal(parseTabRestoreState(savedState({ version: TAB_RESTORE_STATE_VERSION + 1 })), undefined)
		assert.equal(parseTabRestoreState(savedState({ version: undefined })), undefined)
	})

	it("rejects a session id that is not a tab session id", () => {
		for (const sessionId of [undefined, 7, "", "primary", "tab-", "tab-../other", "tab-a b", `tab-${"a".repeat(65)}`]) {
			assert.equal(parseTabRestoreState(savedState({ sessionId })), undefined, `session id ${String(sessionId)}`)
		}
	})

	it("leaves out a task id that is not a non-empty string", () => {
		assert.equal(parseTabRestoreState(savedState({ taskId: "" }))?.taskId, undefined)
		assert.equal(parseTabRestoreState(savedState({ taskId: 1700000000000 }))?.taskId, undefined)
	})

	it("keeps only the mode and model settings from the overrides", () => {
		const restored = parseTabRestoreState(
			savedState({
				overrides: {
					mode: "act",
					actModeApiModelId: "model-b",
					// Global settings and secrets are never a tab's own
					yoloModeToggled: true,
					autoApprovalSettings: { enabled: true },
					openRouterApiKey: "secret",
					notASetting: "x",
				},
			}),
		)

		assert.deepEqual(restored?.overrides, { mode: "act", actModeApiModelId: "model-b" })
	})

	it("leaves out a mode that is not plan or act", () => {
		const restored = parseTabRestoreState(savedState({ overrides: { mode: "yolo", actModeApiModelId: "model-b" } }))

		assert.deepEqual(restored?.overrides, { actModeApiModelId: "model-b" })
	})

	it("treats overrides that are not an object as no overrides", () => {
		for (const overrides of [undefined, null, "mode", ["mode"]]) {
			assert.deepEqual(parseTabRestoreState(savedState({ overrides }))?.overrides, {})
		}
	})
})
