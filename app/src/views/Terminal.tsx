// A terminal: a shell on a machine, drawn by xterm.js. The shell
// belongs to the machine and runs on when this view is shut; the view shows
// what it wrote and types into it.

import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { ITheme, Terminal as Xterm } from "@xterm/xterm";

import { mac, touch } from "../lib/device";
import { readText, writeText } from "../lib/clipboard";
import { terminalQr } from "../lib/terminalQr";
import { openExternal, webAddress } from "../lib/web";
import { relativeTime } from "../lib/format";
import { byId } from "../lib/list";
import { projectName } from "../lib/names";
import { hub, targetOfMachine } from "../state/hub";
import { connectMachine, content, retryMachine } from "../state/sessions";
import {
  end,
  follow,
  interrupt,
  newTerminal,
  resize,
  restart,
  resumeTerminal,
  type Screen,
  type Shell,
  type Size,
  type as typeInto,
  unfollow,
} from "../state/terminals";
import { confirm, mayFocusViewer, setZoomed, terminalFocus, viewing } from "../state/ui";
import { t } from "../strings";
import { popup } from "./ContextMenu";
import { Select } from "./pick";
import { Dialog, Icon, IconButton } from "./ui";

export function TerminalDialog(props: { machineId?: string; onClose: () => void }): JSX.Element {
  const machines = createMemo(() => hub.machines.filter((m) => m.endpoint));
  const [picked, setMachine] = createSignal(untrack(() =>
    props.machineId ?? machines().find((m) => m.online)?.id ?? machines()[0]?.id));
  const machine = () => byId(machines(), picked());
  const id = () => machine()?.id ?? "";
  const projects = createMemo(() => hub.projects.filter((p) => p.machine_id === id()));
  const [directory, choose] = createSignal("");
  const cwd = () => directory() ? byId(projects(), directory())?.cwd : "~";
  const running = () => content.terminals[id()];
  createEffect(id, (key) => {
    const target = targetOfMachine(key);
    if (target) connectMachine(target);
  });
  return (
    <Dialog compact title={t.term.name} onClose={props.onClose}>
      <div class="shell-list">
        <div class="shell-actions">
          <Select small label={t.usage.machines} value={id()} options={machines().map((m) => (
            { value: m.id, label: m.name, icon: "machine" as const }))} onChange={(value) => {
              setMachine(value);
              choose("");
            }} />
        </div>
        <div class="shell-actions">
          <Select small label={t.term.directory} value={directory()} placeholder={t.term.homeDirectory}
            options={[{ value: "", label: t.term.homeDirectory, icon: "home" }, ...projects().map((p) => (
              { value: p.id, label: projectName(p), note: p.cwd, icon: "folder" as const }))]} onChange={choose} />
          <IconButton icon="plus" label={t.term.another} disabled={!machine()?.online || !cwd()}
            onClick={() => {
              const dir = cwd();
              if (!machine()?.online || !dir) return;
              props.onClose();
              newTerminal(id(), dir);
            }} />
        </div>
        <Show when={content.daemons[id()] === "online" && running()}
          fallback={<Show when={content.rejections[id()]}
            fallback={<p class="muted">{machine()?.online ? t.term.waiting : t.term.offline}</p>}>
            {(reason) => <p class="problem">{reason()} <button type="button"
              onClick={() => retryMachine(targetOfMachine(id()))}>{t.link.reconnect}</button></p>}
          </Show>}>
          <For fallback={<p class="muted">{t.term.empty}</p>} each={running()} keyed={(entry) => entry.id}>
            {(terminal, at) => (
              <button type="button" class="shell-row" title={terminal().cwd}
                onClick={() => { props.onClose(); resumeTerminal(id(), terminal()); }}>
                <span class="term-status" data-term="running" />{t.term.numbered(at() + 1)}
                <bdi>{terminal().cwd}</bdi><time>{relativeTime(terminal().at / 1000)}</time>
              </button>
            )}
          </For>
        </Show>
      </div>
    </Dialog>
  );
}

/** xterm.js is large: it loads when the first terminal is shown. */
async function loadXterm() {
  const [terminal, fit, links] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"),
    import("@xterm/addon-web-links"), import("@xterm/xterm/css/xterm.css")]);
  return { Terminal: terminal.Terminal, FitAddon: fit.FitAddon, WebLinksAddon: links.WebLinksAddon };
}

