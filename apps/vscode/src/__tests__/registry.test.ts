import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { activationEvents, contributes, name, publisher } from "../../package.json"
import { ExtensionRegistryInfo } from "../registry"

describe("legacy extension contribution identity", () => {
	it("binds every contributed command to the runtime registry", () => {
		const commands = new Set(Object.values(ExtensionRegistryInfo.commands))
		for (const contribution of contributes.commands) {
			assert.ok(commands.has(contribution.command), `Unregistered contribution: ${contribution.command}`)
			assert.ok(contribution.command.startsWith(`${name}.`), `Upstream command collision: ${contribution.command}`)
		}
		for (const menu of Object.values(contributes.menus)) {
			for (const item of menu) assert.ok(commands.has(item.command), `Menu has no runtime command: ${item.command}`)
		}
	})

	it("uses the runtime sidebar and container IDs in the manifest", () => {
		const container = `${name}-ActivityBar`
		assert.ok(contributes.viewsContainers.activitybar.some((view) => view.id === container))
		const views = contributes.views as Record<string, { id: string }[]>
		assert.ok(views[container]?.some((view) => view.id === ExtensionRegistryInfo.views.Sidebar))
		for (const menu of contributes.menus["view/title"]) {
			assert.equal(menu.when, `view == ${ExtensionRegistryInfo.views.Sidebar}`)
		}
	})

	it("offers a new tab from the sidebar and shows the tab buttons only on its own editor tabs", () => {
		const { commands, views } = ExtensionRegistryInfo
		const tabCondition = `activeWebviewPanelId == ${views.TabPanel}`
		const tabCommands = [commands.TabNewTask, commands.TabHistory, commands.TabSettings]

		assert.ok(contributes.menus["view/title"].some((menu) => menu.command === commands.OpenInNewTab))

		const tabMenus = contributes.menus["editor/title"]
		assert.deepEqual(tabMenus.map((menu) => menu.command).sort(), [...tabCommands].sort())
		for (const menu of tabMenus) assert.equal(menu.when, tabCondition)

		// The tab buttons act on the active tab, so the palette offers them only while one is active
		for (const command of tabCommands) {
			const paletteEntry = contributes.menus.commandPalette.find((item) => item.command === command)
			assert.equal(paletteEntry?.when, tabCondition, `Palette entry for ${command}`)
		}
	})

	it("activates the extension when VS Code restores one of its editor tabs", () => {
		// Without this event VS Code does not start the extension for a restored tab, and the tab stays empty
		assert.ok(activationEvents.includes(`onWebviewPanel:${ExtensionRegistryInfo.views.TabPanel}`))
	})

	it("keeps auxiliary editor contributions inside the fork identity", () => {
		assert.equal(ExtensionRegistryInfo.id, `${publisher}.${name}`)
		for (const menu of contributes.menus["comments/commentThread/context"]) {
			assert.equal(menu.when, `commentController == ${ExtensionRegistryInfo.commentController}`)
		}
		for (const menu of contributes.menus["scm/title"]) {
			assert.ok(menu.when.includes(ExtensionRegistryInfo.contexts.IsGeneratingCommit))
		}
	})
})
