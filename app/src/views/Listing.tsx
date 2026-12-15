import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType } from "../lib/filetypes";
import { escapeHtml } from "../lib/format";
import { highlightCode } from "../lib/markdown";
import { baseName } from "../lib/paths";
import { classify, identifierAt, symbolAt, type SymbolPosition } from "../lib/symbols";
import type { LineHit } from "../proto";
import { query } from "../state/sessions";
import { jumpBack, jumpTo, viewing } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

const COLOUR_LIMIT = 100_000;
const HIT_LIMIT = 2000;

function findText(text: string, term: string) {
  const pattern = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  let count = 0;
  let offset = 0;
  let html = "";
  for (const match of text.matchAll(pattern)) {
    if (count >= HIT_LIMIT) break;
    html += escapeHtml(text.slice(offset, match.index)) + "<mark>" + escapeHtml(match[0]) + "</mark>";
    offset = match.index + match[0].length;
    count++;
  }
  return { html: html + escapeHtml(text.slice(offset)), count };
}

export function Listing(props: { text: string; path: string; sessionId: string; line?: number; commit?: string; symbol?: SymbolPosition }): JSX.Element {
  const [term, setTerm] = createSignal("");
  const [mark, setMark] = createSignal<number>();
  const [hits, setHits] = createSignal<ReturnType<typeof classify>>();
  const [message, setMessage] = createSignal("");
  const [finding, setFinding] = createSignal(false);
  const [needle, setNeedle] = createSignal("");
  const [position, setPosition] = createSignal(0);
  const [engine, setEngine] = createSignal("");
  const matches = createMemo(() => finding() && needle() ? findText(props.text, needle()) : null);
  let field!: HTMLInputElement;
  let request = 0;
  const [column, setColumn] = createSignal(0);
  let origin = 1;
  onCleanup(() => request++);
  const startFind = () => {
    clear();
    setFinding(true);
    requestAnimationFrame(() => { field.focus(); field.select(); });
  };
  const step = (delta: number) => {
    const count = matches()?.count ?? 0;
    if (count) setPosition((index) => (index + delta + count) % count);
  };
  const clear = () => { request++; setHits(undefined); setMessage(""); setTerm(""); };
  const jump = (hit: LineHit) => {
    clear();
    const base = { kind: "file" as const, sessionId: props.sessionId, commit: props.commit };
    jumpTo({ ...base, path: hit.path, line: hit.line }, { ...base, path: props.path, line: origin });
  };
  const search = (name: string, line = 0, column = 0, direct = false) => {
    origin = line || mark() || props.line || 1;
    setFinding(false);
    setEngine("");
    const run = ++request;
    const source = viewing();
    const canJump = () => direct && source && source === viewing();
    setTerm(name);
    if (/^\d+$/.test(name)) {
      setMark(Math.max(1, Math.min(Number(name), lineCount())));
      clear();
      return;
    }
    if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return;
    const local: LineHit[] = [];
    const lines = rows();
    for (const [index, text] of lines.entries()) {
      if (text.includes(name)) local.push({ path: props.path, text: text.trim(), line: index + 1 });
      if (local.length === 200 || index >= 100_000) break;
    }
    const commit = props.commit ?? null;
    const path = props.path;
    let parsed = classify(name, local);
    let outside: LineHit[] | undefined;
    let semantic = false;
    let parsedMore = local.length === 200 || lines.length > 100_000;
    let outsideMore = false;
    let pending = 2;
    const render = () => {
      if (run !== request) return;
      let result = parsed;
      if (outside && !semantic) {
        const key = (hit: LineHit) => hit.path + "\0" + hit.line;
        const seen = new Set([...parsed.definitions, ...parsed.references].map(key));
        const extra = classify(name, outside.filter((hit) => !seen.has(key(hit))));
        result = {
          definitions: [...parsed.definitions, ...extra.definitions],
          references: [...parsed.references, ...extra.references],
        };
      }
      if (canJump() && (semantic || !pending) && result.definitions.length === 1 && !parsedMore) {
        jump(result.definitions[0]);
        return;
      }
      setHits(result);
      setEngine(semantic ? t.git.semantic : t.git.syntax);
      const any = result.definitions.length || result.references.length;
      const more = parsedMore || (!semantic && (outsideMore || !outside));
      setMessage(pending && !semantic ? t.git.searching : more ? t.git.partial : any ? "" : t.git.none);
    };
    render();
    // A slow language server should not hold up name matches. Likewise, a
    // timed-out repository search must not discard successful semantic results.
    void query(props.sessionId, { kind: "symbols", name, commit }, "lines").then((symbols) => {
      if (run !== request || semantic) return;
      outside = symbols.lines;
      outsideMore = symbols.more;
    }, () => {}).finally(() => { pending--; if (!semantic) render(); });
    void query(props.sessionId, { kind: "navigate", path, name, line, column, commit }, "navigation")
      .then((navigation) => {
        if (run !== request) return;
        parsed = navigation;
        semantic = navigation.semantic;
        parsedMore = navigation.more;
      }, () => {}).finally(() => { pending--; render(); });
  };
  const results = (title: string, entries: LineHit[]) => (
    <Show when={entries.length}>
      <strong>{title} · {entries.length}</strong>
      <For each={entries}>{(hit) => (
        <button type="button" title={hit.path} onClick={() => jump(hit)}>
          <small>{baseName(hit.path)}:{hit.line}</small><code>{hit.text}</code>
        </button>
      )}</For>
    </Show>
  );
  const code = createMemo(() => matches()?.html ?? (
    props.text.length > COLOUR_LIMIT
      ? escapeHtml(props.text)
      : highlightCode(props.text, fileType(props.path).language)),
  );
  const rows = createMemo(() => props.text.split("\n"));
  const lineCount = createMemo(() => {
    const count = rows().length - (props.text.endsWith("\n") ? 1 : 0);
    return Math.max(count, 1);
  });
  const numbers = createMemo(() => Array.from({ length: lineCount() }, (_, at) => at + 1).join("\n"));
  let listing!: HTMLDivElement;
  let source!: HTMLElement;
  let prefix = 0;
  const activeLine = () => mark() ?? props.line ?? 1;
  const navigate = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.metaKey || event.defaultPrevented) return;
    const key = event.key;
    const g = performance.now() < prefix;
    prefix = 0;
    const at = activeLine();
    const row = rows()[at - 1] ?? "";
    if (event.ctrlKey) {
      if (key === "o") jumpBack();
      else if (key === "u" || key === "d") {
        const half = Math.max(1, Math.floor((listing.parentElement?.clientHeight ?? 420) / 42));
        setMark(Math.min(lineCount(), Math.max(1, at + (key === "d" ? half : -half))));
      } else return;
    } else if (g && (key === "d" || key === "r")) {
      const found = identifierAt(row, column());
      if (found) search(found.name, at, found.column, key === "d");
    } else if (key === "g" && !g) prefix = performance.now() + 800;
    else if (key === "g" || key === "G") { setColumn(0); setMark(key === "g" ? 1 : lineCount()); }
    else if (key === "j" || key === "k") setMark(Math.min(lineCount(), Math.max(1, at + (key === "j" ? 1 : -1))));
    else if (key === "h" || key === "l") {
      setMark(at);
      setColumn(Math.max(0, Math.min(row.length - 1, column() + (key === "l" ? 1 : -1))));
    } else if (key === "/") startFind();
    else if (key === "n" || key === "N") step(key === "n" ? 1 : -1);
    else return;
    event.preventDefault();
  };
  createEffect(() => props.text && props.symbol, (symbol) => {
    if (symbol) untrack(() => search(symbol.name, symbol.line, symbol.column, true));
  });
  createEffect(() => props.text && props.line, (line) => {
    if (line && !listing.closest("[hidden]")) listing.focus({ preventScroll: true });
  });
  // Highlighting loads asynchronously. Replacing the text nodes during a
  // selection would discard the quote just as a review comment is started.
  createEffect(code, (html) => {
    const paint = () => {
      const selection = window.getSelection();
      if (selection && !selection.isCollapsed && selection.containsNode(source, true)) return false;
      source.innerHTML = html;
      return true;
    };
    if (paint()) return;
    const changed = () => {
      if (paint()) document.removeEventListener("selectionchange", changed);
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  });
  createEffect(() => matches() && [matches(), position()] as const, (target) => {
    if (!target) return;
    const frame = requestAnimationFrame(() => {
      const room = listing.closest<HTMLElement>(".dock-scroll");
      const active = listing.querySelectorAll("mark")[target[1]];
      if (!room || !active) return;
      listing.querySelector("mark.active")?.classList.remove("active");
      active.classList.add("active");
      const box = active.getBoundingClientRect();
      const outer = room.getBoundingClientRect();
      room.scrollTop += box.top - outer.top - room.clientHeight * .45;
      if (box.right > outer.right || box.left < outer.left + 65) {
        room.scrollLeft += box.left - outer.left - room.clientWidth * .4;
      }
    });
    return () => cancelAnimationFrame(frame);
  });
  createEffect(
    () => (props.text ? (mark() ?? props.line ?? 0) : 0),
    (line) => {
      if (!line) return;
      const frame = requestAnimationFrame(() => {
        const mark = listing.querySelector<HTMLElement>(".viewer-mark");
        const room = listing.closest<HTMLElement>(".dock-scroll");
        if (!mark || !room) return;
        room.scrollTop += mark.getBoundingClientRect().top - room.getBoundingClientRect().top - room.clientHeight * 0.3;
      });
      return () => cancelAnimationFrame(frame);
    },
  );
  return (
    <>
    <div class="code-nav" onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (!needle()) setFinding(false);
      clear();
      listing.focus({ preventScroll: true });
    }}>
      <div class="code-controls">
        <button class="code-find" type="button" title={t.git.find} aria-label={t.git.find} onClick={startFind}>
          <Icon name="search" />
        </button>
        <Show when={finding()}>
          <form onSubmit={(event) => { event.preventDefault(); step(1); }}>
            <input ref={field} type="text" aria-label={t.git.find} placeholder={t.git.find} maxlength={256}
              value={needle()} onInput={(event) => { setNeedle(event.currentTarget.value); setPosition(0); }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.isComposing) {
                  event.preventDefault();
                  step(event.shiftKey ? -1 : 1);
                }
              }} />
            <Show when={matches()}>{(found) => (
              <small>{found().count ? `${position() + 1}/${found().count}${found().count >= HIT_LIMIT ? "+" : ""}` : t.git.noMatches}</small>
            )}</Show>
            <IconButton icon="back" label={t.git.previous} onClick={() => step(-1)} />
            <IconButton icon="chevron" label={t.git.next} onClick={() => step(1)} />
            <IconButton icon="close" label={t.git.closeFind} onClick={() => setFinding(false)} />
          </form>
        </Show>
        <Show when={!finding()}>
        <form onSubmit={(event) => { event.preventDefault(); search(term().trim()); }}>
          <input placeholder={t.git.locate} aria-label={t.git.locate} value={term()} maxlength={160}
            onInput={(event) => { clear(); setTerm(event.currentTarget.value); }} />
          <button type="submit">{t.git.go}</button>
          <span class="muted">{t.git.hint}</span>
          <Show when={hits()}><IconButton icon="close" label={t.common.close} onClick={clear} /></Show>
        </form>
        </Show>
      </div>
      <Show when={hits()}>{(found) => (
        <div class="code-hits">
          <Show when={engine()}><small class="nav-engine">{engine()}</small></Show>
          {results(t.git.definitions, found().definitions)}
          {results(t.git.references, found().references)}
          <Show when={message()}><p class="hint">{message()}</p></Show>
        </div>
      )}</Show>
    </div>
    <div class="viewer-code" ref={listing} tabindex="0" onKeyDown={navigate} title={t.git.keys}>
      <pre class="viewer-gutter" aria-hidden="true">
        {numbers()}
      </pre>
      <pre>
        <code ref={source} onPointerDown={(event) => {
          // macOS turns Control-click into a context menu before click.
          if (!(event.ctrlKey || event.metaKey) || event.button !== 0) return;
          const symbol = symbolAt(event);
          if (!symbol) return;
          event.preventDefault();
          listing.focus({ preventScroll: true });
          search(symbol.name, symbol.line, symbol.column, true);
        }} onClick={(event) => {
          if (event.ctrlKey || event.metaKey) return;
          if (event.defaultPrevented || document.documentElement.hasAttribute("data-space")) return;
          const symbol = symbolAt(event);
          if (symbol) {
            setColumn(symbol.column);
            setMark(symbol.line);
            search(symbol.name, symbol.line, symbol.column);
          }
        }} />
      </pre>
      <Show when={mark() ?? props.line}>{(line) => <div class="viewer-mark" style={{ "--line": line(), "--column": column(),
        "--gutter": "calc(23px + " + String(lineCount()).length + "ch)" }} />}</Show>
    </div>
    </>
  );
}
