<p align="center">
  <img src="assets/logo.svg" alt="molt — shed stale context, keep the session" width="520">
</p>

# molt — shed stale context, keep the session

Local semantic context optimizer for coding agents: permanently shrinks session context by LLM-summarizing stale conversation ranges — but only when the projected token savings beat the one-time prompt-cache bust a rewrite costs. Shipped as an [omp](https://github.com/can1357/oh-my-pi) adapter; the engine is host-agnostic (see [Harness compatibility](#harness-compatibility)).

Structural compressors (truncation, headroom-style request trimming) shrink _requests_ but never shrink _history_: the full transcript keeps flowing through every call. molt replaces stale ranges in history with dense technical summaries, so every later request is actually smaller. Originals are archived on disk and recoverable verbatim at any time.

## How it works

```mermaid
flowchart TB
    subgraph live["Live turn (omp extension hooks)"]
        A["tool_call / tool_result"] --> B["ToolRecord: fingerprint,<br>turnIndex, tokenEstimate"]
        C["message_end"] --> D["telemetry: real spend,<br>cache read/write tokens"]
        E["context event"] --> F["splicer: splice compression blocks,<br>repair orphans, dedup, purge errors,<br>inject sticky mNNN ids"]
    end
    F --> G{"scheduler gate"}
    G -- "context > 70% or candidates ≥ 10k,<br>net savings > $0" --> H["summarizer<br>(configurable model, default @smol)"]
    G -- gate fails --> F
    H --> I["persistOriginal()<br>~/.omp/agent/molt-archive/&lt;hash&gt;.json"]
    H --> J["CompressionBlock bN"]
    J -.->|"applies on next context event"| F
    K["model"] <--> |"molt tool: compress ranges by mNNN id"| F
    K <--> |"molt_expand hash: verbatim originals"| I
```

molt never blocks a turn. The scheduler runs off-band (managed async): when the gate fires, it summarizes candidate ranges in the background and pushes compression blocks; the blocks splice into context on the **next** `context` event. The model can also molt eagerly via the `molt` tool — compression decisions stay in the model's hands either way.

### The cache-cost gate

Rewriting context busts the provider's prompt cache once. molt schedules that bust only when it pays for itself:

```
projectSavingsUsd = candidateTokens × cacheReadRate × SAVINGS_HORIZON (50 requests)
                  − contextTokens × (cacheWriteRate − cacheReadRate)
                  − summarizerCostEstimate (1000 × input rate + 600 × output rate)
```

The gate **arms** when context usage exceeds `maxContextPercent` (default 0.70) _or_ stale candidate mass reaches 10k tokens — large-window sessions (1M+) accumulate worth-molting history far below 70%. Once armed, it fires when **all** of: auto mode on, stale candidates outside the protected turn window exist, and `projectSavingsUsd > 0` (or unknown pricing with ≥10k candidate tokens). This is the only policy in the codebase — no adaptive thresholds.

### Splice pipeline

Each `context` pass runs, in order: clone messages → apply compression blocks (assistant↔toolCall/toolResult groups kept atomic, summary inserted at the block's anchor) → repair orphaned tool pairs → dedup identical tool calls by input fingerprint → purge stale error outputs → inject sticky `mNNN` markers (ids persist across passes). Idempotent across passes.

A molted range becomes:

```
[Molted section: Overlap Error Fix]
Reported error: molt m163..m184 rejected — overlaps block b20. …
Expand originals: molt_expand hash=<hash>
```

`molt_expand` returns the original messages verbatim from the archive — summaries are lossy, the archive is not.

## Install

```sh
omp plugin install ~/projects/woss/molt   # or github:woss/molt
omp plugin doctor                          # verify loaded
```

Disable your structural compressor after parity (e.g. `omp plugin disable omp-headroom`) — molt replaces its role.

## Configuration

`.omp/molt.json` in the working directory; missing keys fall back to defaults:

| Key                 | Default   | Meaning                                                  |
| ------------------- | --------- | -------------------------------------------------------- |
| `auto`              | `true`    | scheduler-driven molting; `false` = model-invoked only   |
| `maxContextPercent` | `0.7`     | usage ratio above which the gate may fire                |
| `protectTurns`      | `2`       | tool outputs younger than this are never candidates      |
| `maxRangeTokens`    | `20000`   | max estimated tokens per summarized range                |
| `model`             | `"@smol"` | summarizer model spec, resolved via `ctx.models.resolve` |

## How molt works, end to end

### 1. Session lifecycle — one request

Every request flows through the omp extension hooks. molt never blocks: the transform is synchronous but cheap (string estimates, no model calls), and the scheduler runs off-band.

```mermaid
sequenceDiagram
    participant Model as Model / API
    participant Hooks as omp hooks
    participant Splice as Splicer (transform)
    participant Sched as Scheduler (policy)
    participant Sum as Summarizer (@smol)

    Model->>Hooks: request N starts
    Hooks->>Splice: "context" event (full message list)
    Splice->>Splice: splice active blocks, dedup,<br>purge errors, inject mNNN ids
    Splice-->>Hooks: pruned message list (sent upstream)
    Hooks->>Sched: context tokens / window / model cost
    Sched->>Sched: arm? (context > 70% or candidates ≥ 10k)<br>economics? (net savings > $0)
    Sched-->>Sum: fire → summarize candidate ranges (async, off-band)
    Sum-->>Hooks: CompressionBlock bN (applies on request N+1)
    Model->>Hooks: response (message_end)
    Hooks->>Hooks: telemetry: real spend, cache tokens<br>persist molt-state on agent_end
```

Key property: blocks created during request N splice into the request N+1 context — the current request is never delayed or mutated mid-flight.

### 2. Per-pass transform (what every request sees)

Runs in fixed order on a clone of the message list; idempotent across passes:

```mermaid
flowchart TB
    A["clone messages"] --> B["apply compression blocks<br>splice molted ranges, insert synthetic summaries<br>assistant/toolCall/toolResult groups kept atomic"]
    B --> C["repair orphaned pairs<br>drop toolResults without their toolCall, and vice versa"]
    C --> D["dedup tool results<br>same tool + same input fingerprint → older copies pruned<br>(molt, molt_expand, write, edit protected)"]
    D --> E["purge stale errors<br>isError results older than protectTurns"]
    E --> F["apply pruning<br>pruned outputs replaced in place:<br>'[Output removed — duplicate of a later identical call]'"]
    F --> G["inject sticky mNNN ids<br>ids keyed by message timestamp —<br>stable across passes, even after splices"]
```

### 3. The scheduler's decision

```mermaid
flowchart TB
    S["auto mode on?"] -- no --> OFF["model-invoked only<br>(molt tool)"]
    S -- yes --> C{"stale candidates?<br>completed, non-protected tool results<br>older than protectTurns"}
    C -- none --> OFF
    C -- yes --> ARM{"armed?"}
    ARM -- "context > 70% of window" --> ECON
    ARM -- "candidate mass ≥ 10k tokens" --> ECON
    ARM -- neither --> OFF
    ECON{"projectSavingsUsd > 0?"} -- yes --> FIRE["summarize ranges off-band<br>archive originals → hash<br>push block bN for next pass"]
    ECON -- "no (rates known)" --> OFF
    ECON -- "rates unknown" --> FB{"candidates ≥ 10k?"} -- yes --> FIRE
    FB -- no --> OFF
```

Candidate ranges are built largest-first, capped at `maxRangeTokens` (20k) per range. `SAVINGS_HORIZON = 50` requests: the bust is paid once, candidate savings recur — the horizon is what makes the one-time cache bust ever beatable.

### 4. Where every number comes from (savings accounting)

| Number                                      | Counted at                                                             | Counted how often                                              |
| ------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------- |
| `block.savedTokens` (metric row)            | block creation: `sourceTokens − summaryTokens`                         | **once per block**                                             |
| `state.tokensSaved` (feeds dashboard/popup) | block creation, accumulated; recomputed from blocks on session restore | **once per block**                                             |
| `pass.savedTokens` (metric row)             | every context event: `tokensBefore − tokensAfter`                      | every request — telemetry only, never accumulated into savings |
| `realSpendUsd`, cache tokens                | every finalized assistant message (`message_end`)                      | once per request, from provider usage                          |

Savings are counted exactly once — at block creation. The per-pass shrink is deliberately _not_ accumulated: the same active blocks re-splice on every request, and re-counting them is how savings counters inflate ~100×.

### 5. State & storage

| Artifact                                                    | Where                                                 | Survives restarts |
| ----------------------------------------------------------- | ----------------------------------------------------- | ----------------- |
| `molt-state` — blocks, `messageIds` (ts→mNNN), spend, rates | omp session entry stream (`appendEntry`)              | yes, per session  |
| `molt-metric` — append-only `block`/`pass` rows             | omp session entry stream                              | yes, per session  |
| Originals archive — `&lt;sha256-24&gt;.json` per molt       | `~/.omp/agent/molt-archive/`                          | yes, all sessions |
| Dashboards                                                  | read the counters above (server RPC or omp dashboard) | —                 |

Message identity is the load-bearing detail: the model references ranges by `mNNN`, ids map to message timestamps, blocks splice by timestamp intervals, and `molt_expand` retrieves by archive hash. Ids are sticky — a splice never shifts the ids of surviving messages, so deferred references stay valid.

## Tools & commands

- **`molt`** — model-invoked compression: `{topic, ranges: [{startId, endId, summary}]}` by `mNNN` id. Overlap errors name the conflicting block's span so the model can self-correct.
- **`molt_expand`** — `{hash}` → verbatim original messages from the archive.
- **`/molt stats`** — blocks, tokens saved, real spend, cache totals.
- **`/molt auto on|off`** — toggle the scheduler.
- **`/molt sweep [N]`** — mark the last N tool outputs for immediate summarization.

## Harness compatibility

molt is **harness-agnostic by design**: `src/types.ts` defines the boundary (`HostAdapter` + `Summarizer`), and everything under `src/core/` — scheduler, splicer, state, telemetry, archive, engine, tools — talks to the host exclusively through it. Adapters are thin glue (~100–200 lines) that wire a harness's hooks and model API into the boundary.

**Shipped adapters:**

- **omp** (`src/adapters/omp.ts`, wired by `src/index.ts`) — compiles against `@oh-my-pi/pi-coding-agent`'s `ExtensionAPI` (`pi.on`, `pi.registerTool`, `pi.appendEntry`, `ctx.models`, `ctx.getContextUsage`), calls models through `@oh-my-pi/pi-ai`, ships via the omp plugin manifest (`"omp": { "extensions": [...] }`, installs with `omp plugin install`), persists state in omp's session entry stream, and assumes omp's hook handler budget (30 s, 2 s on shutdown).

**Adding an adapter** (`src/adapters/<host>.ts`): implement `HostAdapter` (the four touchpoints plus session messages/metrics), implement `Summarizer` against that host's model API, and call core's `molt(adapter, summarizer)`. Hosts without a context hook omit `onContextEvent` and the engine degrades to eager-tool-only mode. Message identity is the non-trivial part: block ranges reference stable per-message IDs, so a host without native IDs must stamp fingerprint IDs on messages in its adapter. The engine carries over untouched.

## Development

```sh
bun install
bun run typecheck   # tsc --noEmit
bun test            # vitest run
```

Architecture: `src/index.ts` (omp entry) · `src/types.ts` (`HostAdapter`/`Summarizer` boundary) · `src/adapters/omp.ts` (pi hook wiring + model call) · `src/core/` — `engine.ts` (host-agnostic wiring) · `scheduler.ts` (cache-cost policy) · `summarizer.ts` (LLM blocks) · `splicer.ts` (context transform) · `state.ts` (shapes + persistence) · `telemetry.ts` (spend) · `archive.ts` (originals) · `tools.ts` (`molt`, `molt_expand`) · `server/molt.ts` (paseo RPC stats handler).

## License

MIT