const FONT_SIZE = 13;

/** The app's light look: ink on paper, the caret and what is marked in the
 *  app's highlight, and the sixteen colours at the palette's hues, each dark
 *  enough to read on white. */
const THEME: ITheme = {
  background: "#ffffff",
  foreground: "#1a1a1a",
  cursor: "#9e4a2d",
  cursorAccent: "#ffffff",
  selectionBackground: "#f9cdb8",
  selectionInactiveBackground: "#fce6db",
  scrollbarSliderBackground: "#88868466",
  scrollbarSliderHoverBackground: "#888684a6",
  scrollbarSliderActiveBackground: "#656361cc",
  black: "#1a1a1a",
  red: "#ac312a",
  green: "#207633",
  yellow: "#8e6201",
  blue: "#1c62b6",
  magenta: "#913990",
  cyan: "#10777c",
  white: "#656361",
  brightBlack: "#4e4d4b",
  brightRed: "#d03830",
  brightGreen: "#228639",
  brightYellow: "#9b6c0a",
  brightBlue: "#2274d7",
  brightMagenta: "#ad47ac",
  brightCyan: "#158388",
  brightWhite: "#777573",
};

/** The keys a phone's keyboard lacks, in a row under the terminal. */
const KEYS = [
  { label: t.term.esc, send: "\x1b" },
  { label: t.term.tab, send: "\t" },
  { label: t.term.ctrl, ctrl: true },
  // An arrow is one drawing, turned by quarters from pointing up.
  { name: t.term.left, arrow: "D", turns: 3 },
  { name: t.term.down, arrow: "B", turns: 2 },
  { name: t.term.up, arrow: "A", turns: 0 },
  { name: t.term.right, arrow: "C", turns: 1 },
] as const;

/** `text` as typed with Ctrl held, where there is such a key. */
function withCtrl(text: string): string {
  const code = text.toUpperCase().charCodeAt(0);
  return text.length === 1 && code >= 0x40 && code <= 0x5f ? String.fromCharCode(code - 0x40) : text;
}

/** Opens a link a program wrote, once the user has seen where it leads: the
 *  words it stands under may say anything. Only the web is opened. */
async function openLink(event: MouseEvent, address: string, hidden: boolean): Promise<void> {
  if (!(event.ctrlKey || event.metaKey || touch) || !webAddress(address)) return;
  event.preventDefault();
  if (!hidden || await confirm(t.term.linkConfirm(address), t.common.openLink)) openExternal(address);
}

/** What the bar says of a terminal, where there is something to say. */
interface Note {
  text: string;
  failed: boolean;
}

type Status = "waiting" | "running" | "replaying" | Note;

