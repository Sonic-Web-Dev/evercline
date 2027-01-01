import { Empty, StringRequest } from "@shared/proto/cline/common"
import { openMention as coreOpenMention } from "../../mentions"
import { Controller } from ".."
import { getSessionCwd } from "../session-cwd"

/**
 * Opens a mention (file path, problem, terminal, or URL)
 * @param controller The controller instance
 * @param request The string request containing the mention text
 * @returns Empty response
 */
export async function openMention(controller: Controller, request: StringRequest): Promise<Empty> {
	// File mentions in a session's chat are relative to that session's working directory
	coreOpenMention(request.value, getSessionCwd(controller))
	return Empty.create()
}
