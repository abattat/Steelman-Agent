# Steelman Agent

A web app that takes a contested issue and runs an AI agent that argues both sides as strongly as it can, then surfaces the cruxes where the two sides actually disagree.

The agent does four things, and you can watch each one happen live:

1. Frames the question into two opposing positions.
2. Searches the web for evidence supporting Side A and writes the strongest version of that argument.
3. Does the same for Side B.
4. Reads both steelmans and identifies the cruxes — the specific points of disagreement that would actually need to be resolved to settle the debate.

## Run it locally

You need Node 20+ and an Anthropic API key.

```bash
cp .env.local.example .env.local        # paste your key into the new file
npm install
npm run dev
```

Then open http://localhost:3000.

## Stack

- Next.js 15 (App Router) + TypeScript
- Anthropic SDK with Claude's built-in `web_search_20250305` tool
- Server-Sent Events for streaming agent progress to the browser
- Tailwind for styling

## How the agent works

The agent lives in `app/api/steelman/route.ts`. It's a small orchestrator that runs four steps and streams events back to the browser as it goes:

```
runAgent(topic)
  ├── frameStep         → one Claude call, returns { sideA, sideB }
  ├── researchStep(A)   → streaming Claude call with the web_search tool
  │                       emits search queries + source URLs as they happen
  ├── researchStep(B)   → same, for the opposing side
  └── synthesizeStep    → streaming Claude call, drafts the cruxes
```

Each step is an async generator. The orchestrator chains them with `yield*`, which both forwards events live to the browser AND captures each step's return value for the next one. That's why you see search queries, source URLs, and steelman text appearing in real time instead of getting one big response at the end.

The web search is server-side — Claude runs it inside Anthropic's infrastructure, decides what to query and when, and returns the results. I just listen to the events and surface them in the UI.

## Project layout

```
.
├── app/
│   ├── api/steelman/route.ts   # the agent (server)
│   ├── page.tsx                # the UI (client)
│   ├── layout.tsx
│   └── globals.css
├── package.json
├── tsconfig.json
├── tailwind.config.ts
├── next.config.mjs
└── .env.local.example
```

## Config

The default model is `claude-haiku-4-5` (cheapest). Override with `ANTHROPIC_MODEL` in `.env.local` if you want Sonnet or Opus.

Each side does up to 3 web searches — set in the `max_uses` field on the `web_search` tool in `route.ts`.
