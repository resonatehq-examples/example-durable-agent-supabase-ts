# A durable agent loop on Supabase

An AI agent whose loop — think, act, observe, repeat — is checkpointed to Postgres at every step. It runs entirely on a stock Supabase project plus an Anthropic API key: [resonate-pg](https://github.com/resonatehq/resonate-pg) turns the project's Postgres into the durable execution engine, an Edge Function is the worker, and Realtime streams the agent's progress.

The agent is a data analyst. Ask it a question about your data and it iteratively writes SQL, reads the results, and answers. When the question is ambiguous, it asks *you* — and the entire workflow suspends, holding **zero compute**, until a human answers with one SQL statement. That pause holds until the workflow's deadline (up to 24 hours from when it was invoked); the price is one row in Postgres.

```
question ──▶ ┌────────────────────── agent loop ──────────────────────┐
             │  LLM turn (checkpoint)                                 │
             │    ├─ tool: query  → read-only SQL (checkpoint)        │
             │    ├─ tool: ask_human → durable promise… suspend ⏸     │
             │    │                    (human answers via SQL) ──▶ ▶  │
             │    └─ no more tools → final answer                     │
             └──────────────── every arrow survives a crash ──────────┘
```

## Why this is interesting

An agent loop is a conversation your process must not lose. In an ordinary deployment, a crash, a redeploy, or a serverless wall-clock limit mid-loop means the transcript is gone: you re-run every LLM call from the start (paying again, and maybe getting different behavior) or you build a checkpoint store, a retry queue, and a scheduler around the loop.

Here the loop *is* the checkpoint store. Each LLM turn and each tool execution runs inside `ctx.run(...)`, which persists its result to Postgres as it completes. When an invocation dies — or simply suspends — the next invocation **replays** the function: completed steps return instantly from the database (no API calls, no side effects), the in-memory transcript is rebuilt identically, and execution continues from the first step that hasn't happened yet.

Three consequences fall out:

1. **Crashes and redeploys are non-events.** The engine re-delivers the task; replay skips everything already done. An LLM turn is never paid for twice.
2. **Human-in-the-loop costs nothing while waiting.** `ctx.promise()` creates a promise with no function attached. Awaiting it suspends the workflow — the Edge Function returns, and nothing runs anywhere until someone resolves the promise (from SQL, from a dashboard button, from another service).
3. **Serverless limits stop mattering.** Edge Functions cap wall-clock time per invocation (150 s free / 400 s paid). The loop yields every third turn with `ctx.sleep(1)`: the invocation ends, and the resume arrives as a fresh invocation with a fresh wall clock, replaying the transcript in milliseconds. A 50-turn agent is fine.

## Run it

Prereqs: [Supabase CLI](https://supabase.com/docs/guides/cli) (logged in), an [Anthropic API key](https://console.anthropic.com/), and `resonate.sql` from [resonate-pg](https://github.com/resonatehq/resonate-pg).

```bash
# 1 · create and link a project (~1 min)
supabase projects create durable-agent           # prints the project ref
supabase link --project-ref <ref>

# 2 · install the engine + demo data (~5 s)
supabase db query --linked "create extension if not exists pg_cron; create extension if not exists pg_net;"
supabase db query --linked -f resonate.sql       # the entire durable execution server
supabase db query --linked -f seed.sql           # demo orders table + human-answer helpers

# 3 · deploy the agent
mkdir -p supabase/functions/analyst && cp index.ts supabase/functions/analyst/index.ts
supabase functions deploy analyst --no-verify-jwt
supabase secrets set ANTHROPIC_API_KEY=sk-ant-...

# 4 · ask a question
supabase db query --linked "
  select resonate.invoke('analyst-1', 'analyst',
    '[\"Which customer spent the most in June 2026, counting only paid orders? Flag anything odd.\"]'::jsonb,
    'https://<ref>.functions.supabase.co/analyst');"
```

Watch it think in the Dashboard → Realtime → Inspector (join channel `analyst-1`, event `step`), or just read the answer when the promise resolves:

```bash
supabase db query --linked "
  select convert_from(decode(value_data,'base64'),'utf8')::jsonb #>> '{}' as answer
  from resonate.promises where id = 'analyst-1' and state = 'resolved';"
```

### The human-in-the-loop moment

Ask something ambiguous:

```bash
supabase db query --linked "
  select resonate.invoke('analyst-2', 'analyst',
    '[\"How much money did we lose recently?\"]'::jsonb,
    'https://<ref>.functions.supabase.co/analyst');"
```

The agent inspects the data, decides the question genuinely under-determines the answer, and suspends. Its question is now a row:

```bash
supabase db query --linked "select id, question from public.agent_questions;"
```

```
     id      │ question
─────────────┼──────────────────────────────────────────────────────────────
analyst-2.10 │ To calculate "money lost recently," I need two clarifications:
             │ (1) What counts as "lost"? The orders table has 'refunded'
             │ orders ($1,070 total) and 'pending'/unpaid orders ($3,200).
             │ (2) What time window is "recently"?
```

Right now the workflow exists only as rows in Postgres. Answer it — from the SQL editor, `psql`, or anything that can run a query:

```bash
supabase db query --linked "
  select public.answer_agent('analyst-2.10', 'Refunds only. Recently means all of June 2026.');"
```

A fresh invocation wakes within seconds, replays the transcript from checkpoints (no LLM re-calls), delivers the answer to the model, and finishes:

> **You lost $1,070.00 in June 2026.** This comes from **2 refunded orders**, placed on June 5 and June 22, 2026. This counts refunds only, as you specified — pending/unpaid orders are excluded.

## A real transcript

Both runs below executed on a free-tier hosted Supabase project; every number is read straight from the `resonate.promises` table.

**Run 1 — pure tool loop.** "Which customer spent the most in June 2026, counting only paid orders? Flag anything odd." → 5 LLM turns, 22 checkpoints, **32 s**. The agent discovered the schema via `information_schema`, aggregated paid orders, ranked customers, and — unprompted detail — flagged that a single $3,200 *pending* order would flip the ranking if it ever settled, and that two refunds exist but weren't netted out.

**Run 2 — human in the loop.** "How much money did we lose recently?" → the agent queried the data first, found both refunded and pending orders, and asked its clarifying question at `17:23:45`. The workflow then held zero compute for 30 seconds until `answer_agent(...)` at `17:24:15`, resumed in a fresh invocation, and resolved at 63 s total — about half of which was the durable pause. The answer honored both clarifications exactly.

## How each piece works

### The loop (`index.ts`)

```ts
for (let turn = 0; turn < MAX_TURNS; turn++) {
  if (turn > 0 && turn % 3 === 0) await ctx.sleep(1);        // fresh invocation

  const reply = await ctx.run(() => converse(messages));      // LLM turn, checkpointed

  if (reply.stop_reason !== "tool_use") return text;          // done

  for (const call of toolCalls(reply)) {
    if (call.name === "query")
      out = await ctx.run(() => runQuery(call.input.sql));    // tool run, checkpointed
    if (call.name === "ask_human") {
      const pending = ctx.promise<string>({ data: {...} });   // latent promise
      answer = await pending;                                 // suspend: zero compute
    }
  }
  messages.push(...);                                          // rebuilt on replay
}
```

The transcript (`messages`) is ordinary in-memory state. That's safe because everything appended to it comes out of checkpointed steps: on replay, `ctx.run` returns stored results instead of executing, so the array is reconstructed byte-identically and the loop picks up exactly where it stopped. The rule this code follows everywhere: **control flow may only depend on checkpointed values.**

### The tools

- **`query`** runs one statement inside a `READ ONLY` transaction with a 10-second `statement_timeout`, and rejects multi-statement strings before they reach the driver (a bare `COMMIT;` on the simple-query protocol could otherwise end the read-only transaction). Single-statement DML fails at the database, not by prompt-honor. Output truncates to 30 rows / 4 KB; errors come back as text — the model reads the error and adapts, which you can watch it do when it guesses a column name wrong.
- **`ask_human`** creates the latent promise tagged `agent:ask`, so `public.agent_questions` (a view over `resonate.promises`) lists every open question, and `public.answer_agent(id, text)` resolves one through the engine's own RPC. Both are defined in [`seed.sql`](seed.sql). The question stays open until the workflow's deadline — the promise inherits the root timeout, which is at most 24 hours from invocation (so a run that works for hours before asking has correspondingly less time left). An unanswered question times the run out rather than leaking it forever.

Both tool schemas use the Anthropic API's strict mode, so inputs always validate exactly.

### What happens on a crash

The suspension in run 2 *is* the crash story, in slow motion: at the `ask_human` call the invocation ended completely — process gone, memory gone — and 30 seconds later the run continued from nothing but Postgres rows, replaying five turns of transcript in milliseconds without re-calling the model. A crash is the same thing without the human: the invocation stops mid-loop and a later one picks up from the last checkpoint.

The only difference between a suspend and a hard crash is what wakes the run. A suspend is woken by the promise resolving; a hard mid-task death is woken by the engine's task lease (5 minutes by default, set in the shim's `Resonate` constructor) expiring, after which the task is re-delivered automatically. You can prove the hard-death path yourself: busy-loop a worker until the runtime kills it mid-task, and the replacement invocation resumes past the completed checkpoint and re-executes nothing. Redeploying the function between invocations is a non-event for the same reason — a suspended run is just rows, and the next invocation runs whatever version is deployed when it wakes.

## Honest limits

- **Steps are checkpointed exactly once; side effects are at-least-once.** A step interrupted after its side effect but before its checkpoint re-runs on replay. Same contract as every durable-execution system: make side effects idempotent, or accept the rare duplicate. (An LLM call is a safe side effect — a duplicate costs money, not correctness.)
- **One `ctx.run` step must finish within the task lease (5 min) and the invocation wall clock (150 s free / 400 s paid).** Single LLM turns fit easily; don't wrap a 10-minute job in one step — split it or raise the lease.
- **The endpoint is deployed `--no-verify-jwt`** because pg_net can't attach an auth header. Forged tasks are rejected against the database (id + version fence), but the URL is publicly reachable — for production, check a shared-secret header in the handler.
- **Wake-ups ride a 5-second pg_cron tick.** Sleeps and timeouts resolve on the next tick — roughly +2.5 s on average (uniform over the 5-second interval). Scheduler, not stopwatch.
- The agent's SQL runs with the function's database credentials (read-only transaction is the guardrail). Point it at data you'd show the model, or create a restricted role and a dedicated `SUPABASE_DB_URL` secret for it.

## Files

| File | What it is |
|---|---|
| [`index.ts`](index.ts) | The Edge Function: agent loop, tools, Realtime progress |
| [`seed.sql`](seed.sql) | Demo `orders` data + `agent_questions` view + `answer_agent()` |

Built on [resonate-pg](https://github.com/resonatehq/resonate-pg) (Apache-2.0) and [`@resonatehq/supabase`](https://jsr.io/@resonatehq/supabase). Durable execution docs: [docs.resonatehq.io](https://docs.resonatehq.io). Questions: [Resonate Discord](https://resonatehq.io/discord).
