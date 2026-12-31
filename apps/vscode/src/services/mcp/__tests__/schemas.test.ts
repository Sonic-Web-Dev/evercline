import assert from "node:assert/strict"
import { describe, it } from "mocha"
import { flattenTransportConfig, McpSettingsSchema, ServerConfigSchema } from "../schemas"

describe("MCP server config schema", () => {
	const stdioFlat = {
		type: "stdio",
		command: "uvx",
		args: ["awslabs.aws-iac-mcp-server@latest"],
		env: { FASTMCP_LOG_LEVEL: "ERROR" },
		disabled: false,
		autoApprove: [],
		timeout: 60,
	}

	it("accepts the flat layout written by the extension", () => {
		const parsed = ServerConfigSchema.parse(stdioFlat)
		assert.equal(parsed.type, "stdio")
		assert.equal((parsed as { command: string }).command, "uvx")
		assert.equal(parsed.timeout, 60)
	})

	it("accepts the nested transport layout written by the Cline CLI (stdio)", () => {
		const nested = {
			transport: {
				type: "stdio",
				command: "uvx",
				args: ["awslabs.aws-iac-mcp-server@latest"],
				env: { FASTMCP_LOG_LEVEL: "ERROR" },
			},
			disabled: false,
			autoApprove: [],
			timeout: 60,
		}
		const parsed = ServerConfigSchema.parse(nested)
		assert.deepEqual(parsed, ServerConfigSchema.parse(stdioFlat))
		assert.ok(!("transport" in parsed))
	})

	it("accepts the nested transport layout for remote servers and infers the type", () => {
		const sse = ServerConfigSchema.parse({
			transport: { url: "https://example.com/sse", headers: { Authorization: "Bearer x" } },
			autoApprove: [],
		})
		assert.equal(sse.type, "sse")
		assert.equal((sse as { url: string }).url, "https://example.com/sse")
		assert.deepEqual((sse as { headers: Record<string, string> }).headers, { Authorization: "Bearer x" })

		const http = ServerConfigSchema.parse({
			transport: { type: "streamableHttp", url: "https://example.com/mcp" },
		})
		assert.equal(http.type, "streamableHttp")

		// Legacy `transportType` resolves exactly as it does in the flat layout.
		const legacyNested = ServerConfigSchema.parse({
			transport: { transportType: "http", url: "https://example.com/mcp" },
		})
		const legacyFlat = ServerConfigSchema.parse({ transportType: "http", url: "https://example.com/mcp" })
		assert.deepEqual(legacyNested, legacyFlat)
	})

	it("lets top-level keys win over nested transport keys", () => {
		const parsed = ServerConfigSchema.parse({
			command: "top-level",
			transport: { type: "stdio", command: "nested" },
		})
		assert.equal((parsed as { command: string }).command, "top-level")
	})

	it("still rejects nested transports that are missing a command or url", () => {
		assert.equal(ServerConfigSchema.safeParse({ transport: { type: "stdio" } }).success, false)
		assert.equal(ServerConfigSchema.safeParse({ transport: { url: "not a url" } }).success, false)
		assert.equal(ServerConfigSchema.safeParse({ transport: "stdio", command: "x" }).success, true)
	})

	it("validates a settings file mixing flat and nested entries", () => {
		const result = McpSettingsSchema.safeParse({
			mcpServers: {
				flat: stdioFlat,
				nested: { transport: { type: "stdio", command: "npx", args: ["-y", "pkg"] }, disabled: true },
				remote: { transport: { type: "streamableHttp", url: "https://example.com/mcp" } },
			},
		})
		assert.equal(result.success, true)
		if (result.success) {
			assert.equal(result.data.mcpServers.nested.type, "stdio")
			assert.equal(result.data.mcpServers.nested.disabled, true)
			assert.equal(result.data.mcpServers.remote.type, "streamableHttp")
		}
	})

	it("flattenTransportConfig leaves non-object and transport-less values alone", () => {
		assert.equal(flattenTransportConfig(null), null)
		assert.equal(flattenTransportConfig("x"), "x")
		assert.deepEqual(flattenTransportConfig(stdioFlat), stdioFlat)
		assert.deepEqual(flattenTransportConfig({ transport: [1], command: "x" }), { transport: [1], command: "x" })
	})
})
