import { EmptyRequest } from "@shared/proto/cline/common"
import { WorktreeDefaults } from "@shared/proto/cline/worktree"
import { getWorkspacePath } from "@utils/path"
import path from "path"
import { getDocumentsPath } from "@/core/storage/disk"
import { Controller } from ".."
import { getSessionCwd } from "../session-cwd"

/**
 * Generates a random suffix for worktree names
 * Returns a 5-character alphanumeric string
 */
function generateRandomSuffix(): string {
	const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
	let result = ""
	for (let i = 0; i < 5; i++) {
		result += chars.charAt(Math.floor(Math.random() * chars.length))
	}
	return result
}

/**
 * Gets suggested defaults for creating a new worktree
 * @param controller The controller instance
 * @param request Empty request
 * @returns WorktreeDefaults with suggested branch name and path
 */
export async function getWorktreeDefaults(controller: Controller, _request: EmptyRequest): Promise<WorktreeDefaults> {
	const suffix = generateRandomSuffix()

	// Generate suggested branch name
	const suggestedBranch = `worktree/cline-${suffix}`

	// Generate suggested path in Documents/Cline/Worktrees/<project-name>-<suffix>
	const documentsPath = await getDocumentsPath()
	// A session with its own working directory manages the repository in that directory
	const cwd = getSessionCwd(controller) || (await getWorkspacePath())

	// Get project name from workspace path
	let projectName = "project"
	if (cwd) {
		projectName = path.basename(cwd)
	}

	const suggestedPath = path.join(documentsPath, "EverCline", "Worktrees", `${projectName}-${suffix}`)

	return WorktreeDefaults.create({
		suggestedBranch,
		suggestedPath,
	})
}
