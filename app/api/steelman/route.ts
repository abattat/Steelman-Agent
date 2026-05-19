import Anthropic from "@anthropic-ai/sdk";

// Run on the Node.js runtime (the Anthropic SDK uses Node APIs).
export const runtime = "nodejs";
// We need this to be dynamic — it's a streaming endpoint.
export const dynamic = "force-dynamic";
// Allow long-running responses (Claude searches + drafts can take 30-60s).
export const maxDuration = 300;

const MODEL = process.env.ANTHROPIC_MODEL || "claude-haiku-4-5";

// ---------- Types shared with the frontend ----------

type SideKey = "A" | "B";

type SideInfo = { stance: string; short: string };

type AgentEvent =
  | { type: "status"; step: string; state: "running" | "done"; label?: string }
  | { type: "framing"; sideA: SideInfo; sideB: SideInfo }
  | { type: "search"; side: SideKey; query: string }
  | { type: "source"; side: SideKey; url: string; title: string }
  | { type: "steelman_delta"; side: SideKey; text: string }
  | { type: "steelman_done"; side: SideKey }
  | { type: "cruxes_delta"; text: string }
  | { type: "cruxes_done" }
  | { type: "complete" }
  | { type: "error"; message: string };

// ---------- The HTTP entry point ----------

export async function POST(req: Request) {
  let topic: string;
  try {
    const body = await req.json();
    topic = (body.topic ?? "").toString().trim();
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  if (!topic) return new Response("Missing topic", { status: 400 });
  if (!process.env.ANTHROPIC_API_KEY) {
    return new Response("ANTHROPIC_API_KEY not set on the server", { status: 500 });
  }

  const client = new Anthropic();
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: AgentEvent) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      try {
        for await (const event of runAgent(client, topic)) {
          send(event);
        }
        send({ type: "complete" });
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        send({ type: "error", message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // disable buffering for nginx-like proxies
    },
  });
}

// ---------- The orchestrator ----------
//
// This is the "agent". It runs four discrete steps and yields events as it
// goes. `yield*` delegates to each sub-generator, so search/source/text
// deltas inside a step flow live through the same channel back to the
// browser, AND we capture the sub-generator's return value (e.g. the
// finished steelman text) as the expression value of `yield* ...`.

async function* runAgent(
  client: Anthropic,
  topic: string,
): AsyncGenerator<AgentEvent> {
  // 1. FRAMING — identify the two sides.
  const framing = yield* frameStep(client, topic);

  // 2 & 3. RESEARCH each side sequentially, with web search.
  const steelmanA = yield* researchStep(client, topic, framing.sideA, "A");
  const steelmanB = yield* researchStep(client, topic, framing.sideB, "B");

  // 4. SYNTHESIZE the cruxes.
  yield* synthesizeStep(client, topic, framing, steelmanA, steelmanB);
}

// ---------- Step 1: Framing ----------

