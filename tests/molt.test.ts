import { describe, expect, it } from "vitest";
import {
	createState,
	deserializeMoltState,
	serializeMoltState,
	createInputFingerprint,
	type MoltState,
} from "../src/core/state.ts";
import { createBlocks, createTools } from "../src/core/tools.ts";
import { pickKeyedModel } from "../src/core/model.ts";
import type { HostAdapter } from "../src/types.ts";
import { recordUsage, cacheEconomics, projectBustCostUsd } from "../src/core/telemetry.ts";
import { shouldAutoMolt, DEFAULT_CONFIG, type MoltConfig } from "../src/core/scheduler.ts";
import { summarizeRanges } from "../src/core/summarizer.ts";
import {
	applyPruning,
	estimateRangeSourceTokens,
	repairOrphanedToolPairs,
	estimateTokens,
} from "../src/core/splicer.ts";

let ts = 1000;
function userMsg(text: string): Record<string, any> {
	return { role: "user", content: text, timestamp: ts++ };
}
function assistantWithToolCall(id: string, text = "calling"): Record<string, any> {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			{ type: "toolCall", id, name: "read" },
		],
		timestamp: ts++,
	};
}
function toolResult(toolCallId: string, text: string, isError = false): Record<string, any> {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError,
		timestamp: ts++,
	};
}

function record(
	state: MoltState,
	toolCallId: string,
	turnIndex: number,
	tokenEstimate: number,
	toolName = "read",
	isError = false,
): void {
	state.toolCalls.set(toolCallId, {
		toolCallId,
		toolName,
		inputArgs: {},
		inputFingerprint: createInputFingerprint(toolName, {}),
		isError,
		turnIndex,
		timestamp: 1,
		tokenEstimate,
	});
}