export function TerminalView(props: {
  terminal: Shell;
  /** Shuts the tab of this terminal. */
  onShut: () => void;
}): JSX.Element {
  // A view shows one terminal for as long as it lives.
  const shell = untrack(() => props.terminal);
  const { machineId, termId } = shell;
  let command!: HTMLInputElement;
  const [problem, setProblem] = createSignal("");
  const [ending, setEnding] = createSignal(false);
  let endTimer: number | undefined;
  const [selected, setSelected] = createSignal(false);
  const [copied, setCopied] = createSignal(false);
  const [qr, setQr] = createSignal<string | null>(null);
  const scan = terminalQr(setQr);
  const copy = async () => {
    if (!term?.hasSelection()) return;
    try {
      await writeText(term.getSelection());
      setCopied(true);
      setProblem("");
    } catch {
      setProblem(t.term.copyFailed);
    }
  };
  let box!: HTMLDivElement;
  let term: Xterm | undefined;
  createEffect(terminalFocus, (request) => {
    if (touch || request?.id !== termId || !term) return;
    const frame = requestAnimationFrame(() => {
      if (box.clientWidth && !box.closest("[inert]") && viewing() === shell && mayFocusViewer()) term?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });
  // A shell that is over leaves a note.
  const [status, setStatus] = createSignal<Status>("waiting");
  // The Ctrl of the row of keys: held for the next character typed.
  const [ctrl, setCtrl] = createSignal(false);
  // How large the screen is, once it was fitted.
  const [size, setSize] = createSignal<Size>();

  const interruptCommand = () => {
    if (!canEnd() || !interrupt(termId)) setProblem(t.term.inputFailed);
    else setProblem("");
    setCtrl(false);
  };
  const send = (data: string) => {
    if (!ready()) return;
    if (!typeInto(termId, ctrl() ? withCtrl(data) : data)) setProblem(t.term.inputFailed);
    setCtrl(false);
  };
  const press = (key: (typeof KEYS)[number]) => {
    if ("ctrl" in key) setCtrl((held) => !held);
    else if ("arrow" in key) send(`\x1b${term?.modes.applicationCursorKeysMode ? "O" : "["}${key.arrow}`);
    else send(key.send);
    term?.focus();
  };

  onSettled(() => {
    let shut = false;
    let frame = 0;
    let watcher: ResizeObserver | undefined;
    const family = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace";
    const begin = async () => {
      const { Terminal, FitAddon, WebLinksAddon } = await loadXterm();
      // The cells are measured with the font: it has to be there first.
      await document.fonts.load(`${FONT_SIZE}px ${family}`).catch(() => {});
      if (shut) return;
      const made = new Terminal({
        disableStdin: true,
        fontFamily: family,
        fontSize: FONT_SIZE,
        // As code reads in the rest of the app.
        fontWeight: "400",
        fontWeightBold: "700",
        lineHeight: 1.08,
        customGlyphs: true,
        theme: THEME,
        // A program that paints for a dark terminal stays readable.
        minimumContrastRatio: 4.5,
        cursorBlink: window.matchMedia("(prefers-reduced-motion: no-preference)").matches,
        scrollback: 5000,
        linkHandler: { activate: (event, address) => void openLink(event, address, true) },
      });
      const fit = new FitAddon();
      made.loadAddon(fit);
      made.loadAddon(new WebLinksAddon((event, url) => void openLink(event, url, false)));
      made.open(box);
      // The GPU renderer draws box and block glyphs edge to edge. Keep
      // the DOM renderer usable when the WebView has no WebGL context.
      void import("@xterm/addon-webgl").then(({ WebglAddon }) => {
        if (shut) return;
        const renderer = new WebglAddon();
        renderer.onContextLoss(() => renderer.dispose());
        made.loadAddon(renderer);
      }).catch(() => {});
      made.onSelectionChange(() => {
        setSelected(made.hasSelection());
        setCopied(false);
      });
      term = made;
      const sized = () => ({ cols: made.cols, rows: made.rows });
      let replay = 0;
      const screen: Screen = {
        inputFailed() { setProblem(t.term.inputFailed); },
        waiting() {
          replay++;
          made.options.disableStdin = true;
          setStatus("waiting");
        },
        write(bytes, anew, phase) {
          scan(bytes, anew);
          if (anew) made.reset();
          const current = phase === "live" ? replay : ++replay;
          if (phase !== "live") {
            made.options.disableStdin = true;
            setStatus("replaying");
          }
          // Keep credits with the emulator until it has parsed the block.
          // Never answer historical escape sequences while catching up.
          return new Promise<void>((done) => made.write(bytes, () => {
            done();
            if (shut || phase !== "caught_up" || replay !== current) return;
            made.options.disableStdin = false;
            setStatus("running");
          }));
        },
        ended(code, error) {
          replay++;
          made.options.disableStdin = true;
          const text = error ? t.term.failed(error) : code === null ? t.term.gone : t.term.ended(code);
          setStatus({ text, failed: !!error });
          if (endTimer !== undefined) {
            window.clearTimeout(endTimer);
            endTimer = undefined;
            setEnding(false);
            if (!error) props.onShut();
          }
        },
      };
      let following = false;
      const refit = () => {
        frame = 0;
        // A view that is hidden has no size to fit, and asks for nothing: a
        // shell is started as large as it is shown.
        if (box.clientWidth === 0 || box.clientHeight === 0 || !fit.proposeDimensions()) return;
        fit.fit();
        if (following) return;
        following = true;
        setSize(sized());
        follow(shell, sized(), screen);
        if (!touch && viewing() === shell && mayFocusViewer() && !box.closest("[inert]")) made.focus();
      };
      made.onResize((next) => {
        setSize(next);
        resize(termId, next);
      });
      made.onData((data) => {
        // A program's question (where is the cursor?) is answered through
        // here as well. Old ones were answered long ago, and of the devices
        // that show the terminal only the one in use answers.
        const inUse = document.hasFocus() && document.activeElement === made.textarea;
        if (inUse) send(data);
      });
      // xterm disables keyboard processing during replay. Capture only
      // the explicit interrupt, leaving a selection available for copy.
      box.addEventListener("keydown", (event) => {
        if (!event.ctrlKey || event.altKey || event.metaKey || event.isComposing ||
            event.key.toLowerCase() !== "c" || made.hasSelection()) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.shiftKey && !event.repeat) interruptCommand();
      }, true);
      made.attachCustomKeyEventHandler((event) => {
        if (event.altKey || event.isComposing) return true;
        if (event.ctrlKey && event.key === "`") return false;
        const mod = event.ctrlKey || (mac && event.metaKey);
        const letter = mod ? event.key.toLowerCase() : "";
        const copying = letter === "c" && (event.shiftKey || event.metaKey || made.hasSelection());
        const pasting = letter === "v" && (mac && event.metaKey || event.ctrlKey && event.shiftKey);
        if (!copying && !pasting) return true; // Leave Ctrl+V and unselected Ctrl+C to the shell.
        if (event.type === "keydown") {
          event.preventDefault();
          if (copying) void copy();
          else void paste();
        }
        return false;
      });
      box.addEventListener("paste", (event) => {
        const text = event.clipboardData?.getData("text/plain");
        if (!text) return;
        event.preventDefault();
        event.stopPropagation();
        void paste(text);
      }, true);
      box.addEventListener("contextmenu", (event) => {
        popup(event, [
          { icon: "copy", label: t.term.copy, disabled: !made.hasSelection(), onSelect: copy },
          { icon: "paste", label: t.term.paste, disabled: !ready() || !!over(), onSelect: () => void paste() },
          { label: t.menu.all, onSelect: () => made.selectAll() },
        ], () => made.focus());
      });
      // The shell is as large as the device in use shows it.
      made.textarea?.addEventListener("focus", () => resize(termId, sized()));
      // Tells the size the view has now, and each one it has later.
      watcher = new ResizeObserver(() => {
        frame ||= requestAnimationFrame(refit);
      });
      watcher.observe(box);
    };
    begin().catch((error: Error) => setStatus({ text: t.term.failed(error.message), failed: true }));
    return () => {
      shut = true;
      window.clearTimeout(endTimer);
      cancelAnimationFrame(frame);
      watcher?.disconnect();
      unfollow(termId);
      term?.dispose();
    };
  });

  const finish = async () => {
    if (over()) return props.onShut();
    if (!canEnd() || !await confirm(t.term.endConfirm, t.term.end)) return;
    if (over()) return props.onShut();
    if (!canEnd() || !end(termId)) return setProblem(t.term.disconnected);
    // A successful send does not prove the shell has exited.
    setEnding(true);
    endTimer = window.setTimeout(() => {
      endTimer = undefined;
      setEnding(false);
      setProblem(t.term.unconfirmed);
    }, 15_000);
  };
  const cwd = () => content.terminals[machineId]?.find((entry) => entry.id === termId)?.cwd ?? shell.cwd;
  const offline = () => content.daemons[machineId] !== "online";
  const canEnd = () => !offline() && !ending() && (status() === "running" || status() === "replaying");
  const ready = () => !offline() && !ending() && status() === "running";
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!command.value || !ready()) return;
    if (!typeInto(termId, `${command.value}\r`)) return setProblem(t.term.inputFailed);
    setProblem("");
    command.value = "";
    command.focus();
  };
  const paste = async (fromEvent?: string) => {
    try {
      const text = fromEvent ?? await readText();
      if (!text || !term) return;
      if (/[\p{Cc}]/u.test(text) && !(await confirm(t.term.multiline, t.term.paste))) return;
      if (!ready()) return setProblem(t.term.disconnected);
      setProblem("");
      term.focus();
      term.paste(text);
    } catch {
      setProblem(t.term.pasteFailed);
      term?.focus();
    }
  };
  const over = () => {
    const current = status();
    return typeof current === "object" ? current : undefined;
  };
  /** What the bar says: of a shell that is over, or of one still to be reached. */
  const note = (): Note | undefined => {
    if (over()) return over();
    if (offline()) return { text: t.term.offline, failed: false };
    if (ending()) return { text: t.term.ending, failed: false };
    if (status() === "replaying") return { text: t.term.replaying, failed: false };
    return status() === "waiting" ? { text: t.term.waiting, failed: false } : undefined;
  };
  /** How the terminal is, as the colour of its mark. */
  const mark = () => {
    const ended = over();
    if (ended) return ended.failed ? "failed" : "over";
    return note() ? "waiting" : "running";
  };
  return (
    <>
      <header class="viewer-bar term-bar">
        <span class="term-status" data-term={mark()} title={note()?.text ?? t.chat.running} />
        <Show when={note()}>{(said) => <span class={said().failed ? "problem" : "muted"}>{said().text}</span>}</Show>
        <span class="grow" />
        <Show when={size()}>{(fitted) => <span class="term-size">{`${fitted().cols}×${fitted().rows}`}</span>}</Show>
        <Show when={qr()}>{(url) => (
          <IconButton icon="qr" label={t.term.qr} onClick={() => setZoomed({
            kind: "image", sessionId: "", slides: [{ url: url(), label: t.term.qr }], index: 0,
          })} />
        )}</Show>
        <IconButton icon={copied() ? "check" : "copy"} label={t.term.copy} disabled={!selected()} onClick={() => void copy()} />
        <Show when={over()}>
          <IconButton icon="refresh" label={t.term.restart} onClick={() => restart(shell)} />
        </Show>
        <Show when={!over()}>
          <IconButton icon="paste" label={t.term.paste} disabled={!ready()} onClick={() => void paste()} />
        </Show>
        <IconButton icon="plus" label={t.term.another} onClick={() => newTerminal(machineId, cwd())} />
        <IconButton icon="trash" label={t.term.end} disabled={!over() && !canEnd()} onClick={() => void finish()} />
      </header>
      <div class={{ term: true, over: !!over() }} aria-busy={!over() && !ready() ? "true" : "false"} ref={box} />
      <Show when={problem()}><div class="term-problem problem" role="alert">{problem()}</div></Show>
      <form class="term-command" onSubmit={submit} hidden={!!over()}>
        <Icon name="terminal" />
        <input
          ref={command}
          disabled={!ready()}
          aria-label={t.term.input}
          placeholder={t.term.input}
          title={t.term.inputHint}
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              return term?.focus();
            }
            if (event.key === "Tab" && !event.shiftKey && command.value) {
              event.preventDefault();
              if (!typeInto(termId, `${command.value}\t`)) return setProblem(t.term.disconnected);
              command.value = "";
              term?.focus();
            }
            if (!command.value && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
              event.preventDefault();
              press(event.key === "ArrowUp" ? KEYS[5] : KEYS[4]);
            }
          }}
        />
        <IconButton icon="stop" label={t.term.interrupt} disabled={!canEnd()} onClick={interruptCommand} />
        <button type="submit" class="icon-btn" disabled={!ready()} aria-label={t.term.send} title={t.term.send}><Icon name="send" /></button>
      </form>
      <div class="term-keys" role="toolbar" aria-label={t.term.keys}>
        <For each={KEYS}>
          {(key) => (
            <button
              type="button"
              disabled={!ready()}
              class={{ on: "ctrl" in key && ctrl() }}
              aria-label={"name" in key ? key.name : undefined}
              aria-pressed={"ctrl" in key ? (ctrl() ? "true" : "false") : undefined}
              // The terminal keeps the keyboard while a key of the row is tapped.
              onPointerDown={(event) => event.preventDefault()}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => press(key)}
            >
              {"arrow" in key ? (
                <span class="term-arrow" style={{ transform: `rotate(${key.turns * 90}deg)` }}>
                  <Icon name="send" />
                </span>
              ) : (
                key.label
              )}
            </button>
          )}
        </For>
      </div>
    </>
  );
}
