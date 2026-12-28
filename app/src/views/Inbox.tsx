import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";

import { touch } from "../lib/device";
import { suggestedName } from "../lib/documentSave";
import { fileType } from "../lib/filetypes";
import { clockTime, compactBytes } from "../lib/format";
import { createLoad } from "../lib/load";
import { savingFile } from "../state/download";
import { hub, sharingHub } from "../state/hub";
import type { createInbox } from "../state/inbox";
import { asking, openPreview, setDialog } from "../state/ui";
import { t } from "../strings";
import { FileIcon } from "./fileicon";
import { CopyMessage, Icon, IconButton, ThreadLoader } from "./ui";
import { PREVIEW_LIMIT, previewVisibility } from "./visibility";

function InboxPicture(props: { name: string; size: number; load: (signal: AbortSignal) => Promise<Blob> }) {
  const { ref, visible } = previewVisibility();
  const [requested, request] = createSignal(false);
  const load = createLoad((_, signal) => props.load(signal), {
    active: () => visible() && (props.size <= PREVIEW_LIMIT || requested()),
  });
  const [broken, setBroken] = createSignal(false);
  const failed = () => broken() || !!load.problem();
  const picture = createMemo(() => {
    if (!visible() || broken()) return;
    const blob = load.data();
    return blob && { blob, url: URL.createObjectURL(blob) };
  });
  createEffect(picture, image => image && (() => URL.revokeObjectURL(image.url)));
  const action = () => failed() ? t.attach.retry : picture() ? t.zoom.larger : t.viewer.preview;
  return (
    <button type="button" ref={ref} class="inbox-picture" aria-disabled={load.busy() ? "true" : undefined}
      aria-busy={load.busy() ? "true" : undefined} aria-label={action() + " " + props.name} onClick={event => {
        if (load.busy()) return;
        const image = picture();
        if (broken()) return setBroken(false);
        if (load.problem()) return load.reload();
        if (!image) return request(true);
        openPreview({ kind: "image", sessionId: "", slides: [{ ...image, label: props.name }], index: 0 },
          event.currentTarget.querySelector("img"));
      }}>
      <Show when={picture()} fallback={
        <Show when={!load.busy()} fallback={<ThreadLoader />}>
          <Icon name={failed() ? "refresh" : "expand"} />{failed() ? t.zoom.failed + " · " + t.attach.retry : action()}
        </Show>
      }>{source => <img src={source().url} alt={props.name} decoding="async" onError={() => setBroken(true)} />}</Show>
    </button>
  );
}

