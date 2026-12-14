// A terminal: a shell on a machine, drawn by xterm.js. The shell
// belongs to the machine and runs on when this view is shut; the view shows
// what it wrote and types into it.

import { createSignal, For, onSettled, Show, untrack } from "solid-js";
import type { JSX } from "@solidjs/web";
import type { ITheme, Terminal as Xterm } from "@xterm/xterm";

import { byId } from "../lib/list";
import { openExternal } from "../lib/markdown";
import { hub } from "../state/hub";
import { content } from "../state/sessions";
import {
  end,
  follow,
  newTerminal,
  resize,
  restart,
  type Screen,
  type Shell,
  type Size,
  type as typeInto,
  unfollow,
} from "../state/terminals";
import { confirm } from "../state/ui";
import { t } from "../strings";
import { Icon, IconButton } from "./ui";

/** xterm.js is large: it loads when the first terminal is shown. */
let library: Promise<{ Terminal: typeof Xterm; FitAddon: typeof import("@xterm/addon-fit").FitAddon }> | undefined;

function loadXterm(): NonNullable<typeof library> {
  library ??= Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/xterm/css/xterm.css")])
    .then(([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }))
    .catch((error: Error) => {
      // The next terminal tries again.
      library = undefined;
      throw error;
    });
  return library;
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
async function openLink(address: string): Promise<void> {
  if (/^https?:\/\//i.test(address) && (await confirm(t.term.linkConfirm(address), t.term.openLink))) {
    openExternal(address);
  }
}

/** What the bar says of a terminal, where there is something to say. */
interface Note {
  text: string;
  failed: boolean;
}

type Status = "waiting" | "running" | Note;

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
  let box!: HTMLDivElement;
  let term: Xterm | undefined;
  // A shell that is over leaves a note.
  const [status, setStatus] = createSignal<Status>("waiting");
  // The Ctrl of the row of keys: held for the next character typed.
  const [ctrl, setCtrl] = createSignal(false);
  /** What was written before this view asked is on its way to the screen. */
  let catchingUp = 0;
  // How large the screen is, once it was fitted.
  const [size, setSize] = createSignal<Size>();

  const send = (data: string) => {
    if (!typeInto(termId, ctrl() ? withCtrl(data) : data)) setProblem(t.term.disconnected);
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
      const { Terminal, FitAddon } = await loadXterm();
      // The cells are measured with the font: it has to be there first.
      await document.fonts.load(`${FONT_SIZE}px ${family}`).catch(() => {});
      if (shut) return;
      const made = new Terminal({
        fontFamily: family,
        fontSize: FONT_SIZE,
        // As code reads in the rest of the app.
        fontWeight: "400",
        fontWeightBold: "700",
        lineHeight: 1.3,
        theme: THEME,
        // A program that paints for a dark terminal stays readable.
        minimumContrastRatio: 4.5,
        cursorBlink: window.matchMedia("(prefers-reduced-motion: no-preference)").matches,
        scrollback: 5000,
        linkHandler: { activate: (_, address) => void openLink(address) },
      });
      const fit = new FitAddon();
      made.loadAddon(fit);
      made.open(box);
      term = made;
      const sized = () => ({ cols: made.cols, rows: made.rows });
      const screen: Screen = {
        write(bytes, anew, old) {
          if (anew) made.reset();
          if (old) {
            catchingUp++;
            made.write(bytes, () => catchingUp--);
          } else made.write(bytes);
          if (old) setProblem("");
          setStatus("running");
        },
        ended(code, error) {
          const text = error ? t.term.failed(error) : code === null ? t.term.gone : t.term.ended(code);
          setStatus({ text, failed: !!error });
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
        if (!window.matchMedia("(pointer: coarse)").matches) command.focus();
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
        if (catchingUp === 0 && inUse) send(data);
      });
      made.attachCustomKeyEventHandler((event) => {
        const letter = event.ctrlKey && event.shiftKey && !event.altKey ? event.key.toLowerCase() : "";
        if (letter === "c" && event.type === "keydown" && made.hasSelection()) {
          navigator.clipboard?.writeText(made.getSelection()).catch(() => {});
          event.preventDefault();
        }
        // Left alone, Ctrl+Shift+V pastes, and Ctrl+` is the app's.
        return letter !== "c" && letter !== "v" && !(event.ctrlKey && event.key === "`");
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
      cancelAnimationFrame(frame);
      watcher?.disconnect();
      unfollow(termId);
      term?.dispose();
    };
  });

  const again = () => {
    if (!term) return;
    term.reset();
    setStatus("waiting");
    restart(termId);
    command.focus();
  };
  const finish = async () => {
    if (!over()) {
      if (!(await confirm(t.term.endConfirm, t.term.end))) return;
      end(termId);
    }
    props.onShut();
  };
  const cwd = () => content.terminals[machineId]?.find((entry) => entry.id === termId)?.cwd ?? shell.cwd;
  const machine = () => byId(hub.machines, machineId)?.name;
  const offline = () => content.daemons[machineId] !== "online";
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!command.value || over()) return;
    if (!typeInto(termId, `${command.value}\r`)) return setProblem(t.term.disconnected);
    setProblem("");
    command.value = "";
    command.focus();
  };
  const paste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !term) return;
      if (/[\r\n\x1b]/.test(text) && !(await confirm(t.term.multiline, t.term.paste))) return;
      if (offline() || catchingUp || status() !== "running") return setProblem(t.term.disconnected);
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
        <span class="state-mark" data-term={mark()} />
        <code title={`${machine()} · ${cwd()}`}>
          <bdi>{cwd()}</bdi>
        </code>
        <Show when={note()}>{(said) => <span class={said().failed ? "problem" : "muted"}>{said().text}</span>}</Show>
        <span class="grow" />
        <Show when={size()}>{(fitted) => <span class="term-size">{`${fitted().cols}×${fitted().rows}`}</span>}</Show>
        <Show when={over()}>
          <IconButton icon="refresh" label={t.term.restart} onClick={again} />
        </Show>
        <Show when={!over()}>
          <IconButton icon="paste" label={t.term.paste} onClick={() => void paste()} />
        </Show>
        <IconButton icon="plus" label={t.term.another} onClick={() => newTerminal(machineId, cwd())} />
        <IconButton icon="trash" label={t.term.end} onClick={() => void finish()} />
      </header>
      <div class={{ term: true, over: !!over() }} ref={box} />
      <Show when={problem()}><div class="term-problem problem" role="alert">{problem()}</div></Show>
      <form class="term-command" onSubmit={submit} hidden={!!over()}>
        <Icon name="terminal" />
        <input
          ref={command}
          aria-label={t.term.input}
          placeholder={t.term.input}
          title={t.term.inputHint}
          autocomplete="off"
          autocapitalize="off"
          autocorrect="off"
          spellcheck={false}
          onKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") term?.focus();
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
        <button type="submit" class="icon-btn" aria-label={t.term.send} title={t.term.send}><Icon name="send" /></button>
      </form>
      <div class="term-keys" role="toolbar" aria-label={t.term.keys}>
        <For each={KEYS}>
          {(key) => (
            <button
              type="button"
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
