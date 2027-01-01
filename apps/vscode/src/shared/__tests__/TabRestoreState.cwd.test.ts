import { strict as assert } from "node:assert"
import { describe, it } from "mocha"
import { hasSavedCwd, parseTabRestoreState, TAB_RESTORE_STATE_VERSION } from "../TabRestoreState"

// Saved state of a tab that was opened on a folder
const saved = (cwd: unknown) => ({
	version: TAB_RESTORE_STATE_VERSION,
	sessionId: "tab-123e4567-e89b-42d3-a456-426614174000",
	overrides: {},
	cwd,
})

describe("parseTabRestoreState working directory", () => {
	it("keeps an absolute folder", () => {
		for (const cwd of ["/home/me/project", "C:\\Users\\me\\project", "D:/work", "\\\\server\\share\\project"]) {
			assert.equal(parseTabRestoreState(saved(cwd))?.cwd, cwd)
		}
	})

	it("drops a relative folder and still restores the rest", () => {
		for (const cwd of [".", "..", "../other", "project/sub", "C:project", "~/project"]) {
			const restored = parseTabRestoreState(saved(cwd))
			assert.ok(restored, `state with folder ${cwd} should still be restored`)
			assert.equal("cwd" in restored, false, `folder ${cwd} should be dropped`)
		}
	})

	it("drops a folder that is not a usable path and still restores the rest", () => {
		const tooLong = `/${"a".repeat(4096)}`
		for (const cwd of [undefined, null, 7, {}, "", "/home/me/pro\0ject", tooLong]) {
			const label = String(cwd).slice(0, 40)
			const restored = parseTabRestoreState(saved(cwd))
			assert.ok(restored, `state with folder ${label} should still be restored`)
			assert.equal("cwd" in restored, false, `folder ${label} should be dropped`)
		}
	})

	it("keeps a folder of the longest accepted length", () => {
		const cwd = `/${"a".repeat(4095)}`
		assert.equal(parseTabRestoreState(saved(cwd))?.cwd, cwd)
	})
})

describe("hasSavedCwd", () => {
	it("is true when the saved state names a folder, usable or not", () => {
		for (const cwd of ["/home/me/project", "../other", ".", "", 7, null, {}]) {
			assert.equal(hasSavedCwd(saved(cwd)), true, `folder ${JSON.stringify(cwd)}`)
		}
	})

	it("is false when the saved state names no folder", () => {
		// A tab that works in the window's workspace saves no folder
		const { cwd: _cwd, ...withoutFolder } = saved("/home/me/project")
		assert.equal(hasSavedCwd(withoutFolder), false)
		assert.equal(hasSavedCwd(saved(undefined)), false)
		assert.equal(hasSavedCwd(JSON.parse(JSON.stringify(saved(undefined)))), false)
	})

	it("is false when there is no saved state to read", () => {
		for (const value of [undefined, null, "tab-1", 1, [], [saved("/home/me/project")]]) {
			assert.equal(hasSavedCwd(value), false)
		}
	})
})
