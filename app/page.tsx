"use client";

import { useReducer, useRef, useState } from "react";

// ---------- Types ----------

type SideKey = "A" | "B";
type SideInfo = { stance: string; short: string };
type Source = { url: string; title: string };

type StepId = "framing" | "side_a" | "side_b" | "synthesis";

type Step = {
  id: StepId;
  label: string;
  state: "pending" | "running" | "done";
  liveLabel?: string;
};

const INITIAL_STEPS: Step[] = [
  { id: "framing", label: "Frame the question", state: "pending" },
  { id: "side_a", label: "Research Side A", state: "pending" },
  { id: "side_b", label: "Research Side B", state: "pending" },
  { id: "synthesis", label: "Identify cruxes", state: "pending" },
];

const EXAMPLES = [
  "Should the federal minimum wage be raised to $20?",
  "Is nuclear power essential to addressing climate change?",
  "Should colleges drop standardized testing requirements?",
  "Should social media companies be liable for user content?",
];

type State = {
  status: "idle" | "running" | "done" | "error";
  error: string | null;
  topic: string;
  steps: Step[];
  framing: { sideA: SideInfo; sideB: SideInfo } | null;
  searches: { A: string[]; B: string[] };
  sources: { A: Source[]; B: Source[] };
  steelmans: { A: string; B: string };
  steelmanDone: { A: boolean; B: boolean };
  cruxes: string;
  cruxesDone: boolean;
};

const INITIAL_STATE: State = {
  status: "idle",
  error: null,
  topic: "",
  steps: INITIAL_STEPS,
  framing: null,
  searches: { A: [], B: [] },
  sources: { A: [], B: [] },
  steelmans: { A: "", B: "" },
  steelmanDone: { A: false, B: false },
  cruxes: "",
  cruxesDone: false,
};

type ServerEvent =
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

type Action =
  | { type: "start"; topic: string }
  | { type: "event"; event: ServerEvent }
  | { type: "fatal"; message: string };

// ---------- Reducer ----------

function reducer(state: State, action: Action): State {
  if (action.type === "start") {
    return { ...INITIAL_STATE, status: "running", topic: action.topic };
  }
  if (action.type === "fatal") {
    return { ...state, status: "error", error: action.message };
  }

  const e = action.event;
  switch (e.type) {
    case "status": {
      const id = e.step as StepId;
      return {
        ...state,
        steps: state.steps.map((s) =>
          s.id === id
            ? { ...s, state: e.state, liveLabel: e.label ?? s.liveLabel }
            : s,
        ),
      };
    }
    case "framing":
      return { ...state, framing: { sideA: e.sideA, sideB: e.sideB } };
    case "search":
      return {
        ...state,
        searches: {
          ...state.searches,
          [e.side]: [...state.searches[e.side], e.query],
        },
      };
    case "source": {
      const existing = state.sources[e.side];
      if (existing.some((s) => s.url === e.url)) return state;
      return {
        ...state,
        sources: {
          ...state.sources,
          [e.side]: [...existing, { url: e.url, title: e.title }],
        },
      };
    }
    case "steelman_delta":
      return {
        ...state,
        steelmans: {
          ...state.steelmans,
          [e.side]: state.steelmans[e.side] + e.text,
        },
      };
    case "steelman_done":
      return {
        ...state,
        steelmanDone: { ...state.steelmanDone, [e.side]: true },
      };
    case "cruxes_delta":
      return { ...state, cruxes: state.cruxes + e.text };
    case "cruxes_done":
      return { ...state, cruxesDone: true };
    case "complete":
      return { ...state, status: "done" };
    case "error":
      return { ...state, status: "error", error: e.message };
    default:
      return state;
  }
}

// ---------- Page ----------

