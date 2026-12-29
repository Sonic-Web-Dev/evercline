import { expect } from "@playwright/test"
import { E2ETestHelper, e2e } from "./utils/helpers"

// Test for setting up an API provider from the welcome view
e2e("Views - can set up API keys and navigate to Settings from Chat", async ({ sidebar }) => {
	// Verify initial state: the welcome view asks for an API provider and cannot be completed yet
	const letsGoButton = sidebar.getByRole("button", { name: "Let's go!" })
	await expect(sidebar.getByText("Welcome to EverCline")).toBeVisible()
	await expect(letsGoButton).toBeVisible()
	await expect(letsGoButton).toBeDisabled()

	const providerSelectorInput = sidebar.getByTestId("provider-selector-input")

	// Verify provider selector is visible
	await expect(providerSelectorInput).toBeVisible()

	// Test the OpenAI Compatible provider option
	await providerSelectorInput.click({ delay: 100 })
	// Wait for dropdown to appear and find the OpenAI Compatible option
	await expect(sidebar.getByTestId("provider-option-openai")).toBeVisible()
	await sidebar.getByTestId("provider-option-openai").click({ delay: 100 })
	await expect(sidebar.getByRole("textbox", { name: "OpenAI Compatible API Key" })).toBeVisible()
	await expect(sidebar.getByRole("textbox", { name: "Model ID" })).toBeVisible()
	await expect(letsGoButton).toBeDisabled()

	// Switch to OpenRouter and complete setup
	await providerSelectorInput.click({ delay: 100 })
	await sidebar.getByTestId("provider-option-openrouter").click({ delay: 100 })

	const apiKeyInput = sidebar.getByRole("textbox", {
		name: "OpenRouter API Key",
	})
	await E2ETestHelper.fillProviderField(sidebar, apiKeyInput, "test-api-key")
	await expect(letsGoButton).toBeEnabled()
	await letsGoButton.click({ delay: 100 })

	await expect(letsGoButton).not.toBeVisible()

	// Verify start up page is no longer visible
	await expect(apiKeyInput).not.toBeVisible()
	await expect(providerSelectorInput).not.toBeVisible()

	// Verify you are now in the chat page after setup was completed.
	// logo container
	const logo = sidebar.locator(".size-20")
	await expect(logo).toBeVisible()
	const chatInputBox = sidebar.getByTestId("chat-input")
	await expect(chatInputBox).toBeVisible()
})
