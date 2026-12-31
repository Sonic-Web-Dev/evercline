import { expect } from "chai"
import { isClaudeOpusAdaptiveThinkingModel } from "../reasoning-support"

describe("isClaudeOpusAdaptiveThinkingModel", () => {
	it("returns false for undefined or empty model IDs", () => {
		expect(isClaudeOpusAdaptiveThinkingModel(undefined)).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("")).to.equal(false)
	})

	it("returns true for fable and mythos 5.x models", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("claude-fable-5")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-fable-5:1m")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-fable-5-2:1m")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-mythos-5")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-mythos-5-1")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-mythos-5-2")).to.equal(true)
	})

	it("returns true for Opus 4.5 through 4.8", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-5-20251101")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-6")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4.7")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-8:1m")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-4-8-opus")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-4.6-opus")).to.equal(true)
	})

	it("returns true for Opus 5.x and later, including bare major versions", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-opus-5")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-opus-5:1m")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-5-0")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-5-5")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-5-6")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-6-0")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-6")).to.equal(true)
	})

	it("handles provider prefixes and suffixes", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-opus-5-5:1m")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("us.anthropic.claude-opus-4-6-v1:0")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic/claude-opus-4.6")).to.equal(true)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-opus-4-5-20251101-v1:0")).to.equal(true)
	})

	it("returns false for Opus 4.4 and earlier, including date-stamped 4.0 IDs", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-1-20250805")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-20250514")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-opus-4-20250514-v1:0")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-opus-4-0")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-3-opus")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-3-opus-20240229")).to.equal(false)
	})

	it("returns false for non-Opus Claude models", () => {
		expect(isClaudeOpusAdaptiveThinkingModel("claude-sonnet-4-6")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("claude-haiku-5-5")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-sonnet-5-6:1m")).to.equal(false)
		expect(isClaudeOpusAdaptiveThinkingModel("anthropic.claude-haiku-5-5:1m")).to.equal(false)
	})
})