describe("splicer", () => {
	it("splices an assistant toolCall + its toolResult as one unit", () => {
		const state = createState();
		state.compressionBlocks.push({
			id: 1,
			topic: "t",
			summary: "summary",
			startTimestamp: 1000,
			endTimestamp: 1002,
			anchorTimestamp: Infinity,
			active: true,
			sourceTokens: 0,
			summaryTokenEstimate: 4,
			createdAt: 1,
		});
		const messages = [userMsg("go"), assistantWithToolCall("tc1"), toolResult("tc1", "output"), userMsg("next")];
		const out = applyPruning(messages, state, 2);
		// The whole group must vanish; a synthetic summary message replaces it.
		const text = JSON.stringify(out);
		expect(text).not.toContain('"calling"');
		expect(text).not.toContain('"output"');
		expect(text).toContain("Molted section: t");
	});

	it("removes a hand-built orphaned toolResult in the repair pass", () => {
		const messages = [userMsg("u"), toolResult("orphan", "ghost output")];
		repairOrphanedToolPairs(messages);
		expect(messages.filter((m) => m.role === "toolResult")).toHaveLength(0);
	});

	it("strips orphaned toolCall blocks from assistants", () => {
		const messages = [assistantWithToolCall("tc1")];
		repairOrphanedToolPairs(messages);
		const content = messages[0]!.content as any[];
		expect(content.filter((b) => b.type === "toolCall")).toHaveLength(0);
	});

	it("id injection is idempotent across two passes", () => {
		const state = createState();
		const messages = [userMsg("a"), assistantWithToolCall("t1"), toolResult("t1", "x"), userMsg("b")];
		const one = applyPruning(messages, state, 2);
		const snapshot = state.messageIdSnapshot.size;
		const two = applyPruning(one, state, 2);
		expect(state.messageIdSnapshot.size).toBe(snapshot);
		const text = JSON.stringify(two);
		expect(text.match(/<molt-id>m001<\/molt-id>/g)).toHaveLength(1);
	});

	it("keeps ids sticky across a splice so deferred references stay valid", () => {
		const state = createState();
		const messages = [userMsg("a"), userMsg("b"), userMsg("c"), userMsg("d")];
		applyPruning(messages, state, 2);
		// Molt away the first two messages; the last two must keep their ids.
		state.compressionBlocks.push({
			id: 1,
			topic: "t",
			summary: "summary",
			startTimestamp: messages[0]!.timestamp,
			endTimestamp: messages[1]!.timestamp,
			anchorTimestamp: messages[2]!.timestamp,
			active: true,
			sourceTokens: 0,
			summaryTokenEstimate: 4,
			createdAt: 1,
		});
		const two = applyPruning(messages, state, 2);
		const raw = two.filter((m) => !JSON.stringify(m.content).includes("Molted section"));
		expect(raw).toHaveLength(2);
		// Survivors keep their ids: a deferred reference like "compress up to m003" still resolves.
		expect(String(raw[0]!.content)).toMatch("molt-id>m003<");
		expect(String(raw[1]!.content)).toMatch("molt-id>m004<");
		expect(state.messageIdSnapshot.get("m003")).toBe(messages[2]!.timestamp);
	});

	it("dedups repeated identical tool outputs keeping the last", () => {
		const state = createState();
		record(state, "t1", 0, 10, "read");
		record(state, "t2", 1, 10, "read");
		const messages = [
			assistantWithToolCall("t1"),
			toolResult("t1", "same output"),
			assistantWithToolCall("t2"),
			toolResult("t2", "same output"),
		];
		const out = applyPruning(messages, state, 2);
		const results = out.filter((m) => m.role === "toolResult");
		expect((results[0]!.content as any[])[0]!.text).toContain("duplicate of a later identical call");
		expect((results[1]!.content as any[])[0]!.text).toBe("same output");
	});

	it("counts assistant replies as turns, so one long user turn still ages candidates out", () => {
		const state = createState();
		const messages = [
			userMsg("one long task"),
			assistantWithToolCall("t1"),
			toolResult("t1", "a".repeat(400)),
			assistantWithToolCall("t2"),
			toolResult("t2", "b".repeat(400)),
			assistantWithToolCall("t3"),
			toolResult("t3", "c".repeat(400)),
		];
		applyPruning(messages, state, 2);
		expect(state.currentTurn).toBe(3);
		// The first tool batch is two assistant replies old → stale; context is 5%.
		record(state, "t1", 0, 20_000, "bash");
		const d = shouldAutoMolt(state, { ...DEFAULT_CONFIG }, { readRate: 1e-6, writeRate: 3e-6 }, 50_000, 1_000_000, {
			cost: { input: 1e-7, output: 6e-7 },
		});
		expect(d.fire).toBe(true);
	});

	it("purges old error outputs after protectTurns", () => {
		const state = createState();
		state.currentTurn = 5;
		record(state, "t1", 0, 10, "bash", true);
		record(state, "t2", 5, 10, "bash", true);
		const messages = [
			assistantWithToolCall("t1"),
			toolResult("t1", "boom", true),
			assistantWithToolCall("t2"),
			toolResult("t2", "fresh boom", true),
		];
		const out = applyPruning(messages, state, 2);
		const results = out.filter((m) => m.role === "toolResult");
		expect((results[0]!.content as any[])[0]!.text).toContain("[Error output removed]");
		expect((results[1]!.content as any[])[0]!.text).toBe("fresh boom");
	});
});

describe("state round-trip", () => {
	it("deactivates a block whose summary is the literal undefined", () => {
		const state = createState();
		state.compressionBlocks.push({
			id: 1,
			topic: "t",
			summary: "undefined\n\nExpand originals: molt_expand hash=abc",
			startTimestamp: 1,
			endTimestamp: 2,
			anchorTimestamp: Infinity,
			active: true,
			sourceTokens: 500,
			summaryTokenEstimate: 4,
			createdAt: 4,
		});
		const restored = deserializeMoltState(JSON.parse(JSON.stringify(serializeMoltState(state))))!;
		expect(restored.compressionBlocks?.[0]?.active).toBe(false);
		expect(restored.tokensSaved).toBe(0);
	});

	it("preserves blocks incl. anchorTimestamp Infinity", () => {
		const state = createState();
		state.compressionBlocks.push({
			id: 1,
			topic: "t",
			summary: "s",
			startTimestamp: 1,
			endTimestamp: 2,
			anchorTimestamp: Infinity,
			active: true,
			sourceTokens: 40,
			summaryTokenEstimate: 3,
			createdAt: 4,
		});
		const json = JSON.parse(JSON.stringify(serializeMoltState(state)));
		const restored = deserializeMoltState(json)!;
		expect(restored.compressionBlocks![0]!.anchorTimestamp).toBe(2.5);
		expect(restored.compressionBlocks![0]!.id).toBe(1);
	});
});

