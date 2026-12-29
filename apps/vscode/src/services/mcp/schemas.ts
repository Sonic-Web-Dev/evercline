import { DEFAULT_MCP_TIMEOUT_SECONDS, MIN_MCP_TIMEOUT_SECONDS } from "@shared/mcp"
import { z } from "zod"
import { TYPE_ERROR_MESSAGE } from "./constants"

export const AutoApproveSchema = z.array(z.string()).default([])

export const BaseConfigSchema = z.object({
	autoApprove: AutoApproveSchema.optional(),
	disabled: z.boolean().optional(),
	timeout: z.number().min(MIN_MCP_TIMEOUT_SECONDS).optional().default(DEFAULT_MCP_TIMEOUT_SECONDS),
	// Marker for servers that were added by remote config sync.
	// Used to identify which servers should be removed when they are no longer in the remote config.
	remoteConfigured: z.boolean().optional(),
})

// Helper function to create a refined schema with better error messages
const createServerTypeSchema = () => {
	return z.union([
		// Stdio config (has command field)
		BaseConfigSchema.extend({
			type: z.literal("stdio").optional(),
			transportType: z.string().optional(), // Support legacy field
			command: z.string(),
			args: z.array(z.string()).optional(),
			cwd: z.string().optional(),
			env: z.record(z.string()).optional(),
			// Allow other fields for backward compatibility
			url: z.string().optional(),
			headers: z.record(z.string()).optional(),
		})
			.transform((data) => {
				// Support both type and transportType fields
				const finalType = data.type || (data.transportType === "stdio" ? "stdio" : undefined) || "stdio"
				return {
					...data,
					type: finalType as "stdio",
					// Remove the legacy field after transformation
					transportType: undefined,
				}
			})
			.refine((data) => data.type === "stdio", { message: TYPE_ERROR_MESSAGE }),
		// SSE config (has url field)
		// IMPORTANT: The fact that this is listed first before streamableHttp means that when type is not specified, it will default to sse. Since there may be users with older MCP servers configured without a type specified, rearranging this to make streamableHttp first will be a breaking change.
		BaseConfigSchema.extend({
			type: z.literal("sse").optional(),
			transportType: z.string().optional(), // Support legacy field
			url: z.string().url("URL must be a valid URL format"),
			headers: z.record(z.string()).optional(),
			// Allow other fields for backward compatibility
			command: z.string().optional(),
			args: z.array(z.string()).optional(),
			env: z.record(z.string()).optional(),
		})
			.transform((data) => {
				// Support both type and transportType fields
				const finalType = data.type || (data.transportType === "sse" ? "sse" : undefined) || "sse"
				return {
					...data,
					type: finalType as "sse",
					// Remove the legacy field after transformation
					transportType: undefined,
				}
			})
			.refine((data) => data.type === "sse", { message: TYPE_ERROR_MESSAGE }),
		// Streamable HTTP config (has url field)
		BaseConfigSchema.extend({
			type: z.literal("streamableHttp").optional(),
			transportType: z.string().optional(), // Support legacy field
			url: z.string().url("URL must be a valid URL format"),
			headers: z.record(z.string()).optional(),
			// Allow other fields for backward compatibility
			command: z.string().optional(),
			args: z.array(z.string()).optional(),
			env: z.record(z.string()).optional(),
		})
			.transform((data) => {
				// Support both type and transportType fields
				// Note: legacy transportType was "http" not "streamableHttp"
				const finalType = data.type || (data.transportType === "http" ? "streamableHttp" : undefined) || "streamableHttp"
				return {
					...data,
					type: finalType as "streamableHttp",
					// Remove the legacy field after transformation
					transportType: undefined,
				}
			})
			.refine((data) => data.type === "streamableHttp", {
				message: TYPE_ERROR_MESSAGE,
			}),
	])
}

/**
 * Newer Cline CLI releases persist the connection details under a nested
 * `transport` object:
 *
 *   { "transport": { "type": "stdio", "command": "uvx", "args": [...] }, "disabled": false }
 *
 * The extension schema has always used a flat layout. Hoist the nested keys so
 * both layouts validate (and connect) identically. Top-level keys win when both
 * are present. The raw settings document is not rewritten by this transform.
 */
export const TRANSPORT_KEYS = ["type", "transportType", "command", "args", "cwd", "env", "url", "headers"] as const

export function flattenTransportConfig(value: unknown): unknown {
	if (!value || typeof value !== "object" || Array.isArray(value)) return value
	const { transport, ...rest } = value as Record<string, unknown>
	if (!transport || typeof transport !== "object" || Array.isArray(transport)) return value
	const hoisted: Record<string, unknown> = {}
	for (const key of TRANSPORT_KEYS) {
		if (key in transport) hoisted[key] = (transport as Record<string, unknown>)[key]
	}
	return { ...hoisted, ...rest }
}

export const ServerConfigSchema = z.preprocess(flattenTransportConfig, createServerTypeSchema())

export const McpSettingsSchema = z.object({
	mcpServers: z.record(ServerConfigSchema),
})
