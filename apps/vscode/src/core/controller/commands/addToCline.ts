import { getFileMentionFromPath } from "@/core/mentions"
import { singleFileDiagnosticsToProblemsString } from "@/integrations/diagnostics"
import { telemetryService } from "@/services/telemetry"
import { CommandContext, Empty } from "@/shared/proto/index.cline"
import { Logger } from "@/shared/services/Logger"
import { Controller } from "../index"
import { getSessionCwd } from "../session-cwd"
import { sendAddToInputEvent } from "../ui/subscribeToAddToInput"

// 'Add to Cline' context menu in editor and code action
// Inserts the selected code into the chat.
export async function addToCline(controller: Controller, request: CommandContext, notebookContext?: string): Promise<Empty> {
	if (!request.selectedText?.trim() && !notebookContext) {
		Logger.log("❌ No text selected and no notebook context - returning early")
		return {}
	}

	// Bind notebook feedback before resolving file mentions or diagnostics.
	const task = controller.task
	const identity = task?.getPendingAskIdentity()
	const filePath = request.filePath || ""
	// A session with its own working directory writes paths relative to that directory
	const sessionCwd = getSessionCwd(controller)
	const fileMention = await getFileMentionFromPath(filePath, sessionCwd)

	let input = `${fileMention}\n\`\`\`\n${request.selectedText}\n\`\`\``

	// Add notebook context if provided (includes cell JSON)
	if (notebookContext) {
		Logger.log("Adding notebook context for enhanced editing")
		input += `\n${notebookContext}`
	}

	if (request.diagnostics.length) {
		const problemsString = await singleFileDiagnosticsToProblemsString(filePath, request.diagnostics, sessionCwd)
		input += `\nProblems:\n${problemsString}`
	}

	// Notebooks send immediately, regular adds just fill input
	if (notebookContext && task) {
		if (controller.task === task) {
			await task.handleWebviewAskResponse("messageResponse", input, undefined, undefined, identity)
		}
	} else if (notebookContext) {
		if (!controller.task) {
			await controller.initTask(input)
		}
	} else {
		await sendAddToInputEvent(input, controller)
	}

	Logger.log("addToCline", request.selectedText, filePath, request.language)
	telemetryService.captureButtonClick("codeAction_addToChat", controller.task?.ulid)

	return {}
}
