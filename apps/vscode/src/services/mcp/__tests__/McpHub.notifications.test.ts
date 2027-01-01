import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import { McpHub } from "../McpHub"

type NotificationCallback = (serverName: string, level: string, message: string) => void

// A request the test settles by hand, so a tool call can be held in flight
function createDeferredRequest() {
	let resolve!: (value: unknown) => void
	let reject!: (error: Error) => void
	const promise = new Promise<unknown>((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}

// A real McpHub without the constructor's filesystem side effects, matching McpHub.callTool.test.ts
function createHub(serverNames: string[] = ["server-a"]) {
	const requests = new Map<string, sinon.SinonStub>()
	const connections = serverNames.map((name) => {
		const request = sinon.stub()
		requests.set(name, request)
		return {
			server: {
				name,
				config: JSON.stringify({ type: "stdio", command: "test", timeout: 60 }),
				status: "connected",
				disabled: false,
			},
			client: { request },
			transport: {},
		}
	})
	const hub = Object.create(McpHub.prototype) as McpHub
	Object.assign(hub, { telemetryService: { captureMcpToolCall: sinon.stub() }, connections })
	return { hub, requests }
}

// The callbacks a notification from the server would be delivered to right now
function recipientsFor(hub: McpHub, serverName: string): NotificationCallback[] {
	return (hub as any).getNotificationCallbacksFor(serverName)
}

function assertRecipients(hub: McpHub, serverName: string, expected: NotificationCallback[]) {
	const recipients = recipientsFor(hub, serverName)
	assert.equal(recipients.length, expected.length)
	for (const callback of expected) {
		assert.ok(recipients.includes(callback))
	}
}

describe("McpHub notification routing between tasks", () => {
	afterEach(() => sinon.restore())

	it("delivers a notification only to the task with a tool call in flight on that server", async () => {
		const { hub, requests } = createHub()
		const pending = createDeferredRequest()
		requests.get("server-a")!.returns(pending.promise)
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")

		const call = hub.callTool("server-a", "slow_tool", undefined, "task-tab")
		assertRecipients(hub, "server-a", [tabCallback])

		pending.resolve({ content: [] })
		await call
		// With no call in flight the sender cannot be attributed, so every task is told
		assertRecipients(hub, "server-a", [sidebarCallback, tabCallback])
	})

	it("delivers to every task with a tool call in flight on the same server", async () => {
		const { hub, requests } = createHub()
		const first = createDeferredRequest()
		const second = createDeferredRequest()
		requests.get("server-a")!.onFirstCall().returns(first.promise).onSecondCall().returns(second.promise)
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		const idleCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")
		hub.setNotificationCallback(idleCallback, "task-idle")

		const sidebarCall = hub.callTool("server-a", "tool", undefined, "task-sidebar")
		const tabCall = hub.callTool("server-a", "tool", undefined, "task-tab")
		assertRecipients(hub, "server-a", [sidebarCallback, tabCallback])

		first.resolve({ content: [] })
		await sidebarCall
		assertRecipients(hub, "server-a", [tabCallback])

		second.resolve({ content: [] })
		await tabCall
	})

	it("does not attribute a server's notification to a task calling a different server", async () => {
		const { hub, requests } = createHub(["server-a", "server-b"])
		const pending = createDeferredRequest()
		requests.get("server-b")!.returns(pending.promise)
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")

		const call = hub.callTool("server-b", "tool", undefined, "task-tab")
		assertRecipients(hub, "server-b", [tabCallback])
		assertRecipients(hub, "server-a", [sidebarCallback, tabCallback])

		pending.resolve({ content: [] })
		await call
	})

	it("releases the task when its tool call fails", async () => {
		const { hub, requests } = createHub()
		const pending = createDeferredRequest()
		requests.get("server-a")!.returns(pending.promise)
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")

		const call = hub.callTool("server-a", "failing_tool", undefined, "task-tab")
		assertRecipients(hub, "server-a", [tabCallback])

		pending.reject(new Error("tool failed"))
		await assert.rejects(call, /tool failed/)
		assertRecipients(hub, "server-a", [sidebarCallback, tabCallback])
		assert.equal((hub as any).activeToolCallOwners.size, 0)
	})

	it("keeps a task attributed until its last overlapping call on the server finishes", async () => {
		const { hub, requests } = createHub()
		const first = createDeferredRequest()
		const second = createDeferredRequest()
		requests.get("server-a")!.onFirstCall().returns(first.promise).onSecondCall().returns(second.promise)
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")

		const firstCall = hub.callTool("server-a", "tool", undefined, "task-tab")
		const secondCall = hub.callTool("server-a", "tool", undefined, "task-tab")

		first.resolve({ content: [] })
		await firstCall
		assertRecipients(hub, "server-a", [tabCallback])

		second.resolve({ content: [] })
		await secondCall
		assertRecipients(hub, "server-a", [sidebarCallback, tabCallback])
	})

	it("falls back to every registered task when the calling task registered no callback", async () => {
		const { hub, requests } = createHub()
		const pending = createDeferredRequest()
		requests.get("server-a")!.returns(pending.promise)
		const sidebarCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")

		const call = hub.callTool("server-a", "tool", undefined, "task-without-callback")
		assertRecipients(hub, "server-a", [sidebarCallback])

		pending.resolve({ content: [] })
		await call
	})

	it("clears one task's callback without removing another task's", () => {
		const { hub } = createHub()
		const sidebarCallback = sinon.spy()
		const tabCallback = sinon.spy()
		hub.setNotificationCallback(sidebarCallback, "task-sidebar")
		hub.setNotificationCallback(tabCallback, "task-tab")

		hub.clearNotificationCallback("task-tab")

		assertRecipients(hub, "server-a", [sidebarCallback])
	})

	it("keeps the single-callback behaviour for callers that pass no owner", () => {
		const { hub } = createHub()
		const firstCallback = sinon.spy()
		const secondCallback = sinon.spy()

		hub.setNotificationCallback(firstCallback)
		hub.setNotificationCallback(secondCallback)
		assertRecipients(hub, "server-a", [secondCallback])

		hub.clearNotificationCallback()
		// No recipients means the notification is queued for later retrieval, as before
		assertRecipients(hub, "server-a", [])
	})
})
