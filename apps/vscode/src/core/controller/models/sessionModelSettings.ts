import type { Settings, SettingsKey } from "@shared/storage/state-keys"
import type { Controller } from "../index"

/**
 * Store settings that describe a selected model (its model info, a refreshed model id,
 * its reasoning effort) in the same place as the model selection they belong to.
 *
 * An editor tab can override the model. Data about that model must then stay in the tab too:
 * writing it to global state would attach one model's details to another model's id for every
 * other session. When the tab follows the inherited model, the data is written to global state,
 * exactly as the sidebar writes it, so the tab does not gain an override the user never chose.
 *
 * The destination is decided once for the whole batch, before anything is written.
 *
 * @param controller The controller of the session the settings were resolved for
 * @param modelIdKey The setting that holds the model selection these values belong to
 * @param updates The settings to write
 */
export function setSettingsFollowingModel(controller: Controller, modelIdKey: SettingsKey, updates: Partial<Settings>): void {
	// Only an editor tab holds overrides; for every other session this is empty
	const overrides = controller.stateManager.getScopeOverrides?.() ?? {}
	if (Object.hasOwn(overrides, modelIdKey)) {
		controller.stateManager.setScopedSettingsBatch(updates)
	} else {
		controller.stateManager.setGlobalStateBatch(updates)
	}
}

/**
 * Single-setting form of setSettingsFollowingModel().
 *
 * @param controller The controller of the session the setting was resolved for
 * @param modelIdKey The setting that holds the model selection this value belongs to
 * @param key The setting to write
 * @param value The value to write
 */
export function setSettingFollowingModel<K extends keyof Settings>(
	controller: Controller,
	modelIdKey: SettingsKey,
	key: K,
	value: Settings[K],
): void {
	const updates: Partial<Settings> = {}
	updates[key] = value
	setSettingsFollowingModel(controller, modelIdKey, updates)
}