describe("telemetry", () => {
	it("sums realSpendUsd to the penny of cost.total", () => {
		const state = createState();
		recordUsage(state, { input: 100, cacheRead: 50, cacheWrite: 10, cost: { total: 0.0101 } });
		recordUsage(state, { input: 200, cacheRead: 0, cacheWrite: 5, cost: { total: 0.0299 } });
		recordUsage(state, { input: 1, cost: { total: 0.0001 } });
		expect(state.realSpendUsd).toBeCloseTo(0.0401, 10);
		expect(state.cacheReadTokens).toBe(50);
	});

	it("clamps negative usage to 0", () => {
		const state = createState();
		recordUsage(state, { input: -5, cacheRead: -1, cost: { total: -1 } });
		expect(state.realSpendUsd).toBe(0);
		expect(state.inputTokens).toBe(0);
	});

	it("cacheEconomics falls back to zero rates when cost is missing", () => {
		expect(cacheEconomics(undefined)).toEqual({ readRate: 0, writeRate: 0 });
		expect(cacheEconomics({ cost: { cacheRead: 0.0000005, cacheWrite: 0.00000375 } })).toEqual({
			readRate: 0.0000005,
			writeRate: 0.00000375,
		});
		expect(projectBustCostUsd(200_000, { readRate: 0.0000005, writeRate: 0.00000375 })).toBeCloseTo(0.65, 6);
	});
});

describe("scheduler", () => {
	const base: MoltConfig = { ...DEFAULT_CONFIG };

	function firingState(candidateTokens: number, currentTurn = 10): MoltState {
		const state = createState();
		state.currentTurn = currentTurn;
		record(state, "t1", 0, candidateTokens, "bash");
		return state;
	}

	it("fires on the decision-table case: 200k context, 30k candidates, real rates", () => {
		const econ = { readRate: 0.0000005, writeRate: 0.00000375 };
		const d = shouldAutoMolt(firingState(30_000), base, econ, 200_000, 200_000, {
			cost: { input: 0.000001, output: 0.000003 },
		});
		expect(d.fire).toBe(true);
		expect(d.candidateRanges.length).toBeGreaterThan(0);
	});

	it("counts every record in a grouped range, not just each range's first", () => {
		const state = createState();
		state.currentTurn = 10;
		for (let i = 0; i < 8; i++) record(state, `t${i}`, 0, 3000, "bash");
		const d = shouldAutoMolt(state, { ...DEFAULT_CONFIG }, { readRate: 0, writeRate: 0 }, 50_000, 1_000_000, undefined);
		// 8 x 3000 tokens split into two ranges (20000 cap); the old code reported 2 x 3000.
		expect(d.candidateTokens).toBe(24_000);
		expect(d.fire).toBe(true);
	});

	it("reports candidate mass even when the gate stays shut", () => {
		const state = createState();
		state.currentTurn = 10;
		for (let i = 0; i < 2; i++) record(state, `t${i}`, 0, 3000, "bash");
		const d = shouldAutoMolt(state, { ...DEFAULT_CONFIG }, { readRate: 0, writeRate: 0 }, 50_000, 1_000_000, undefined);
		expect(d.fire).toBe(false);
		expect(d.candidateTokens).toBe(6000);
	});

	it("does not fire with zero cache rates and 5k candidates", () => {
		const econ = { readRate: 0, writeRate: 0 };
		const d = shouldAutoMolt(firingState(5_000), base, econ, 200_000, 400_000, undefined);
		expect(d.fire).toBe(false);
	});

	it("fires on large stale candidate mass even below maxContextPercent (large-window sessions)", () => {
		const econ = { readRate: 0.0000005, writeRate: 0.00000375 };
		const d = shouldAutoMolt(firingState(30_000), base, econ, 100_000, 400_000, {
			cost: { input: 0.000001, output: 0.000003 },
		});
		expect(d.fire).toBe(true);
	});

	it("fires at 10k+ candidate mass below 70% share when cache writes are free", () => {
		// Real 1M-window sessions plateau around 12-16k candidates with cacheWrite 0.
		const econ = { readRate: 0.03, writeRate: 0 };
		const d = shouldAutoMolt(firingState(12_000, 40), base, econ, 228_000, 1_000_000, {
			cost: { input: 0.15, output: 0.5 },
		});
		expect(d.fire).toBe(true);
		expect(d.candidateTokens).toBe(12_000);
	});

	it("does not fire below maxContextPercent with small candidates", () => {
		const econ = { readRate: 0.0000005, writeRate: 0.00000375 };
		const d = shouldAutoMolt(firingState(5_000), base, econ, 100_000, 400_000, {
			cost: { input: 0.000001, output: 0.000003 },
		});
		expect(d.fire).toBe(false);
	});

	it("does not fire in manual mode", () => {
		const state = firingState(30_000);
		state.manualMode = true;
		const d = shouldAutoMolt(state, base, { readRate: 0.001, writeRate: 0.001 }, 200_000, 400_000, undefined);
		expect(d.fire).toBe(false);
	});

	it("does not fire when savings gate is negative despite high usage", () => {
		// Tiny read rate + huge summarizer cost estimate → negative savings.
		const econ = { readRate: 0.00000001, writeRate: 0.00000375 };
		const d = shouldAutoMolt(firingState(30_000), base, econ, 200_000, 400_000, {
			cost: { input: 0.01, output: 0.03 },
		});
		expect(d.fire).toBe(false);
	});
});

