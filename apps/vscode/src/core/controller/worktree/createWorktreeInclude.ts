import { CreateWorktreeIncludeRequest, WorktreeResult } from "@shared/proto/cline/worktree"
import { getWorkspacePath } from "@utils/path"
import * as fs from "fs/promises"
import * as path from "path"
import { Controller } from ".."
import { getSessionCwd } from "../session-cwd"

/**
 * Creates a .worktreeinclude file with the provided content
 * @param controller The controller instance
 * @param request The request containing the file content
 * @returns WorktreeResult with success status
 */
export async function createWorktreeInclude(
	controller: Controller,
	request: CreateWorktreeIncludeRequest,
): Promise<WorktreeResult> {
	// A session with its own working directory manages the repository in that directory
	const cwd = getSessionCwd(controller) || (await getWorkspacePath())
	if (!cwd) {
		return WorktreeResult.create({
			success: false,
			message: "No workspace folder open",
		})
	}

	try {
		const filePath = path.join(cwd, ".worktreeinclude")
		await fs.writeFile(filePath, request.content, "utf-8")

		return WorktreeResult.create({
			success: true,
			message: "Created .worktreeinclude file",
		})
	} catch (error) {
		return WorktreeResult.create({
			success: false,
			message: `Failed to create .worktreeinclude: ${error instanceof Error ? error.message : String(error)}`,
		})
	}
}
