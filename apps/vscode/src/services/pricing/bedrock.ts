import { z } from "zod"
import { fetch } from "@/shared/net"
import { regions } from "@/shared/providers/bedrock.json"

import { DailyPricingCache, price, type Rates, rates } from "./DailyPricingCache"

export class BedrockPricing extends DailyPricingCache {
	constructor(
		dataDir: string,
		private readonly request: typeof fetch = fetch,
	) {
		super(dataDir, "bedrock")
	}

	protected supports(region: string) {
		return regions.includes(region)
	}

	protected async download(region: string) {
		const response = await this.request(
			"https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrockFoundationModels/current/" +
				region +
				"/index.json",
			{ signal: AbortSignal.timeout(12000), redirect: "error" },
		)
		if (!response.ok) throw new Error("Unable to load AWS prices")
		return parseBedrockPrices(await response.json(), region)
	}
}

const columns: Record<string, keyof Rates> = {
	input_tokens: "inputPrice",
	output_tokens: "outputPrice",
	cache_write_tokens: "cacheWritesPrice",
	cache_read_tokens: "cacheReadsPrice",
	InputTokenCount: "inputPrice",
	OutputTokenCount: "outputPrice",
	CacheWriteInputTokenCount: "cacheWritesPrice",
	CacheReadInputTokenCount: "cacheReadsPrice",
}

const catalog = z.object({
	products: z.record(z.object({ attributes: z.record(z.unknown()) })),
	terms: z.object({ OnDemand: z.record(z.record(z.object({ priceDimensions: z.record(z.unknown()) }))) }),
})
const dimension = z.object({
	unit: z.literal("1M tokens"),
	beginRange: z.literal("0"),
	endRange: z.literal("Inf"),
	pricePerUnit: z.object({
		USD: z
			.string()
			.regex(/^\d+(\.\d+)?$/)
			.transform(Number)
			.pipe(price),
	}),
})

// AWS publishes both legacy and current usage names. Match complete standard
// SKUs only so batch, reserved capacity and one-hour writes cannot leak in.
export function parseBedrockPrices(body: unknown, region: string): Record<string, Rates> {
	const { products, terms } = catalog.parse(body)
	const rows = new Map<string, Partial<Rates>>()
	const invalid = new Set<string>()
	for (const [sku, { attributes: a }] of Object.entries(products)) {
		if (a.regionCode !== region || a.provider !== "Anthropic" || a.feature !== "On-demand Inference") continue
		const model = /^Claude (Opus|Sonnet|Haiku|Mythos|Fable) (\d+)(?:\.(\d+))?$/.exec(String(a.model))
		const usage =
			/^[A-Z0-9]+-MP:[A-Z0-9]+_(?:(input_tokens|output_tokens|cache_write_tokens|cache_read_tokens)(_global)?_standard|(InputTokenCount|OutputTokenCount|CacheWriteInputTokenCount|CacheReadInputTokenCount)(_Global)?)-Units$/.exec(
				String(a.usagetype),
			)
		if (!model || !usage) continue
		const key = [
			usage[2] || usage[4] ? "global" : "regional",
			model[1].toLowerCase(),
			...model.slice(2).filter(Boolean),
		].join("-")
		const column = columns[usage[1] || usage[3]]
		const values = Object.values(terms.OnDemand[sku] ?? {}).flatMap((t) => Object.values(t.priceDimensions))
		const item = dimension.safeParse(values[0])
		const row = rows.get(key) ?? {}
		if (values.length !== 1 || !item.success || row[column] !== undefined) {
			invalid.add(key)
			continue
		}
		row[column] = item.data.pricePerUnit.USD
		rows.set(key, row)
	}
	const models: Record<string, Rates> = {}
	for (const [key, row] of rows) {
		const parsed = rates.safeParse(row)
		if (!invalid.has(key) && parsed.success) models[key] = parsed.data
	}
	return models
}

export function priceKey(id: string, global: boolean) {
	const match =
		/^anthropic\.claude-((?:opus|sonnet|haiku|mythos|fable)-\d+(?:-\d{1,2})?)(?:-\d{8})?(?:-v\d+(?::\d+)?)?(?::1m)?$/.exec(id)
	return match ? (global ? "global-" : "regional-") + match[1] : undefined
}
