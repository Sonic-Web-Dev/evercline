import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { AwsBedrockHandler } from "@core/api/providers/bedrock"
import { StateManager } from "@core/storage/StateManager"
import { afterEach, beforeEach, describe, it } from "mocha"
import sinon from "sinon"
import { BedrockPricing, parseBedrockPrices, priceKey } from "../bedrock"

const region = "us-east-1"
const key = "global-opus-5-6"
function fixture(global = true, legacy = false) {
	const products: Record<string, unknown> = {}
	const OnDemand: Record<string, unknown> = {}
	const names = legacy
		? ["InputTokenCount", "OutputTokenCount", "CacheReadInputTokenCount", "CacheWriteInputTokenCount"]
		: ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"]
	names.forEach((name, i) => {
		const suffix = legacy ? (global ? "_Global" : "") : global ? "_global_standard" : "_standard"
		products[name] = {
			attributes: {
				model: "Claude Opus 5.6",
				provider: "Anthropic",
				regionCode: region,
				feature: "On-demand Inference",
				usagetype: "USE1-MP:USE1_" + name + suffix + "-Units",
			},
		}
		OnDemand[name] = {
			term: {
				priceDimensions: {
					rate: {
						unit: "1M tokens",
						beginRange: "0",
						endRange: "Inf",
						pricePerUnit: { USD: String([4, 20, 0.2, 5][i]) },
					},
				},
			},
		}
	})
	return { products, terms: { OnDemand } }
}

describe("Bedrock regional pricing", () => {
	let dir: string
	let cache: BedrockPricing
	let request: sinon.SinonStub
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "evercline-pricing-"))
		request = sinon.stub().callsFake(async () => Response.json(fixture()))
		cache = new BedrockPricing(dir, request)
	})
	afterEach(async () => {
		sinon.restore()
		await fs.rm(dir, { recursive: true, force: true })
	})
	it("matches both SKU formats, scope and dated aliases", () => {
		for (const legacy of [true, false])
			for (const global of [true, false]) {
				const model = priceKey("anthropic.claude-opus-5-6:1m", global)!
				assert.deepEqual(parseBedrockPrices(fixture(global, legacy), region), {
					[model]: { inputPrice: 4, outputPrice: 20, cacheReadsPrice: 0.2, cacheWritesPrice: 5 },
				})
			}
		assert.equal(priceKey("anthropic.claude-sonnet-4-5-20250929-v1:0", false), "regional-sonnet-4-5")
		assert.equal(priceKey("custom-id", false), undefined)
		assert.deepEqual(parseBedrockPrices(fixture(), "eu-west-1"), {})
	})
	it("does not accept batch rates, one-hour writes, bad units or negative prices", () => {
		for (const [from, to] of [
			["_global_standard", "_global_batch"],
			["cache_write_tokens_global", "cache_write_tokens_1h_global"],
			["1M tokens", "1K tokens"],
			['"20"', '"-1"'],
		]) {
			assert.deepEqual(parseBedrockPrices(JSON.parse(JSON.stringify(fixture()).replace(from, to)), region), {})
		}
	})
	it("coalesces lookups, shares the disk snapshot, and honors manual refresh", async () => {
		assert.equal(cache.lookup(region, key), undefined)
		await Promise.all([cache.refresh(region, key, false), cache.refresh(region, key, false)])
		assert.equal(request.callCount, 1)
		assert.equal(
			request.firstCall.args[0],
			"https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/us-east-1/index.json",
		)
		const cli = new BedrockPricing(dir, request)
		assert.equal((await cli.refresh(region, key, false)).prices?.outputPrice, 20)
		assert.equal(request.callCount, 1)
		await cli.refresh(region, key, true)
		assert.equal(request.callCount, 2)
	})
	it("refreshes after 24h and keeps stale rates on malformed or offline responses", async () => {
		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ["Date"] })
		const first = await cache.refresh(region, key, false)
		clock.tick(86400000 - 1)
		await cache.refresh(region, key, false)
		assert.equal(request.callCount, 1)
		clock.tick(1)
		request.callsFake(async () => Response.json({}))
		assert.equal(cache.lookup(region, key)?.outputPrice, 20)
		const stale = await cache.refresh(region, key, false)
		assert.equal(stale.failed, true)
		assert.equal(stale.updatedAt, first.updatedAt)
		await cache.refresh(region, key, false)
		assert.equal(request.callCount, 2)
		request.rejects(new Error("offline"))
		const other = await new BedrockPricing(dir, request).refresh(region, key, false)
		assert.equal(other.prices?.inputPrice, 4)
		assert.equal(other.failed, true)
	})
	it("rejects invalid regions and uses bundled rates with an unreadable cache and failed fetch", async () => {
		await cache.refresh("../other", key, true)
		assert.equal(request.callCount, 0)
		const folder = path.join(dir, "cache", "pricing")
		await fs.mkdir(folder, { recursive: true })
		await fs.writeFile(path.join(folder, "bedrock-us-east-1.json"), "invalid")
		request.resolves(new Response(null, { status: 503 }))
		assert.equal((await cache.refresh(region, key, false)).prices, undefined)
		assert.equal(request.callCount, 1)
	})
	it("applies prices only to the matching route without changing capabilities", async () => {
		sinon.stub(StateManager, "bedrockPricingCache").get(() => cache)
		const options = {
			apiModelId: "anthropic.claude-opus-5-6:1m",
			awsUseCrossRegionInference: true,
			awsUseGlobalInference: true,
		}
		const handler = new AwsBedrockHandler(options)
		const bundled = handler.getModel().info
		await cache.refresh(region, key, false)
		assert.deepEqual(handler.getModel().info, {
			...bundled,
			inputPrice: 4,
			outputPrice: 20,
			cacheReadsPrice: 0.2,
			cacheWritesPrice: 5,
			tiers: undefined,
		})
		assert.equal(new AwsBedrockHandler({ ...options, awsUseGlobalInference: false }).getModel().info, bundled)
		assert.equal(new AwsBedrockHandler({ ...options, awsBedrockEndpoint: "http://localhost" }).getModel().info, bundled)
	})
})