describe("metrics", () => {
	it("round-trips block sourceTokens through serialize/deserialize", () => {
		const state = createState();
		state.compressionBlocks.push({
			id: 1,
			topic: "t",
			summary: "s",
			startTimestamp: 1,
			endTimestamp: 2,
			anchorTimestamp: Infinity,
			active: true,
			sourceTokens: 40,
			summaryTokenEstimate: 3,
			createdAt: 4,
		});
		const json = JSON.parse(JSON.stringify(serializeMoltState(state)));
		const restored = deserializeMoltState(json)!;
		expect(restored.compressionBlocks?.[0]?.sourceTokens).toBe(40);
		// Missing field (pre-metering entries) repairs to 0, never negative.
		const legacy = { ...json, blocks: [{ ...json.blocks[0]!, sourceTokens: undefined }] };
		const repaired = deserializeMoltState(legacy)!;
		expect(repaired.compressionBlocks?.[0]?.sourceTokens).toBe(0);
	});

	it("estimates per-range source tokens from the id snapshot", () => {
		const state = createState();
		const messages = [
			userMsg("first user turn"),
			assistantWithToolCall("t1"),
			toolResult("t1", "x"),
			userMsg("final turn"),
		];
		// applyPruning clones; the input keeps its timestamps, staying aligned
		// with the m001-m004 snapshot it just populated.
		applyPruning(messages, state, 2);
		expect(state.messageIdSnapshot.size).toBe(4);
		const totals = estimateRangeSourceTokens(messages, state, [
			{ startId: "m001", endId: "m003" },
			{ startId: "m004", endId: "m004" },
		]);
		expect(totals[0]).toBeGreaterThan(totals[1]!);
		expect(totals[1]).toBeGreaterThan(0);
		// Unknown ids mirror collectRangeMessages: empty interval → zero tokens.
		const unknown = estimateRangeSourceTokens(messages, state, [{ startId: "m999", endId: "m999" }]);
		expect(unknown[0]).toBe(0);
	});
});

describe("savings accounting", () => {
	function snapshotState(): MoltState {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		state.messageIdSnapshot.set("m009", 1008);
		return state;
	}

	it("counts tokensSaved once per block, never per pass", () => {
		const state = snapshotState();
		const msgs = [
			{ role: "user", content: "x".repeat(4000), timestamp: 1000 },
			{ role: "assistant", content: [{ type: "text", text: "y".repeat(4000) }], timestamp: 1008 },
		];
		createBlocks("topic", [{ startId: "m001", endId: "m009", summary: "dense summary text" }], state, [1000]);
		const once = state.tokensSaved;
		expect(once).toBe(1000 - estimateTokens("dense summary text"));

		// The regression that produced the inflated dashboard: re-running the transform
		// on every request must not re-count the same block's savings.
		applyPruning(msgs, state, 2);
		applyPruning(msgs, state, 2);
		expect(state.tokensSaved).toBe(once);
	});

	it("recomputes tokensSaved from blocks on restore instead of trusting the persisted counter", () => {
		const state = snapshotState();
		createBlocks("topic", [{ startId: "m001", endId: "m009", summary: "s" }], state, [500]);
		const raw = serializeMoltState(state);
		raw.tokensSaved = 999_999_999; // legacy per-pass inflation
		const restored = deserializeMoltState(raw);
		expect(restored?.tokensSaved).toBe(state.tokensSaved);
		expect(state.tokensSaved).toBe(500); // summary "s" ≈ 0 tokens
	});
});

