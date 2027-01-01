import { strict as assert } from "node:assert"
import path from "node:path"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import * as vscode from "vscode"
import { HostProvider } from "@/hosts/host-provider"
import { openMultiFileDiff } from "../openMultiFileDiff"

const base64 = (text: string) => Buffer.from(text).toString("base64")

describe("openMultiFileDiff", () => {
	afterEach(() => {
		sinon.restore()
	})

	// The editor with one workspace folder open. Returns the stub that receives the "vscode.changes" command.
	function stubEditor(workspaceFolder: string) {
		sinon.stub(HostProvider, "workspace").get(() => ({
			getWorkspacePaths: async () => ({ paths: [workspaceFolder] }),
		}))
		// A virtual document URI is reduced to the two parts the diff view is built from
		sinon.stub(vscode.Uri as any, "parse").callsFake((...args: unknown[]) => ({
			with: ({ query }: { query: string }) => ({ uri: String(args[0]), query }),
		}))
		return sinon.stub(vscode.commands as any, "executeCommand").resolves()
	}

	it("labels each side with the path the task sends, wherever the file is", async () => {
		const executeCommand = stubEditor("/window-workspace")

		await openMultiFileDiff({
			title: "Changes",
			diffs: [{ filePath: "/folder/src/a.ts", relativePath: "src/a.ts", leftContent: "old", rightContent: "new" }],
		})

		const [command, title, resources] = executeCommand.firstCall.args
		assert.equal(command, "vscode.changes")
		assert.equal(title, "Changes")
		assert.equal(resources.length, 1)
		const [file, left, right] = resources[0]
		assert.equal(file.fsPath, "/folder/src/a.ts")
		assert.deepEqual(left, { uri: "cline-diff:src/a.ts", query: base64("old") })
		assert.deepEqual(right, { uri: "cline-diff:src/a.ts", query: base64("new") })
	})

	it("uses the path relative to the first workspace folder when the task sends none", async () => {
		const executeCommand = stubEditor("/window-workspace")

		await openMultiFileDiff({
			title: "Changes",
			diffs: [{ filePath: path.join("/window-workspace", "src", "b.ts"), leftContent: "old", rightContent: "new" }],
		})

		const [, left, right] = executeCommand.firstCall.args[2][0]
		assert.deepEqual(left, { uri: `cline-diff:${path.join("src", "b.ts")}`, query: base64("old") })
		assert.deepEqual(right, { uri: `cline-diff:${path.join("src", "b.ts")}`, query: base64("new") })
	})
})