export function Inbox(props: { inbox: ReturnType<typeof createInbox> }): JSX.Element {
  const opener = document.activeElement;
  const box = props.inbox;
  const label = t.inbox;
  const close = () => setDialog(null);
  let list!: HTMLDivElement;
  let field!: HTMLTextAreaElement;
  let picker!: HTMLInputElement;
  const blocked = () => !!box.sending() || !box.clients().length || !sharingHub();
  const status = () => !sharingHub() ? hub.status === "online" ? label.update : label.unavailable :
    box.failed() ? label.failed : !box.clients().length ? label.waiting : "";
  onSettled(() => {
    if (!touch) field.focus({ preventScroll: true });
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || asking()) return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("keydown", escape);
      requestAnimationFrame(() => {
        if (opener instanceof HTMLElement && document.activeElement === document.body) {
          opener.focus({ preventScroll: true });
        }
      });
    };
  });
  let atEnd = true;
  createEffect(() => box.rows().at(-1)?.id, () => {
    const frame = requestAnimationFrame(() => { if (atEnd) list.scrollTop = list.scrollHeight; });
    return () => cancelAnimationFrame(frame);
  });
  const send = () => { atEnd = true; void box.send(); };
  return (
    <section class="inbox" aria-label={label.title}>
      <header>
        <IconButton icon="back" label={t.side.returnThreads} onClick={close} />
        <h2>{label.title}</h2>
        <span class="inbox-lock" title={label.scope}><Icon name="lock" />{label.secure}</span>
        <span class="grow" />
        <IconButton icon="refresh" label={label.refresh} disabled={!sharingHub()} onClick={box.refresh} />
      </header>
      <div ref={list} class="inbox-list"
        onScroll={() => { atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 36; }}>
        <Show when={!box.rows().length && !status()}>
          <div class="inbox-empty">
            <Icon name="inbox" /><strong>{label.empty}</strong><span>{label.scope}</span>
          </div>
        </Show>
        <For each={box.rows()} keyed={row => row.id}>{row =>
          <article>
            <header>
              <bdi>{row().sender}</bdi>
              <Show when={row().item}>{item => <time>{clockTime(item().at)}</time>}</Show>
              <span class="grow" />
              <Show when={row().item?.text}>{text => <CopyMessage compact text={text} />}</Show>
              <IconButton icon="trash" label={label.remove} onClick={() => void box.remove(row().id)} />
            </header>
            <Show when={row().item} fallback={<p>{label.invalid}</p>}>{item => <>
              <Show when={item().text}>{text => <p dir="auto">{text()}</p>}</Show>
              <Show when={item().file} keyed>{file => {
                const name = suggestedName(file.name);
                return <div class="inbox-attachment">
                  <Show when={file.size > 0 && fileType(name).mark === "image"}>
                    <InboxPicture name={name} size={file.size} load={signal => box.read(row(), signal)} />
                  </Show>
                  <button type="button" class="inbox-file" title={t.viewer.download + " " + name}
                    aria-label={t.viewer.download + " " + name + " · " + compactBytes(file.size)}
                    disabled={savingFile()} onClick={() => void box.download(row())}>
                    <FileIcon path={name} />
                    <span class="inbox-details">
                      <bdi>{name}</bdi><small>{compactBytes(file.size)}</small>
                    </span>
                    <Icon name="download" />
                  </button>
                </div>;
              }}</Show>
            </>}</Show>
          </article>
        }</For>
      </div>
      <footer>
        <Show when={status() || box.error()}>{error => <div role="status">{error()}</div>}</Show>
        <div class="inbox-draft">
          <Show when={box.file()}>{file => <div class="inbox-file">
            <FileIcon path={file().name} /><bdi>{file().name}</bdi><small>{compactBytes(file().size)}</small>
            <IconButton icon="close" label={label.removeFile} disabled={!!box.sending()} onClick={() => box.attach()} />
          </div>}</Show>
          <textarea ref={field} rows={2} aria-label={label.placeholder} placeholder={label.placeholder}
            value={box.text()} readonly={!!box.sending()} onInput={event => box.edit(event.currentTarget.value)}
            onPaste={event => {
              const file = event.clipboardData?.files[0];
              if (file) { event.preventDefault(); box.attach(file); }
            }}
            onKeyDown={event => {
              if (event.key === "Enter" && event.shiftKey && !event.isComposing) {
                event.preventDefault();
                send();
              }
            }} />
          <div>
            <input type="file" hidden ref={picker} onChange={() => {
              if (picker.files?.length) box.attach(picker.files[0]);
              picker.value = "";
            }} />
            <IconButton icon="clip" label={label.attach} disabled={!!box.sending()} onClick={() => picker.click()} />
            <Show when={box.clients().length}>
              <small title={label.scope}>{label.devices(box.clients().length)}</small>
            </Show>
            <span class="grow" />
            <Show when={box.sending()}>{value => <small role="status">{value()}</small>}</Show>
            <button class="send" type="button" aria-label={label.send} title={t.chat.send} onClick={send}
              disabled={blocked() || !box.file() && !box.text().trim()}>
              <Show when={box.sending()} fallback={<Icon name="send" />}><ThreadLoader /></Show>
            </button>
          </div>
        </div>
      </footer>
    </section>
  );
}