async function* frameStep(
  client: Anthropic,
  topic: string,
): AsyncGenerator<AgentEvent, { sideA: SideInfo; sideB: SideInfo }> {
  yield { type: "status", step: "framing", state: "running", label: "Identifying the two sides…" };

  const msg = await client.messages.create({
    model: MODEL,
    max_tokens: 600,
    system:
      "You frame contested questions fairly. You identify the two most substantive, opposing positions a reasonable person could hold. Avoid strawmen.",
    messages: [
      {
        role: "user",
        content: `Identify the two strongest opposing positions on this topic. Return ONLY a JSON object with this exact shape:

{
  "sideA": { "stance": "<short label, e.g. 'For raising the federal minimum wage'>", "short": "<1-sentence core claim>" },
  "sideB": { "stance": "<the opposing label>", "short": "<1-sentence core claim>" }
}

Topic: ${topic}

JSON only. No preamble, no markdown fences.`,
      },
    ],
  });

  const text = (msg.content.find((b) => b.type === "text") as { text: string } | undefined)?.text ?? "";
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error(`Framing step could not parse JSON. Got: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(match[0]) as { sideA: SideInfo; sideB: SideInfo };

  yield { type: "framing", sideA: parsed.sideA, sideB: parsed.sideB };
  yield { type: "status", step: "framing", state: "done" };
  return parsed;
}

// ---------- Steps 2 & 3: Research + draft each steelman ----------
//
// Uses Claude's server-side web_search tool. Claude decides what to search,
// reads the results, and writes the steelman in one streaming call. We
// surface every search query and source URL to the UI as they happen.

async function* researchStep(
  client: Anthropic,
  topic: string,
  side: SideInfo,
  sideKey: SideKey,
): AsyncGenerator<AgentEvent, string> {
  const stepName = `side_${sideKey.toLowerCase()}`;
  yield {
    type: "status",
    step: stepName,
    state: "running",
    label: `Researching: ${side.stance}…`,
  };

  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 4096,
    system:
      "You are a researcher building the STRONGEST possible case for a particular position. " +
      "Use the web_search tool to find rigorous, recent evidence — peer-reviewed studies, official " +
      "statistics, authoritative reporting, and the most thoughtful advocates of the position. " +
      "Write in good faith as an intelligent advocate of this view would. No strawmen, no hedging " +
      "about the other side, no 'on the other hand'. This is one side's strongest case.",
    // The web_search server tool is accepted by the API but is not yet in
    // the SDK's narrow `Tool` union type, so we cast. Shape is per Anthropic
    // docs: https://docs.anthropic.com/en/docs/build-with-claude/tool-use/web-search-tool
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 } as any],
    messages: [
      {
        role: "user",
        content: `Topic: ${topic}

Position to steelman: "${side.stance}"
Core claim: ${side.short}

Task:
1. Use web_search (up to 3 queries) to gather strong evidence and the most compelling arguments for THIS position.
2. Write a rigorous steelman of 300-450 words that a serious advocate of this view would endorse as a fair representation.
3. Use inline numbered citations like [1], [2] in the prose.
4. End the response with a "Sources:" block — one line per source, formatted as:  [1] Title — URL

Output the steelman prose and the Sources block. Nothing else (no preamble, no headers like "Steelman:").`,
      },
    ],
  });

  // Track current server_tool_use block so we can extract the query for the
  // UI. The query may arrive on `content_block_start` or be streamed in via
  // `input_json_delta` events — we handle both.
  let currentToolUse:
    | { jsonParts: string[]; queryEmitted: boolean }
    | null = null;
  let fullText = "";

  // The SDK's event union is broad and evolves between versions. The shapes
  // below are stable per Anthropic's streaming docs; we use loose typing to
  // avoid brittle union-narrowing churn.
  for await (const raw of stream) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const event = raw as any;

    if (event.type === "content_block_start") {
      const block = event.content_block;
      if (block?.type === "server_tool_use" && block?.name === "web_search") {
        currentToolUse = { jsonParts: [], queryEmitted: false };
        if (block.input?.query) {
          yield { type: "search", side: sideKey, query: block.input.query };
          currentToolUse.queryEmitted = true;
        }
      } else if (block?.type === "web_search_tool_result") {
        const content = block.content;
        if (Array.isArray(content)) {
          for (const r of content) {
            if (r?.type === "web_search_result" && r.url) {
              yield {
                type: "source",
                side: sideKey,
                url: r.url,
                title: r.title || r.url,
              };
            }
          }
        }
      }
    } else if (event.type === "content_block_delta") {
      const delta = event.delta;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        fullText += delta.text;
        yield { type: "steelman_delta", side: sideKey, text: delta.text };
      } else if (
        delta?.type === "input_json_delta" &&
        typeof delta.partial_json === "string" &&
        currentToolUse
      ) {
        currentToolUse.jsonParts.push(delta.partial_json);
      }
    } else if (event.type === "content_block_stop") {
      if (currentToolUse && !currentToolUse.queryEmitted) {
        const joined = currentToolUse.jsonParts.join("");
        if (joined) {
          try {
            const parsed = JSON.parse(joined) as { query?: string };
            if (parsed.query) {
              yield { type: "search", side: sideKey, query: parsed.query };
            }
          } catch {
            /* partial / malformed JSON — ignore */
          }
        }
      }
      currentToolUse = null;
    }
  }

  // Make sure the stream is fully resolved before yielding done.
  await stream.finalMessage();

  yield { type: "steelman_done", side: sideKey };
  yield { type: "status", step: stepName, state: "done" };

  return fullText;
}

// ---------- Step 4: Synthesize the cruxes ----------

async function* synthesizeStep(
  client: Anthropic,
  topic: string,
  framing: { sideA: SideInfo; sideB: SideInfo },
  steelmanA: string,
  steelmanB: string,
): AsyncGenerator<AgentEvent> {
  yield { type: "status", step: "synthesis", state: "running", label: "Identifying the cruxes…" };

  const stream = client.messages.stream({
    model: MODEL,
    max_tokens: 1500,
    system:
      "You are an analyst who identifies the genuine cruxes of a debate — the specific factual " +
      "or value disagreements such that, if resolved, one side would meaningfully update toward the other. " +
      "You write tightly and avoid platitudes like 'both sides have a point'.",
    messages: [
      {
        role: "user",
        content: `Topic: ${topic}

Side A — ${framing.sideA.stance}
Steelman:
${steelmanA}

Side B — ${framing.sideB.stance}
Steelman:
${steelmanB}

Identify the 3-5 core CRUXES of this debate. For each crux, output exactly this structure:

**1. <The crux phrased as a question both sides are answering differently>**
- Side A believes: <one sentence>
- Side B believes: <one sentence>
- What would resolve it: <one sentence — what evidence, experiment, or value clarification would move the needle>

Keep each crux to ~3 lines. Total response ~400 words. No intro, no outro — start with "**1." and end after the last crux's "What would resolve it" line.`,
      },
    ],
  });

  for await (const raw of stream) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const event = raw as any;
    if (event.type === "content_block_delta") {
      const delta = event.delta;
      if (delta?.type === "text_delta" && typeof delta.text === "string") {
        yield { type: "cruxes_delta", text: delta.text };
      }
    }
  }

  await stream.finalMessage();
  yield { type: "cruxes_done" };
  yield { type: "status", step: "synthesis", state: "done" };
}
