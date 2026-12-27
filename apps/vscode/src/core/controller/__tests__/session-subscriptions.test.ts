import { strict as assert } from "node:assert"
import { afterEach, describe, it } from "mocha"
import sinon from "sinon"
import type { Controller } from "../index"
import { SessionSubscriptions } from "../session-subscriptions"

// Controllers are only used as identity keys here
function createController(): Controller {
	return {} as Controller
}

describe("SessionSubscriptions", () => {
	afterEach(() => sinon.restore())

	it("sends a targeted message only to the subscribers of that controller", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const sidebar = createController()
		const tab = createController()
		const sidebarStream = sinon.stub().resolves()
		const tabStream = sinon.stub().resolves()
		subscriptions.add(sidebar, sidebarStream)
		subscriptions.add(tab, tabStream)

		await subscriptions.send("for the tab", tab)

		sinon.assert.notCalled(sidebarStream)
		sinon.assert.calledOnceWithExactly(tabStream, "for the tab", false)
	})

	it("sends an untargeted message to every subscriber", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const sidebarStream = sinon.stub().resolves()
		const tabStream = sinon.stub().resolves()
		subscriptions.add(createController(), sidebarStream)
		subscriptions.add(createController(), tabStream)

		await subscriptions.send("for everyone")

		sinon.assert.calledOnceWithExactly(sidebarStream, "for everyone", false)
		sinon.assert.calledOnceWithExactly(tabStream, "for everyone", false)
	})

	it("delivers to every subscription a controller holds", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const tab = createController()
		const first = sinon.stub().resolves()
		const second = sinon.stub().resolves()
		subscriptions.add(tab, first)
		subscriptions.add(tab, second)

		await subscriptions.send("message", tab)

		sinon.assert.calledOnce(first)
		sinon.assert.calledOnce(second)
		assert.equal(subscriptions.size(tab), 2)
	})

	it("removes only the subscription whose cleanup function is called", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const tab = createController()
		const first = sinon.stub().resolves()
		const second = sinon.stub().resolves()
		const removeFirst = subscriptions.add(tab, first)
		subscriptions.add(tab, second)

		removeFirst()
		await subscriptions.send("message", tab)

		sinon.assert.notCalled(first)
		sinon.assert.calledOnce(second)
		assert.equal(subscriptions.size(tab), 1)
	})

	it("removes every subscription of a disposed controller and leaves the others", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const sidebar = createController()
		const tab = createController()
		const sidebarStream = sinon.stub().resolves()
		const tabStream = sinon.stub().resolves()
		subscriptions.add(sidebar, sidebarStream)
		subscriptions.add(tab, tabStream)

		subscriptions.removeController(tab)
		await subscriptions.send("message")

		sinon.assert.calledOnce(sidebarStream)
		sinon.assert.notCalled(tabStream)
		assert.equal(subscriptions.size(tab), 0)
		assert.equal(subscriptions.size(), 1)
	})

	it("drops a subscription whose send fails and still delivers to the rest", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const tab = createController()
		const broken = sinon.stub().rejects(new Error("webview closed"))
		const healthy = sinon.stub().resolves()
		subscriptions.add(tab, broken)
		subscriptions.add(tab, healthy)

		await subscriptions.send("first", tab)
		await subscriptions.send("second", tab)

		sinon.assert.calledOnce(broken)
		sinon.assert.calledTwice(healthy)
		assert.equal(subscriptions.size(tab), 1)
	})

	it("does nothing when the target controller has no subscribers", async () => {
		const subscriptions = new SessionSubscriptions<string>("test")
		const sidebarStream = sinon.stub().resolves()
		subscriptions.add(createController(), sidebarStream)

		await subscriptions.send("message", createController())

		sinon.assert.notCalled(sidebarStream)
	})
})