export default function Page() {
  const [state, dispatch] = useReducer(reducer, INITIAL_STATE);
  const [input, setInput] = useState("");
  const abortRef = useRef<AbortController | null>(null);

  async function start(topicOverride?: string) {
    const topic = (topicOverride ?? input).trim();
    if (!topic) return;
    setInput(topic);
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    dispatch({ type: "start", topic });

    let res: Response;
    try {
      res = await fetch("/api/steelman", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic }),
        signal: ac.signal,
      });
    } catch (e: unknown) {
      dispatch({ type: "fatal", message: e instanceof Error ? e.message : String(e) });
      return;
    }

    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => "");
      dispatch({ type: "fatal", message: `Server error (${res.status}): ${txt || res.statusText}` });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const dataLines = chunk
            .split("\n")
            .filter((l) => l.startsWith("data: "))
            .map((l) => l.slice(6));
          if (dataLines.length === 0) continue;
          try {
            const event = JSON.parse(dataLines.join("\n")) as ServerEvent;
            dispatch({ type: "event", event });
          } catch {
            /* ignore unparseable frames */
          }
        }
      }
    } catch (e: unknown) {
      if ((e as Error)?.name !== "AbortError") {
        dispatch({
          type: "fatal",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  const running = state.status === "running";

  return (
    <main className="mx-auto max-w-6xl px-5 py-8 sm:px-8 sm:py-12">
      <Header />

      <TopicInput
        value={input}
        onChange={setInput}
        disabled={running}
        onSubmit={() => start()}
      />

      {state.status === "idle" && (
        <Examples
          onPick={(t) => {
            setInput(t);
            start(t);
          }}
        />
      )}

      {state.status === "error" && (
        <div className="mt-6 rounded-lg border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          <strong>Something went wrong.</strong> {state.error}
        </div>
      )}

      {state.status !== "idle" && (
        <>
          <TraceBar steps={state.steps} />

          <div className="mt-6 grid grid-cols-1 gap-5 md:grid-cols-2">
            <SideColumn
              accent="blue"
              label="Side A"
              info={state.framing?.sideA}
              searches={state.searches.A}
              sources={state.sources.A}
              steelman={state.steelmans.A}
              done={state.steelmanDone.A}
            />
            <SideColumn
              accent="amber"
              label="Side B"
              info={state.framing?.sideB}
              searches={state.searches.B}
              sources={state.sources.B}
              steelman={state.steelmans.B}
              done={state.steelmanDone.B}
            />
          </div>

          <CruxesPanel
            text={state.cruxes}
            running={
              state.steps.find((s) => s.id === "synthesis")?.state === "running"
            }
            done={state.cruxesDone}
            waiting={!state.steelmanDone.A || !state.steelmanDone.B}
          />
        </>
      )}

      <footer className="mt-16 text-center text-xs text-gray-400">
        By{" "}
        <a
          href="https://www.linkedin.com/in/andrew-battat/"
          target="_blank"
          rel="noreferrer"
          className="hover:text-gray-700 hover:underline"
        >
          Andrew Battat
        </a>
      </footer>
    </main>
  );
}

// ---------- Subcomponents ----------

function Header() {
  return (
    <header className="mb-6">
      <h1 className="serif text-5xl font-semibold tracking-tight">
        Steelman Agent
      </h1>
      <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-gray-600">
        Enter a contested issue. An agent will frame the two strongest sides, search
        the web for evidence, write the best version of each argument, then surface
        the cruxes where the disagreement really lives.
      </p>
    </header>
  );
}

function TopicInput({
  value,
  onChange,
  onSubmit,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  disabled: boolean;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!disabled) onSubmit();
      }}
      className="flex flex-col gap-3 sm:flex-row"
    >
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        placeholder="An issue, claim, or question with two real sides…"
        className="flex-1 rounded-lg border border-gray-300 bg-white px-4 py-3 text-base shadow-sm outline-none transition focus:border-gray-500 focus:ring-2 focus:ring-gray-200 disabled:opacity-60"
      />
      <button
        type="submit"
        disabled={disabled || !value.trim()}
        className="rounded-lg bg-gray-900 px-6 py-3 text-sm font-medium text-white shadow-sm transition hover:bg-gray-800 active:scale-[0.99] disabled:cursor-not-allowed disabled:bg-gray-400"
      >
        {disabled ? "Working…" : "Steelman"}
      </button>
    </form>
  );
}

function Examples({ onPick }: { onPick: (t: string) => void }) {
  return (
    <div className="mt-5 flex flex-wrap items-center gap-2">
      <span className="text-xs uppercase tracking-wider text-gray-500">
        Try:
      </span>
      {EXAMPLES.map((ex) => (
        <button
          key={ex}
          onClick={() => onPick(ex)}
          className="group rounded-full border border-gray-200 bg-white px-3 py-1.5 text-xs text-gray-700 shadow-sm transition hover:border-gray-400 hover:bg-gray-50"
        >
          {ex}
        </button>
      ))}
    </div>
  );
}

