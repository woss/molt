// molt — model-invoked tools: molt (compress) + molt_expand (archive recall)

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { ARCHIVE_DIR, persistOriginal } from "./archive.ts";
import type { CompressionBlock, MoltState } from "./state.ts";
import { collectRangeMessages, estimateRangeSourceTokens, estimateTokens } from "./splicer.ts";
import type { HostAdapter, MoltToolDef } from "../types.ts";

/** Replace (bN) placeholders in a summary with the referenced block's stored content. */
function expandBlockPlaceholders(summary: string, state: MoltState): string {
	return summary.replace(/\(b(\d+)\)/g, (match, idStr: string) => {
		const block = state.compressionBlocks.find((b) => b.id === Number(idStr) && b.active);
		return block ? `[Previously compressed: ${block.topic}]\n${block.summary}` : match;
	});
}

/**
 * Some models (deepseek via the text tool-call protocol) nest the real params
 * inside an `arguments` key as a JSON string — OpenAI function-call shape.
 * Unwraps that wrapper; explicit top-level fields win over nested ones.
 */
function unwrapNestedArgs(params: Record<string, unknown>): Record<string, unknown> {
	const wrapped = params.arguments;
	if (wrapped === undefined || wrapped === null) return params;
	let inner: unknown = wrapped;
	if (typeof inner === "string") {
		try {
			inner = JSON.parse(inner);
		} catch {
			throw new Error("arguments: could not parse JSON string — pass the params object directly");
		}
	}
	if (inner === null || typeof inner !== "object" || Array.isArray(inner)) {
		throw new Error("arguments: expected a JSON object of params");
	}
	return { ...(inner as Record<string, unknown>), ...params };
}

function unknownIdError(id: string, state: MoltState): Error {
	const numericId = (s: string) => Number(/(\d+)/.exec(s)?.[1] ?? "0");
	const known = [...state.messageIdSnapshot.keys()].sort((a, b) => numericId(a) - numericId(b));
	const parts: string[] = [];
	if (known.length > 0) {
		let nearest = "";
		const num = /m(\d+)/i.exec(id)?.[1];
		if (num) {
			const target = Number(num);
			const near = known
				.filter((k) => k !== id)
				.sort((a, b) => Math.abs(numericId(a) - target) - Math.abs(numericId(b) - target))
				.slice(0, 2)
				.sort((a, b) => numericId(a) - numericId(b));
			if (near.length > 0) nearest = `; nearest known: ${near.join(", ")}`;
		}
		parts.push(`snapshot holds ${known.length} id(s) (${known[0]}..${known[known.length - 1]})${nearest}`);
	}
	const activeBlocks = state.compressionBlocks.filter((b) => b.active).map((b) => `b${b.id}`);
	if (activeBlocks.length > 0) parts.push(`active blocks: ${activeBlocks.slice(-3).join(", ")}`);
	const hint = parts.length > 0 ? ` (${parts.join("; ")})` : " (no ids registered yet)";
	return new Error(`Unknown message ID: ${id}${hint}. Use an id from a visible <molt-id> tag.`);
}

function resolveIdToTimestamp(rawId: string, field: "startTimestamp" | "endTimestamp", state: MoltState): number {
	const id = rawId.trim();
	const blockMatch = id.match(/^b(\d+)$/i);
	if (blockMatch) {
		const block = state.compressionBlocks.find((b) => b.id === Number(blockMatch[1]) && b.active);
		if (!block) throw unknownIdError(id, state);
		return block[field];
	}
	const ts = state.messageIdSnapshot.get(id);
	if (ts === undefined) throw unknownIdError(id, state);
	return ts;
}

/** Anchor: first raw message strictly after the range; end+1 fallback avoids Infinity at tool time. */
function resolveAnchorTimestamp(endTimestamp: number, state: MoltState): number {
	let anchor: number | null = null;
	for (const ts of state.messageIdSnapshot.values()) {
		if (ts > endTimestamp && (anchor === null || ts < anchor)) anchor = ts;
	}
	return anchor ?? endTimestamp + 1;
}

export interface CreateBlocksResult {
	blockIds: number[];
	expandedSummaries: string[];
}