describe("createBlocks overlap", () => {
	it("names the conflicting block's span in the overlap error", () => {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		state.messageIdSnapshot.set("m005", 1004);
		state.messageIdSnapshot.set("m003", 1002);
		state.messageIdSnapshot.set("m009", 1008);
		state.compressionBlocks.push({
			id: 20,
			topic: "prior",
			summary: "summary",
			startTimestamp: 1000,
			endTimestamp: 1004,
			anchorTimestamp: Infinity,
			active: true,
			sourceTokens: 0,
			summaryTokenEstimate: 4,
			createdAt: 1,
		});
		expect(() => createBlocks("next", [{ startId: "m003", endId: "m009", summary: "s" }], state)).toThrow(
			/overlaps block b20 \(m001\.\.m005\)/,
		);
	});
});

describe("createBlocks unknown id", () => {
	it("names the nearest known id in the unknown-ID error", () => {
		const state = createState();
		for (const [id, ts] of [
			["m001", 1000],
			["m044", 1044],
			["m046", 1046],
		] as const) {
			state.messageIdSnapshot.set(id, ts);
		}
		expect(() => createBlocks("next", [{ startId: "m030", endId: "m047", summary: "s" }], state)).toThrow(
			/Unknown message ID: m030.*m001\.\.m046.*nearest known: m044, m046/s,
		);
	});
});

describe("molt tool", () => {
	function fakeHost(): HostAdapter {
		return {
			state: createState(),
			onToolRecord: () => {},
			onMessageEnd: () => {},
			registerTools: () => {},
			sessionMessages: () => [],
			appendMetric: () => {},
		};
	}

	it("accepts ranges passed as a JSON-encoded string", async () => {
		const host = fakeHost();
		host.state.messageIdSnapshot.set("m001", 1000);
		host.state.messageIdSnapshot.set("m005", 1004);
		const [moltTool] = createTools(host, host.state);
		const result = await moltTool.execute("t1", {
			topic: "string ranges",
			ranges: JSON.stringify([{ startId: "m001", endId: "m005", summary: "s" }]),
		});
		const details = result.details ?? {};
		expect(details.blockIds).toEqual([1]);
	});

	it("persists state as soon as the block exists, not at agent_end", async () => {
		const host = fakeHost();
		let persisted = 0;
		host.persistState = () => {
			persisted++;
		};
		host.state.messageIdSnapshot.set("m001", 1000);
		host.state.messageIdSnapshot.set("m005", 1004);
		const [moltTool] = createTools(host, host.state);
		await moltTool.execute("t1", {
			topic: "persist now",
			ranges: [{ startId: "m001", endId: "m005", summary: "s" }],
		});
		expect(persisted).toBe(1);
	});
});
describe("deepseek nested-arguments wrapper", () => {
	function fakeHost(): HostAdapter {
		return {
			state: createState(),
			onToolRecord: () => {},
			onMessageEnd: () => {},
			registerTools: () => {},
			sessionMessages: () => [],
			appendMetric: () => {},
		};
	}

	function seedIds(host: HostAdapter): void {
		host.state.messageIdSnapshot.set("m001", 1000);
		host.state.messageIdSnapshot.set("m005", 1004);
	}

	it("unwraps params nested as an arguments JSON string", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		const result = await moltTool.execute("t1", {
			arguments: JSON.stringify({
				topic: "Vision provider switch",
				ranges: [{ startId: "m001", endId: "m005", summary: "s" }],
			}),
		});
		expect((result.details ?? {}).blockIds).toEqual([1]);
	});

	it("unwraps params nested as an arguments object", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		const result = await moltTool.execute("t1", {
			arguments: { topic: "Vision provider switch", ranges: [{ startId: "m001", endId: "m005", summary: "s" }] },
		});
		expect((result.details ?? {}).blockIds).toEqual([1]);
	});

	it("applies one top-level summary to bare ranges (deepseek text tool calls)", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		await moltTool.execute("t1", {
			arguments: JSON.stringify({
				topic: "Vision provider switch",
				ranges: [{ startId: "m001", endId: "m005" }],
				summary: "the real summary",
			}),
		});
		expect(host.state.compressionBlocks[0]?.summary).toContain("the real summary");
		expect(host.state.compressionBlocks[0]?.summary).not.toContain("undefined");
	});

	it("rejects ranges that carry no summary at all", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		await expect(moltTool.execute("t1", { topic: "t", ranges: [{ startId: "m001", endId: "m005" }] })).rejects.toThrow(
			/non-empty summary/,
		);
	});

	it("rejects an unparseable arguments string", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		await expect(moltTool.execute("t1", { arguments: "{not json" })).rejects.toThrow(/could not parse/);
	});

	it("reports missing topic/ranges when nothing arrives", async () => {
		const host = fakeHost();
		seedIds(host);
		const [moltTool] = createTools(host, host.state);
		await expect(moltTool.execute("t1", {})).rejects.toThrow(/topic: required/);
	});

	it("unwraps a nested hash for molt_expand", async () => {
		const host = fakeHost();
		const [, expandTool] = createTools(host, host.state);
		const result = await expandTool.execute("t1", { arguments: JSON.stringify({ hash: "deadbeef".repeat(3) }) });
		expect(result.content[0].text).toContain("no archived original for hash");
	});
});

