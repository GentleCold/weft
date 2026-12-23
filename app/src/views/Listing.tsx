import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { HIT_LIMIT, literal } from "../lib/find";
import { fileType } from "../lib/filetypes";
import { escapeHtml } from "../lib/html";
import { highlightCode } from "../lib/markdown";
import { baseName } from "../lib/paths";
import { identifierAt, symbolAt, symbolGesture, wordMotion, type SymbolPosition } from "../lib/symbols";
import type { LineHit } from "../proto";
import { query } from "../state/sessions";
import { currentVisit, jumpTo, mayFocusViewer, takeSymbol, type Viewing } from "../state/ui";
import { t } from "../strings";
import { findBar } from "./FindBar";
import { IconButton } from "./ui";

function findText(text: string, term: string) {
  const pattern = literal(term);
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

export function Listing(props: {
  text: string | undefined; path: string; sessionId: string; line?: number; commit?: string;
  target?: Extract<Viewing, { kind: "file" }>;
}): JSX.Element {
  const [term, setTerm] = createSignal("");
  // Until the first decode completes a find request still has work to do.
  // An empty decoded file, like any other miss, completes that request.
  const [decoded, setDecoded] = createSignal(untrack(() => props.text));
  const displayed = () => decoded() ?? "";
  // A visit to the same line still needs to reveal it after a manual scroll.
  type Cursor = { line: number; column: number; mode: "target" | "jump" | "move" | "click" };
  const [cursor, point] = createSignal<Cursor | undefined>((previous) => {
    const target = props.target;
    return target?.line ? { line: target.line, column: target.symbol?.column ?? 0, mode: "target" } : previous;
  });
  const mark = () => cursor()?.line;
  const column = () => cursor()?.column ?? 0;
  const [hits, setHits] = createSignal<{ definitions: LineHit[]; references: LineHit[] }>();
  const [notice, setNotice] = createSignal("");
  const [picked, pick] = createSignal<{ name: string; line: number; column: number }>();
  const [message, setMessage] = createSignal("");
  const [engine, setEngine] = createSignal("");
  const [miss, setMiss] = createSignal<SymbolPosition>();
  const gesture = symbolGesture();
  const find = findBar(() => matches()?.count ?? 0, () => clear(), () => listing.focus({ preventScroll: true }));
  const matches = createMemo(() => {
    const text = decoded();
    return find.needle() && text !== undefined ? findText(text, find.needle()) : null;
  });
  let request = 0;
  let origin = 1;
  let lookup: AbortController | undefined;
  const cancel = () => { request++; lookup?.abort(); lookup = undefined; };
  onCleanup(cancel);
  const invalidate = () => {
    cancel();
    setHits(undefined);
    setMessage("");
    setNotice("");
    setMiss(undefined);
    pick(undefined);
  };
  const clear = () => { invalidate(); setTerm(""); };
  const jump = (hit: LineHit) => {
    clear();
    const base = { kind: "file" as const, sessionId: props.sessionId, commit: props.commit };
    jumpTo({ ...base, path: hit.path, line: hit.line }, { ...base, path: props.path, line: origin });
  };
  const search = (name: string, line = 0, column = 0, direct = false) => {
    origin = line || mark() || props.line || 1;
    find.close();
    setEngine("");
    clear();
    const run = request;
    const current = currentVisit();
    const canJump = () => direct && current() && !listing.closest("[hidden]");
    if (!direct) setTerm(name);
    if (/^\d+$/.test(name)) {
      listing.focus({ preventScroll: true });
      point({ line: Math.max(1, Number(name)), column: 0, mode: "jump" });
      clear();
      return;
    }
    if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(name)) return;
    const commit = props.commit ?? null;
    const path = props.path;
    const session = props.sessionId;
    const { signal } = lookup = new AbortController();
    const navigation = () => query(session,
      { kind: "navigate", path, name, line, column, commit, references: !direct }, "navigation", signal);
    if (direct) {
      // No repository-wide text search for a definition. A name match can
      // never send the reader to a different file or cover the patch.
      setNotice(t.git.searching);
      const missing = () => {
        if (run !== request) return;
        setNotice("");
        if (canJump()) setMiss({ name, line, column });
      };
      void navigation().then((result) => {
        if (run !== request) return;
        setNotice("");
        if (!canJump()) return;
        if (!result.more && result.definitions.length === 1) return jump(result.definitions[0]);
        if (result.semantic && result.definitions.length) {
          setHits(result);
          setEngine(t.git.semantic);
        } else missing();
      }, missing);
      return;
    }
    // Only an explicit search, including gr, lists text occurrences. They
    // never become guessed declarations. Prefer semantic results once ready.
    setHits({ definitions: [], references: [] });
    setMessage(t.git.searching);
    const found = navigation().catch(() => undefined);
    const matches = query(session, { kind: "symbols", name, commit }, "lines", signal).catch(() => undefined);
    const publish = (definitions: LineHit[], references: LineHit[], more: boolean, engine: string) => {
      if (run !== request) return;
      setHits({ definitions, references });
      setEngine(engine);
      setMessage(more ? t.git.partial : definitions.length || references.length ? "" : t.git.none);
    };
    void found.then(async (result) => {
      if (run !== request) return;
      if (result?.semantic) {
        lookup?.abort();
        return publish(result.definitions, result.references, result.more, t.git.semantic);
      }
      const extra = await matches;
      if (run !== request) return;
      const definitions = result?.definitions ?? [];
      const references = result?.references ?? [];
      const key = (hit: LineHit) => hit.path + "\0" + hit.line;
      const seen = new Set([...definitions, ...references].map(key));
      for (const hit of extra?.lines ?? []) if (!seen.has(key(hit))) references.push(hit);
      publish(definitions, references, !!result?.more || !extra || extra.more, t.git.syntax);
    });
  };
  const results = (title: string, entries: LineHit[]) => (
    <Show when={entries.length}>
      <strong>{title} · {entries.length}</strong>
      <For each={entries} keyed={(hit) => hit.path + "\0" + hit.line}>{(hit) => (
        <button type="button" title={hit().path} onClick={() => jump(hit())}>
          <small>{baseName(hit().path)}:{hit().line}</small><code>{hit().text}</code>
        </button>
      )}</For>
    </Show>
  );
  const code = createMemo(() => matches()?.html ?? highlightCode(displayed(), fileType(props.path).language));
  const rows = createMemo(() => displayed().replace(/\n$/, "").split("\n"));
  const lineCount = () => rows().length;
  const numbers = createMemo(() => Array.from({ length: lineCount() }, (_, at) => at + 1).join("\n"));
  let listing!: HTMLDivElement;
  let source!: HTMLElement;
  let prefix = "";
  let expires = 0;
  const requested = () => mark() ?? props.line;
  const missing = () => (requested() ?? 1) > lineCount();
  const activeLine = createMemo(() => missing() ? 1 : requested() ?? 1);
  const navigate = (event: KeyboardEvent) => {
    if (event.isComposing || event.altKey || event.metaKey || event.defaultPrevented) return;
    const key = event.key;
    const previous = performance.now() < expires ? prefix : "";
    prefix = "";
    const at = activeLine();
    const row = rows()[at - 1] ?? "";
    const count = parseInt(previous) || 1;
    const col = Math.min(column(), Math.max(0, row.length - 1));
    const move = (line: number, col = column(), center = false) => {
      point({ line: Math.min(lineCount(), Math.max(1, line)), column: Math.max(0, col), mode: center ? "jump" : "move" });
    };
    if (event.ctrlKey) {
      if (key === "u" || key === "d") {
        const half = Math.max(1, Math.floor((listing.parentElement?.clientHeight ?? 420) / 42));
        move(at + (key === "d" ? half : -half), undefined, true);
      } else return;
    } else if (previous.endsWith("g") && ["d", "D", "r"].includes(key)) {
      const found = identifierAt(row, col);
      if (found) search(found.name, at, found.column, key !== "r");
    } else if ((key === "g" && !previous.endsWith("g")) ||
        (/^\d$/.test(key) && (key !== "0" || previous) && previous.length < 6)) {
      prefix = previous + key;
      expires = performance.now() + 1000;
    } else if (key === "g" || key === "G") move(key === "G" && !previous ? lineCount() : count, 0, true);
    else if (key === "j" || key === "ArrowDown") move(at + count);
    else if (key === "k" || key === "ArrowUp") move(at - count);
    else if (key === "h" || key === "ArrowLeft") move(at, col - count);
    else if (key === "l" || key === "ArrowRight") move(at, Math.min(row.length - 1, col + count));
    else if (key === "0" || key === "Home") move(at, 0);
    else if (key === "^") move(at, row.search(/\S/));
    else if (key === "$" || key === "End") move(at, row.length - 1);
    else if (key === "w" || key === "b" || key === "e") {
      const next = wordMotion(rows(), at, col, key, count);
      move(next.line, next.column);
    } else if (key === "/") find.open();
    else if (key === "n" || key === "N") find.step(key === "n" ? 1 : -1);
    else if (key === "Escape" && (hits() || find.opened())) {
      clear();
      find.close();
      event.stopPropagation();
    } else return;
    event.preventDefault();
  };
  // Find survives revalidation, but symbol positions belong to one source.
  createEffect(() => displayed(), invalidate);
  const ready = createMemo(() => !!displayed());
  createEffect(() => ready() && props.target, (target) => {
    if (!target || !target.line || listing.closest("[hidden]")) return;
    clear();
    // A line target can predate the reader's find request while the
    // file is still decoding. Only a fresh navigation owns the field.
    const focus = mayFocusViewer();
    if (focus) {
      find.close();
      listing.focus({ preventScroll: true });
    }
    const symbol = untrack(() => takeSymbol(target));
    if (symbol && focus) untrack(() => search(symbol.name, symbol.line, symbol.column, true));
  });
  // Keep the gutter, matches and cursor on the selected revision. Syntax
  // highlighting can also arrive late and must not detach selected nodes.
  const whenUnselected = (apply: () => void) => {
    const selected = () => {
      const range = window.getSelection();
      return range && !range.isCollapsed && range.containsNode(source, true);
    };
    if (!selected()) return apply();
    const changed = () => {
      if (selected()) return;
      document.removeEventListener("selectionchange", changed);
      apply();
    };
    document.addEventListener("selectionchange", changed);
    return () => document.removeEventListener("selectionchange", changed);
  };
  createEffect(() => props.text, (value) => whenUnselected(() => { setDecoded(value); }));
  createEffect(code, (html) => whenUnselected(() => { source.innerHTML = html; }));
  createEffect(() => matches() && [find.request(), find.position(), matches()] as const, (target) => {
    if (!target) return;
    if (!target[2]?.count) return find.consume();
    const frame = requestAnimationFrame(() => {
      const room = listing.closest<HTMLElement>(".dock-scroll");
      const active = listing.querySelectorAll("mark")[target[1]];
      if (!room || !active) return;
      listing.querySelector("mark.active")?.classList.remove("active");
      active.classList.add("active");
      if (!find.pending()) return;
      find.consume();
      const box = active.getBoundingClientRect();
      const outer = room.getBoundingClientRect();
      room.scrollTop += box.top - outer.top - room.clientHeight * .45;
      if (box.right > outer.right || box.left < outer.left + 65) {
        room.scrollLeft += box.left - outer.left - room.clientWidth * .4;
      }
    });
    return () => cancelAnimationFrame(frame);
  });
  // A cached source can be shorter than the revision we jumped from.
  // Wait for the requested line, but never replay a completed command.
  const movement = createMemo(() => cursor() ?? (props.line && { mode: "target" as const }));
  let handled: ReturnType<typeof movement>;
  // A newer search supersedes even a target beyond the cached file.
  createEffect(() => find.needle() && find.request(), (action) => {
    if (action) handled = untrack(movement);
  });
  createEffect(
    () => ready() && !missing() && movement(),
    (target) => {
      if (!target || target === handled || target.mode === "click") return;
      const { mode } = target;
      const frame = requestAnimationFrame(() => {
        if (target === handled) return;
        handled = target;
        const mark = listing.querySelector<HTMLElement>(".viewer-mark");
        const room = listing.closest<HTMLElement>(".dock-scroll");
        if (!mark || !room) return;
        const outer = room.getBoundingClientRect();
        const box = mark.getBoundingClientRect();
        const offset = box.top - outer.top;
        if (mode !== "move") room.scrollTop += offset - room.clientHeight * .3;
        else if (offset < 62) room.scrollTop += offset - 62;
        else if (box.bottom > outer.bottom - 22) room.scrollTop += box.bottom - outer.bottom + 22;
        const cursor = mark.querySelector("i")?.getBoundingClientRect();
        if (cursor && (cursor.right > outer.right || cursor.left < outer.left + 65)) {
          room.scrollLeft += cursor.left - outer.left - room.clientWidth * .4;
        }
      });
      return () => cancelAnimationFrame(frame);
    },
  );
  return (
    <>
    <div class="code-nav" onKeyDown={(event) => {
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopPropagation();
      find.close();
      clear();
      listing.focus({ preventScroll: true });
    }}>
      <div class="code-controls">
        <find.Controls />
        <Show when={!find.opened()}>
        <form onSubmit={(event) => { event.preventDefault(); search(term().trim()); }}>
          <input placeholder={t.git.locate} aria-label={t.git.locate} value={term()} maxlength={160}
            onInput={(event) => { clear(); setTerm(event.currentTarget.value); }} />
          <button type="submit">{t.git.go}</button>
          <Show when={picked()} fallback={<span class="muted" role="status" title={notice()}>
            <Show when={notice()} fallback={<>
              <span class="jump-hint">{!touch && t.git.hint}</span>
              <span class="tile-title" title={props.path}>{baseName(props.path)}</span>
            </>}>{notice()}</Show>
          </span>}>{(at) => <>
            <button type="button" onClick={() => search(at().name, at().line, at().column, true)}>{t.git.definition}</button>
            <button type="button" onClick={() => search(at().name, at().line, at().column)}>{t.git.references}</button>
          </>}</Show>
          <Show when={hits()}><IconButton icon="close" label={t.common.close} onClick={clear} /></Show>
        </form>
        </Show>
      </div>
      <Show when={miss()}>{(token) =>
        <div class="symbol-miss" role="status">
          <span>{t.git.noDefinition} · <code>{token().name}</code></span>
          <button type="button" onClick={() => search(token().name, token().line, token().column)}>{t.git.byName}</button>
        </div>
      }</Show>
      <Show when={displayed() && missing()}>
        <p class="hint problem" role="status">{t.viewer.lineMissing(requested()!)}</p>
      </Show>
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
          if (!gesture.press(event)) return;
          const symbol = symbolAt(event);
          if (!symbol) return;
          event.preventDefault();
          listing.focus({ preventScroll: true });
          search(symbol.name, symbol.line, symbol.column, true);
        }} onClick={(event) => {
          if (!gesture.plain(event)) return;
          const symbol = symbolAt(event);
          if (symbol) {
            point({ line: symbol.line, column: symbol.column, mode: "click" });
            clear();
            if (touch) pick(symbol);
            else listing.focus({ preventScroll: true });
          }
        }} />
      </pre>
      <Show when={requested() && !missing()}><div class="viewer-mark" aria-hidden="true" style={{ "--line": activeLine(),
        "--gutter": "calc(23px + " + String(lineCount()).length + "ch)" }}>
        <span>{(rows()[activeLine() - 1] ?? "").slice(0, column())}<i /></span>
      </div></Show>
    </div>
    </>
  );
}