function TraceBar({ steps }: { steps: Step[] }) {
  return (
    <div className="mt-7 flex flex-wrap items-center gap-2 rounded-lg border border-gray-200 bg-white p-3 text-sm shadow-sm">
      {steps.map((s, i) => (
        <div key={s.id} className="flex items-center gap-2">
          <StepPill step={s} />
          {i < steps.length - 1 && (
            <span className="select-none text-gray-300">→</span>
          )}
        </div>
      ))}
    </div>
  );
}

function StepPill({ step }: { step: Step }) {
  const styles =
    step.state === "done"
      ? "bg-emerald-50 text-emerald-800 border-emerald-200"
      : step.state === "running"
        ? "bg-blue-50 text-blue-800 border-blue-200"
        : "bg-gray-50 text-gray-500 border-gray-200";
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs ${styles}`}
    >
      {step.state === "running" ? (
        <span className="dot-pulse">●</span>
      ) : step.state === "done" ? (
        <span>✓</span>
      ) : (
        <span>○</span>
      )}
      <span>
        {step.state === "running" && step.liveLabel
          ? step.liveLabel
          : step.label}
      </span>
    </span>
  );
}

function SideColumn({
  label,
  accent,
  info,
  searches,
  sources,
  steelman,
  done,
}: {
  label: string;
  accent: "blue" | "amber";
  info?: SideInfo;
  searches: string[];
  sources: Source[];
  steelman: string;
  done: boolean;
}) {
  const palette =
    accent === "blue"
      ? {
          border: "border-blue-200",
          bg: "bg-blue-50/60",
          chip: "text-blue-700",
          accentBar: "bg-blue-500",
        }
      : {
          border: "border-amber-200",
          bg: "bg-amber-50/60",
          chip: "text-amber-700",
          accentBar: "bg-amber-500",
        };

  const split = splitProseAndSources(steelman);

  return (
    <section
      className={`relative flex flex-col gap-4 overflow-hidden rounded-2xl border ${palette.border} ${palette.bg} p-5 shadow-sm`}
    >
      <div className={`absolute left-0 top-0 h-1 w-full ${palette.accentBar}`} />
      <div className="mt-1">
        <div
          className={`text-[11px] font-semibold uppercase tracking-[0.15em] ${palette.chip}`}
        >
          {label}
        </div>
        <h2 className="mt-1 serif text-2xl font-semibold leading-tight">
          {info?.stance ?? (
            <span className="text-gray-400">Identifying side…</span>
          )}
        </h2>
        {info?.short && (
          <p className="mt-2 text-sm leading-relaxed text-gray-600">{info.short}</p>
        )}
      </div>

      {(searches.length > 0 || sources.length > 0) && (
        <ResearchDetails
          searches={searches}
          sources={sources}
          openByDefault={false}
        />
      )}

      <div className="rounded-xl bg-white p-5 shadow-sm ring-1 ring-gray-100">
        {steelman.length === 0 ? (
          <p className="text-sm italic text-gray-400">
            {info ? "Drafting steelman…" : "Waiting for framing…"}
          </p>
        ) : (
          <div className="steelman-prose serif text-[15px] leading-[1.7] text-gray-900">
            <Prose text={split.prose} />
            {split.sources && (
              <details className="mt-5 border-t border-gray-100 pt-3 text-xs">
                <summary className="cursor-pointer select-none font-sans font-medium text-gray-600 hover:text-gray-900">
                  Citations ({countCitations(split.sources)})
                </summary>
                <pre className="mt-2 whitespace-pre-wrap font-sans text-xs leading-relaxed text-gray-700">
                  {split.sources}
                </pre>
              </details>
            )}
            {!done && <span className="dot-pulse text-gray-400">▍</span>}
          </div>
        )}
      </div>
    </section>
  );
}

function ResearchDetails({
  searches,
  sources,
  openByDefault,
}: {
  searches: string[];
  sources: Source[];
  openByDefault: boolean;
}) {
  return (
    <details
      open={openByDefault}
      className="rounded-lg border border-white/50 bg-white/80 px-3 py-2 text-xs shadow-sm"
    >
      <summary className="flex cursor-pointer select-none items-center justify-between gap-2 font-medium text-gray-700 hover:text-gray-900">
        <span>
          Research
          {sources.length > 0 && (
            <span className="ml-1.5 text-gray-500">
              · {searches.length} search{searches.length === 1 ? "" : "es"},{" "}
              {sources.length} source{sources.length === 1 ? "" : "s"}
            </span>
          )}
        </span>
        <span className="text-gray-400">▾</span>
      </summary>
      <div className="mt-3 space-y-3">
        {searches.length > 0 && (
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-500">
              Search queries
            </div>
            <ul className="space-y-0.5 text-gray-700">
              {searches.map((q, i) => (
                <li key={i} className="truncate">↳ {q}</li>
              ))}
            </ul>
          </div>
        )}
        {sources.length > 0 && (
          <div>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-gray-500">
              Sources read
            </div>
            <ul className="space-y-0.5">
              {sources.map((s, i) => (
                <li key={i} className="truncate">
                  <a
                    href={s.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-blue-700 hover:underline"
                    title={s.url}
                  >
                    {s.title || s.url}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}

function CruxesPanel({
  text,
  running,
  done,
  waiting,
}: {
  text: string;
  running: boolean;
  done: boolean;
  waiting: boolean;
}) {
  return (
    <section className="mt-8">
      {/* Gradient seam suggesting the panel sits between the two sides */}
      <div className="h-px w-full bg-gradient-to-r from-blue-300 via-gray-300 to-amber-300" />
      <div className="rounded-b-2xl border-x border-b border-gray-200 bg-white p-6 shadow-sm sm:p-8">
        <div className="flex items-baseline justify-between gap-4">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-[0.15em] text-gray-500">
              Cruxes
            </div>
            <h2 className="mt-1 serif text-2xl font-semibold leading-tight sm:text-3xl">
              Where the disagreement really lives
            </h2>
          </div>
          {running && !done && (
            <span className="text-xs text-gray-400">
              <span className="dot-pulse">●</span> synthesizing…
            </span>
          )}
        </div>

        <div className="mx-auto mt-5 max-w-3xl">
          {text.length === 0 ? (
            <p className="text-sm italic text-gray-400">
              {waiting
                ? "The agent will identify the cruxes after both steelmans are drafted."
                : running
                  ? "Synthesizing…"
                  : "Waiting…"}
            </p>
          ) : (
            <div className="serif text-[16px] leading-[1.75] text-gray-900">
              <Markdownish text={text} />
              {!done && <span className="dot-pulse text-gray-400">▍</span>}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------- Rendering helpers ----------

/**
 * Splits streamed text on a "Sources:" header. Handles plain `Sources:`,
 * bolded `**Sources:**`, and trailing colon variations.
 */
function splitProseAndSources(text: string): {
  prose: string;
  sources: string | null;
} {
  if (!text) return { prose: "", sources: null };
  const match = text.match(/\n\s*\*{0,2}\s*Sources?\s*:?\s*\*{0,2}\s*\n/i);
  if (!match || match.index === undefined) return { prose: text, sources: null };
  return {
    prose: text.slice(0, match.index).trim(),
    sources: text.slice(match.index + match[0].length).trim(),
  };
}

function countCitations(sources: string): number {
  const matches = sources.match(/^\s*\[\d+\]|\n\s*\[\d+\]/gm);
  return matches ? matches.length : sources.split("\n").filter(Boolean).length;
}

/** Render prose with [N] citations as <sup> and **bold** spans. */
function Prose({ text }: { text: string }) {
  const paragraphs = text.split(/\n\s*\n/);
  return (
    <>
      {paragraphs.map((p, i) => (
        <p key={i} className="mb-3 last:mb-0">{renderInline(p)}</p>
      ))}
    </>
  );
}

function renderInline(text: string): React.ReactNode {
  // First split out bold; then within each non-bold span, split out [N] citations.
  const boldParts = text.split(/(\*\*[^*]+\*\*)/g);
  return boldParts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={i}>{part.slice(2, -2)}</strong>;
    }
    const citationParts = part.split(/(\[\d+\])/g);
    return (
      <span key={i}>
        {citationParts.map((cp, j) =>
          /^\[\d+\]$/.test(cp) ? <sup key={j}>{cp}</sup> : <span key={j}>{cp}</span>,
        )}
      </span>
    );
  });
}

/** Light Markdown rendering for cruxes: **bold**, lines, and basic bullet markers. */
function Markdownish({ text }: { text: string }) {
  const lines = text.split("\n");
  return (
    <>
      {lines.map((line, i) => {
        if (line.trim() === "") return <div key={i} className="h-3" />;
        const isHeader = /^\*\*[^*]+\*\*$/.test(line.trim());
        const className = isHeader ? "mt-4 first:mt-0" : "mb-1";
        return (
          <p key={i} className={className}>
            {renderInline(line)}
          </p>
        );
      })}
    </>
  );
}
