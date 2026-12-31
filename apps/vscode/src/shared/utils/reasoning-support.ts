import { normalizeOpenaiReasoningEffort, type OpenaiReasoningEffort } from "../storage/types"

export interface ClaudeOpusAdaptiveThinkingSettings {
	enabled: boolean
	effort?: OpenaiReasoningEffort
}

export function isClaudeOpusAdaptiveThinkingModel(modelId?: string): boolean {
	if (!modelId) {
		return false
	}

	const id = modelId.toLowerCase()

	// Fable and Mythos are 5.x-generation Anthropic models that always use adaptive thinking.
	if (id.includes("claude-fable-5") || id.includes("claude-mythos-5")) {
		return true
	}

	// Match "claude-opus-<major>-<minor>" / "claude-opus-<major>.<minor>" and
	// "claude-<major>-<minor>-opus" / "claude-<major>.<minor>-opus" anywhere in the
	// model ID (covers provider prefixes like "anthropic." and suffixes like ":1m").
	// The minor version is 1-2 digits, which distinguishes it from 8-digit date
	// stamps (e.g. "claude-opus-4-20250514" is Opus 4.0, not 4.20250514).
	const versionMatch = id.match(/claude-opus-(\d+)[-.](\d{1,2})(?!\d)/) ?? id.match(/claude-(\d+)[-.](\d{1,2})-opus/)
	if (versionMatch) {
		const major = Number(versionMatch[1])
		const minor = Number(versionMatch[2])
		// Claude Opus 4.5+ uses adaptive thinking instead of budgeted extended
		// thinking, and rejects the `temperature` parameter.
		return major > 4 || (major === 4 && minor >= 5)
	}

	// Bare major versions ("claude-opus-5", "anthropic.claude-opus-5:1m"): Opus 5+
	// always uses adaptive thinking.
	const bareMatch = id.match(/claude-opus-(\d+)(?!\d)/) ?? id.match(/claude-(\d+)-opus/)
	if (bareMatch) {
		return Number(bareMatch[1]) >= 5
	}

	return false
}

export function resolveClaudeOpusAdaptiveThinking(
	reasoningEffort?: string,
	legacyThinkingBudgetTokens?: number,
): ClaudeOpusAdaptiveThinkingSettings {
	if (reasoningEffort) {
		const effort = normalizeOpenaiReasoningEffort(reasoningEffort)
		return effort === "none" ? { enabled: false } : { enabled: true, effort }
	}

	return legacyThinkingBudgetTokens && legacyThinkingBudgetTokens > 0 ? { enabled: true, effort: "high" } : { enabled: false }
}

export function supportsReasoningEffortForModel(modelId?: string): boolean {
	if (!modelId) {
		return false
	}

	const id = modelId.toLowerCase()
	return (
		id.includes("gemini") ||
		id.includes("gpt") ||
		id.startsWith("openai/o") ||
		id.includes("/o") ||
		id.startsWith("o") ||
		id.includes("grok")
	)
}
