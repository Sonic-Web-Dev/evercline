import { RelativePaths, RelativePathsRequest } from "@shared/proto/cline/file"
import * as path from "path"
import { URI } from "vscode-uri"
import { Logger } from "@/shared/services/Logger"
import { isDirectory } from "@/utils/fs"
import { asRelativePath, isLocatedInPath } from "@/utils/path"
import { Controller } from ".."
import { getSessionCwd } from "../session-cwd"

/**
 * Converts a list of URIs to workspace-relative paths
 * @param controller The controller instance
 * @param request The request containing URIs to convert
 * @returns Response with resolved relative paths
 */
export async function getRelativePaths(controller: Controller, request: RelativePathsRequest): Promise<RelativePaths> {
	// A session with its own working directory resolves mentions against that directory
	const sessionCwd = getSessionCwd(controller)
	const result = []
	for (const uriString of request.uris) {
		try {
			result.push(await getRelativePath(uriString, sessionCwd))
		} catch (error) {
			Logger.error(`Error calculating relative path for ${uriString}:`, error)
		}
	}
	return RelativePaths.create({ paths: result })
}

async function getRelativePath(uriString: string, sessionCwd?: string): Promise<string> {
	const filePath = URI.parse(uriString, true).fsPath
	let relativePath: string
	if (sessionCwd) {
		// Paths outside the session's directory stay absolute and are rejected below
		relativePath = isLocatedInPath(sessionCwd, filePath) ? path.relative(sessionCwd, filePath) : filePath
	} else {
		relativePath = await asRelativePath(filePath)
	}

	// If the path is still absolute, it's outside the workspace
	if (path.isAbsolute(relativePath)) {
		throw new Error(`Dropped file ${relativePath} is outside the workspace.`)
	}

	let result = "/" + relativePath.replace(/\\/g, "/")
	if (await isDirectory(filePath)) {
		result += "/"
	}
	return result
}