describe("summarizer output validation", () => {
	it("retries when the summarizer drops a requested range", async () => {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		state.messageIdSnapshot.set("m002", 2000);
		const replies = [
			JSON.stringify({ topic: "t", ranges: [{ startId: "m001", endId: "m001", summary: "a" }] }),
			JSON.stringify({
				topic: "t",
				ranges: [
					{ startId: "m001", endId: "m001", summary: "a" },
					{ startId: "m002", endId: "m002", summary: "b" },
				],
			}),
		];
		let calls = 0;
		const result = await summarizeRanges({
			ranges: [
				{ startId: "m001", endId: "m001" },
				{ startId: "m002", endId: "m002" },
			],
			messages: [],
			state,
			callModel: async () => replies[calls++]!,
		});
		expect(calls).toBe(2);
		expect(result.ranges).toHaveLength(2);
	});

	it("fails after a second incomplete reply instead of molting part of the candidates", async () => {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		state.messageIdSnapshot.set("m002", 2000);
		const partial = JSON.stringify({ topic: "t", ranges: [{ startId: "m001", endId: "m001", summary: "a" }] });
		await expect(
			summarizeRanges({
				ranges: [
					{ startId: "m001", endId: "m001" },
					{ startId: "m002", endId: "m002" },
				],
				messages: [],
				state,
				callModel: async () => partial,
			}),
		).rejects.toThrow(/1\/2 range/);
	});

	it("retries a non-JSON reply once with the rejection reason", async () => {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		const replies = [
			"I cannot help with that.",
			JSON.stringify({ topic: "t", ranges: [{ startId: "m001", endId: "m001", summary: "a" }] }),
		];
		let calls = 0;
		const result = await summarizeRanges({
			ranges: [{ startId: "m001", endId: "m001" }],
			messages: [],
			state,
			callModel: async () => replies[calls++]!,
		});
		expect(calls).toBe(2);
		expect(result.ranges[0]!.summary).toBe("a");
	});

	it("rejects an empty range summary instead of storing an empty block", async () => {
		const state = createState();
		state.messageIdSnapshot.set("m001", 1000);
		await expect(
			summarizeRanges({
				ranges: [{ startId: "m001", endId: "m001" }],
				messages: [],
				state,
				callModel: async () =>
					JSON.stringify({ topic: "t", ranges: [{ startId: "m001", endId: "m001", summary: "  " }] }),
			}),
		).rejects.toThrow(/empty summary/);
	});
});

describe("summarizer model selection", () => {
	const a = { id: "opencode-zen/gpt-6-luna" };
	const b = { id: "opencode-go/glm-5.3-flash" };

	it("skips a resolved model the host has no key for", async () => {
		const keyed = (m: { id: string }) => (m.id.startsWith("opencode-go/") ? "sk-live" : undefined);
		expect(await pickKeyedModel([a, b], keyed)).toBe(b);
	});

	it("keeps the first candidate when it is keyed", async () => {
		const keyed = (m: { id: string }) => (m.id.startsWith("opencode-go/") ? "sk-live" : undefined);
		expect(await pickKeyedModel([b, a], keyed)).toBe(b);
	});

	it("awaits an async registry lookup", async () => {
		const keyed = async (m: { id: string }) => (m.id.startsWith("opencode-go/") ? "sk-live" : undefined);
		expect(await pickKeyedModel([a, b], keyed)).toBe(b);
	});

	it("falls back to the first resolvable model when nothing is keyed", async () => {
		expect(await pickKeyedModel([a, b], () => undefined)).toBe(a);
	});

	it("ignores key lookup when the host exposes none", async () => {
		expect(await pickKeyedModel([undefined, a])).toBe(a);
	});
});