/** Shared range→block logic for the molt tool and the scheduler path. */
export function createBlocks(
	topic: string,
	ranges: Array<{ startId: string; endId: string; summary: string }>,
	state: MoltState,
	sourceTokens?: number[],
): CreateBlocksResult {
	const blockIds: number[] = [];
	const expandedSummaries: string[] = [];

	for (const [i, range] of ranges.entries()) {
		const startTimestamp = resolveIdToTimestamp(range.startId, "startTimestamp", state);
		const endTimestamp = resolveIdToTimestamp(range.endId, "endTimestamp", state);
		if (startTimestamp > endTimestamp) {
			throw new Error(`Range start "${range.startId}" must appear before end "${range.endId}"`);
		}
		if (!Number.isFinite(startTimestamp) || !Number.isFinite(endTimestamp)) {
			throw new Error(`Range "${range.startId}..${range.endId}" resolved to a non-finite timestamp`);
		}

		for (const existing of state.compressionBlocks) {
			if (!existing.active) continue;
			if (!Number.isFinite(existing.startTimestamp) || !Number.isFinite(existing.endTimestamp)) continue;
			if (startTimestamp <= existing.endTimestamp && existing.startTimestamp <= endTimestamp) {
				// The model can't see bN spans in its context; name them so it can retry with a corrected range.
				const spanId = (ts: number) => {
					for (const [id, t] of state.messageIdSnapshot) if (t === ts) return id;
					return String(ts);
				};
				throw new Error(
					`Overlapping ranges not supported: ${range.startId}..${range.endId} overlaps block b${existing.id} (${spanId(existing.startTimestamp)}..${spanId(existing.endTimestamp)}). Use a range outside it.`,
				);
			}
		}

		const anchorTimestamp = resolveAnchorTimestamp(endTimestamp, state);
		if (typeof range.summary !== "string" || range.summary.trim().length === 0) {
			throw new Error(`Range "${range.startId}..${range.endId}": summary must be a non-empty string`);
		}
		const expandedSummary = expandBlockPlaceholders(range.summary, state);
		const summaryTokens = estimateTokens(expandedSummary);
		const block: CompressionBlock = {
			id: state.nextBlockId++,
			topic,
			summary: expandedSummary,
			startTimestamp,
			endTimestamp,
			anchorTimestamp,
			active: true,
			sourceTokens: Math.max(0, sourceTokens?.[i] ?? 0),
			summaryTokenEstimate: summaryTokens,
			createdAt: Date.now(),
		};
		// Counted exactly once, here — never per pass (applyCompressionBlocks re-splices every request).
		state.tokensSaved += Math.max(0, block.sourceTokens - summaryTokens);
		state.compressionBlocks.push(block);
		blockIds.push(block.id);
		expandedSummaries.push(expandedSummary);
	}

	return { blockIds, expandedSummaries };
}

