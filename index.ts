// A durable agent loop: think → act → observe, until the answer is ready.
//
// The agent is a data analyst. It answers questions about your data by
// iteratively writing SQL, reading the results, and — when it needs a human —
// suspending until someone answers. Every turn of the loop is checkpointed to
// Postgres, so the loop survives crashes, redeploys, and Edge Function limits.
import { type Context, Resonate } from "jsr:@resonatehq/supabase@0.4.1";
import { createClient } from "jsr:@supabase/supabase-js@^2";
import Anthropic from "npm:@anthropic-ai/sdk@^0.111";
import postgres from "npm:postgres@^3.4.5";

const resonate = new Resonate();

const claude = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY")! });

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, {
  prepare: false,
  max: 1,
});

const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
);

const MAX_TURNS = 12;

const SYSTEM = `You are a careful data analyst with read-only SQL access to a
Postgres database. Answer the user's question about the data.

Ground rules:
- Discover the schema first (information_schema.columns on schema 'public')
  unless you already know it from earlier in the conversation.
- Prefer a few precise queries over many exploratory ones.
- If the question is ambiguous in a way that changes the answer, use ask_human
  once to clarify rather than guessing.
- When you have the answer, state it plainly with the numbers that support it.`;

// Both tools are strict: the API guarantees inputs validate exactly.
const TOOLS: Anthropic.Tool[] = [
  {
    name: "query",
    description:
      "Run one read-only SQL statement against the Postgres database. " +
      "Call this to inspect the schema or compute results. Runs in a " +
      "READ ONLY transaction; writes fail. Output is capped at 30 rows.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        sql: { type: "string", description: "A single SELECT statement." },
      },
      required: ["sql"],
    },
  },
  {
    name: "ask_human",
    description:
      "Ask the human operator a clarifying question. Call this when the " +
      "user's question is ambiguous in a way that changes the answer. The " +
      "workflow suspends — holding no compute — until a human answers " +
      "(open until the workflow deadline, up to 24h from invocation).",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        question: { type: "string", description: "The question to ask." },
      },
      required: ["question"],
    },
  },
];

resonate.register(
  "analyst",
  async function analyst(ctx: Context, question: string) {
    // The transcript is rebuilt on every replay from checkpointed results:
    // finished turns and tool runs come back from Postgres, not the API.
    const messages: Anthropic.MessageParam[] = [
      { role: "user", content: question },
    ];

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      // Yield the invocation every few turns: the sleep suspends the task, and
      // the resume arrives as a FRESH invocation with a fresh wall clock.
      // Replay reconstructs the transcript from checkpoints in milliseconds.
      if (turn > 0 && turn % 3 === 0) await ctx.sleep(1);

      // One LLM turn, checkpointed. A crash after this line never re-calls
      // the API for this turn — replay returns the stored reply.
      const reply = (await ctx.run(() => converse(messages))) as Turn;

      const text = reply.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) {
        await ctx.run((ctx: Context) => broadcast(ctx.originId, "agent", text));
      }

      if (reply.stop_reason !== "tool_use") {
        await ctx.run((ctx: Context) =>
          broadcast(ctx.originId, "answer", text),
        );
        return text;
      }

      messages.push({ role: "assistant", content: reply.content });

      // Execute every tool call, each as its own checkpointed step, and
      // return ALL results in a single user message (parallel-tool contract).
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const call of reply.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      )) {
        if (call.name === "query") {
          const out = (await ctx.run(() =>
            runQuery((call.input as { sql: string }).sql),
          )) as string;
          await ctx.run((ctx: Context) =>
            broadcast(ctx.originId, "tool", {
              sql: (call.input as { sql: string }).sql,
              result: out.slice(0, 500),
            }),
          );
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: out,
          });
        } else if (call.name === "ask_human") {
          const q = (call.input as { question: string }).question;
          // A latent durable promise: no function attached, resolved out of
          // band by a human. Awaiting it suspends the whole workflow.
          const pending = ctx.promise<string>({
            data: { question: q },
            tags: { "agent:ask": "true" }, // makes asks queryable in SQL
          });
          await ctx.run((ctx: Context) =>
            broadcast(ctx.originId, "ask", { id: pending.id, question: q }),
          );
          const answer = await pending; // ← zero compute until answered
          results.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: `The human answered: ${answer}`,
          });
        }
      }
      messages.push({ role: "user", content: results });
    }

    const capped = "Turn limit reached without a final answer.";
    await ctx.run((ctx: Context) => broadcast(ctx.originId, "answer", capped));
    return capped;
  },
);

resonate.httpHandler();

// ── helpers ──────────────────────────────────────────────────────────────────

// The checkpointed subset of a Message: content blocks + why it stopped.
type Turn = {
  content: (Anthropic.TextBlock | Anthropic.ToolUseBlock)[];
  stop_reason: string | null;
};

async function converse(messages: Anthropic.MessageParam[]): Promise<Turn> {
  const m = await claude.messages.create(
    {
      model: "claude-opus-4-8",
      max_tokens: 8192,
      system: SYSTEM,
      tools: TOOLS,
      messages,
    },
    { timeout: 120_000, maxRetries: 0 }, // durable retry covers failures
  );
  if (m.stop_reason === "refusal") {
    return { content: [], stop_reason: "refusal" };
  }
  return {
    content: m.content.filter(
      (b): b is Anthropic.TextBlock | Anthropic.ToolUseBlock =>
        b.type === "text" || b.type === "tool_use",
    ),
    stop_reason: m.stop_reason,
  };
}

async function runQuery(statement: string): Promise<string> {
  // Reject multi-statement strings: postgres.js sends a plain string over the
  // simple-query protocol, where "COMMIT; INSERT …" would escape READ ONLY.
  if (/;\s*\S/.test(statement.trim())) {
    return "ERROR: run one statement at a time (no ';').";
  }
  try {
    const rows = await sql.begin("read only", async (tx) => {
      await tx`set local statement_timeout = '10s'`; // bound runaway queries
      return tx.unsafe(statement);
    });
    const list = Array.isArray(rows) ? rows.slice(0, 30) : rows;
    const out = JSON.stringify(list, null, 1);
    return out.length > 4000 ? out.slice(0, 4000) + "\n…truncated" : out;
  } catch (e) {
    return `ERROR: ${(e as Error).message}`; // the model sees this and adapts
  }
}

// Broadcast progress on a Supabase Realtime channel (event "step").
const broadcast = (channel: string, kind: string, payload: unknown) =>
  supabase.channel(channel).send({
    type: "broadcast",
    event: "step",
    payload: { kind, payload },
  });
