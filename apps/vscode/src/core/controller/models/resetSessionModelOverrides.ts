import { Empty, EmptyRequest } from "@shared/proto/cline/common"
import { ApiHandlerSettingsKeys } from "@shared/storage/state-keys"
import { buildApiHandler } from "@/core/api"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from "../index"

/**
 * Replaces the model settings held by the calling session with the project and global
 * ones as they are now (the sidebar's model). An editor tab takes them as a new copy of
 * its own, so later changes in the sidebar still do not reach it. For any other session
 * there is nothing to replace and the call only refreshes the webview.
 *
 * The session's Plan/Act mode is not a model setting and is left as it is.
 *
 * @param controller The controller of the session that asked for the reset
 * @param _request Empty request
 * @returns Empty response
 */
export async function resetSessionModelOverrides(controller: Controller, _request: EmptyRequest): Promise<Empty> {
	try {
		controller.stateManager.clearScopeOverrides(ApiHandlerSettingsKeys)

		// A running task keeps its handler until it is rebuilt, so rebuild it with the model taken over
		if (controller.task) {
			const currentMode = controller.stateManager.getGlobalSettingsKey("mode")
			controller.task.api = buildApiHandler(
				{ ...controller.stateManager.getApiConfiguration(), ulid: controller.task.ulid },
				currentMode,
			)
		}

		await controller.postStateToWebview()

		return Empty.create()
	} catch (error) {
		Logger.error(`Failed to reset session model overrides: ${error}`)
		throw error
	}
}