export function createTools(host: HostAdapter, state: MoltState): MoltToolDef[] {
	const moltTool: MoltToolDef = {
		name: "molt",
		label: "Molt Context",
		description:
			"Compress ranges of conversation into dense technical summaries to manage context. " +
			"Use only <molt-id> boundary IDs visible in context (mNNN for messages, bN for previously molted blocks). " +
			"startId must appear before endId, and both must already exist — never guess an id past the newest visible tag. " +
			"Batch independent ranges in one call. " +
			"Via bash: pass args as -j '<json>' (inline), @FILE, or - (stdin); " +
			"-j requires the JSON inline, and strings must escape newlines as \\n.",
		parameters: Type.Object({
			topic: Type.Optional(Type.String({ description: "Short label (3-5 words), e.g. 'Auth Exploration'" })),
			ranges: Type.Optional(
				Type.Union(
					[
						Type.Array(
							Type.Object({
								startId: Type.String({ description: "Message ID marking range start (m001, b2)" }),
								endId: Type.String({ description: "Message ID marking range end (m042, b5)" }),
								summary: Type.String({
									description: "Exhaustive technical summary replacing all content in range",
								}),
							}),
							{ description: "One or more ranges to molt" },
						),
						Type.String({ description: "JSON-encoded ranges array — prefer passing the array directly" }),
					],
					{ description: "One or more ranges to molt" },
				),
			),
		}),
		async execute(_toolCallId, params) {
			const args = unwrapNestedArgs(params);
			const topic = args.topic;
			if (typeof topic !== "string" || topic.length === 0) {
				throw new Error("topic: required non-empty string");
			}
			type MoltRange = { startId: string; endId: string; summary: string };
			let requested: MoltRange[] = [];
			const rawRanges = args.ranges;
			if (typeof rawRanges === "string") {
				try {
					requested = JSON.parse(rawRanges) as MoltRange[];
				} catch {
					throw new Error("ranges: could not parse JSON string; pass an array of {startId, endId, summary}");
				}
			} else if (Array.isArray(rawRanges)) {
				// Element shape is enforced by the tool schema at the harness boundary.
				requested = rawRanges as MoltRange[];
			}
			if (requested.length === 0) {
				throw new Error(
					"ranges: required — array of {startId, endId, summary} (may arrive nested in an `arguments` JSON string)",
				);
			}
			// Some models put one summary at the top level and leave the per-range
			// field out (deepseek text tool calls). Apply it to bare ranges instead
			// of template-stringifying `undefined` into the block.
			const fallbackSummary = typeof args.summary === "string" ? args.summary : "";
			requested = requested.map((r) => ({
				startId: String(r?.startId ?? ""),
				endId: String(r?.endId ?? ""),
				summary: typeof r?.summary === "string" && r.summary.trim().length > 0 ? r.summary : fallbackSummary,
			}));
			if (requested.some((r) => r.summary.trim().length === 0)) {
				throw new Error("ranges: every range needs a non-empty summary (or one top-level summary for all ranges)");
			}
			// Archive originals + embed the recall marker, same contract as runAutoMolt.
			const messages = host.sessionMessages();
			const originals = collectRangeMessages(messages, state, requested);
			const hash = originals.length > 0 ? await persistOriginal(originals) : null;
			const ranges = hash
				? requested.map((r) => ({ ...r, summary: `${r.summary}\n\nExpand originals: molt_expand hash=${hash}` }))
				: requested;
			const sourceTokens = estimateRangeSourceTokens(messages, state, requested);
			const { blockIds, expandedSummaries } = createBlocks(topic, ranges, state, sourceTokens);
			host.persistState?.();
			const sourceTotal = sourceTokens.reduce((a, b) => a + b, 0);
			const summaryTotal = expandedSummaries.reduce((a, s) => a + estimateTokens(s), 0);
			host.appendMetric({
				kind: "block",
				ts: Date.now(),
				blockIds,
				topic,
				sourceTokens: sourceTotal,
				summaryTokens: summaryTotal,
				savedTokens: Math.max(0, sourceTotal - summaryTotal),
			});
			host.notify?.(`Molted: ${topic} (${requested.length} range(s))`, "info");
			return {
				content: [{ type: "text", text: `Molted ${requested.length} range(s): ${topic}` }],
				details: { blockIds, topic, archiveHash: hash },
			};
		},
	};

	const expandTool: MoltToolDef = {
		name: "molt_expand",
		label: "Expand Molted Originals",
		description:
			"Retrieve the full original messages of a molted section by hash. " +
			'Use the hash from "Expand originals: molt_expand hash=<hash>" markers in molted summaries.',
		parameters: Type.Object({
			hash: Type.Optional(Type.String({ description: "24-char archive hash" })),
		}),
		async execute(_toolCallId, params) {
			const hash = unwrapNestedArgs(params).hash;
			if (typeof hash !== "string" || hash.length === 0) {
				throw new Error("hash: required 24-char archive hash");
			}
			try {
				const original = await readFile(join(ARCHIVE_DIR, `${hash}.json`), "utf8");
				return { content: [{ type: "text", text: original }] };
			} catch {
				return {
					content: [{ type: "text", text: `molt_expand: no archived original for hash ${hash}` }],
					isError: true,
				};
			}
		},
	};

	return [moltTool, expandTool];
}
