import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { fileType } from "../lib/filetypes";
import { escapeHtml } from "../lib/format";
import { highlightCode } from "../lib/markdown";
import { baseName } from "../lib/paths";
import { classify, symbolAt } from "../lib/symbols";
import type { LineHit } from "../proto";
import { query } from "../state/sessions";
import { view } from "../state/ui";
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

export function Listing(props: { text: string; path: string; sessionId: string; line?: number; commit?: string }): JSX.Element {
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
    if (hit.path === props.path) setMark(hit.line);
    else view({ kind: "file", sessionId: props.sessionId, path: hit.path, line: hit.line, commit: props.commit });
  };
  const search = (name: string, line = 0, column = 0) => {
    setFinding(false);
    setEngine("");
    const run = ++request;
    setTerm(name);
    if (/^\d+$/.test(name)) {
      setMark(Math.max(1, Math.min(Number(name), lineCount())));
      clear();
      return;
    }
    if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return;
    const local: LineHit[] = [];
    const lines = props.text.split("\n", 100_000);
    for (const [index, text] of lines.entries()) {
      if (text.includes(name)) local.push({ path: props.path, text: text.trim(), line: index + 1 });
      if (local.length === 200) break;
    }
    const commit = props.commit ?? null;
    const path = props.path;
    let parsed = classify(name, local);
    let outside: LineHit[] | undefined;
    let semantic = false;
    let parsedMore = local.length === 200 || lines.length < lineCount();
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
  const lineCount = createMemo(() => {
    const count = props.text.split("\n").length - (props.text.endsWith("\n") ? 1 : 0);
    return Math.max(count, 1);
  });
  const numbers = createMemo(() => Array.from({ length: lineCount() }, (_, at) => at + 1).join("\n"));
  let listing!: HTMLDivElement;
  let source!: HTMLElement;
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
      setFinding(false);
      clear();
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
    <div class="viewer-code" ref={listing}>
      <pre class="viewer-gutter" aria-hidden="true">
        {numbers()}
      </pre>
      <pre>
        <code ref={source} onClick={(event) => {
          if (event.ctrlKey || event.defaultPrevented) return;
          const symbol = symbolAt(event);
          if (symbol) search(symbol.name, symbol.line, symbol.column);
        }} />
      </pre>
      <Show when={mark() ?? props.line}>{(line) => <div class="viewer-mark" style={{ "--line": line() }} />}</Show>
    </div>
    </>
  );
}
