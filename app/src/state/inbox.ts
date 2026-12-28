import { createEffect, createSignal } from "solid-js";

import { inTauri } from "../lib/device";
import { saveDocument, suggestedName } from "../lib/documentSave";
import { SharedRead } from "../lib/load";
import { openShared, prepareShared, sharingIdentity } from "../lib/sharing";
import { UPLOAD_LIMIT, type SharingClient } from "../proto";
import { t } from "../strings";
import { saveOnDevice } from "./download";
import {
  approvals, deleteShared, hub, inboxRevision, listShared, postShared, readShared, sharingHub, uploadShared,
} from "./hub";
import { confirm, dialog } from "./ui";

type Row = {
  id: string;
  sender: string;
  signature: string;
  item?: Awaited<ReturnType<typeof openShared>>;
};

// Keep the draft in this workbench. Only the visible inbox needs to
// hold decrypted messages or subscribe to remote changes.
export function createInbox() {
  const [rows, setRows] = createSignal<Row[]>([]);
  const [clients, setClients] = createSignal<SharingClient[]>([]);
  const [text, setText] = createSignal("");
  const [file, setFile] = createSignal<File>();
  const [error, fail] = createSignal("");
  const [sending, progress] = createSignal("");
  const [sync, retry] = createSignal(0);
  const [failed, setFailed] = createSignal(false);
  const refresh = () => retry(n => n + 1);
  const label = t.inbox;
  let busy = false;
  let pending: string | undefined;
  const clear = () => {
    pending = undefined;
    setText("");
    setFile(undefined);
    fail("");
  };
  const active = () => dialog()?.kind === "shared";
  createEffect(() => active() && sharingHub() &&
    [sharingHub()!, hub.pairing!.privateKey, inboxRevision(), approvals()?.revision, sync()] as const, (source) => {
    if (!source) {
      setRows([]);
      setClients([]);
      return;
    }
    const [scope, secret] = source;
    const previous = new Map(rows().map(row => [row.signature, row]));
    let stale = false;
    setFailed(false);
    void listShared().then(async ({ clients, messages }) => {
      if (stale) return;
      const self = sharingIdentity(secret);
      const names = new Map(clients.map(c => [c.signing_key, c.name]));
      names.set(self.signing_key, label.current);
      const updated: Row[] = [];
      for (const message of messages) {
        if (stale) return;
        const { id, signature, sender } = message;
        const old = previous.get(signature);
        const item = old?.id === id ? old.item : await openShared(scope, secret, message).catch(() => undefined);
        updated.push({ id, signature, sender: names.get(sender) ?? label.removed, item });
      }
      if (stale) return;
      if (pending && updated.some(row => row.signature === pending && row.item)) clear();
      setClients(clients);
      setRows(updated);
    }).catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  });

  const send = async () => {
    const scope = sharingHub();
    const secret = hub.pairing?.privateKey;
    if (busy || !scope || !secret || !clients().length || (!text().trim() && !file())) return;
    busy = true;
    fail("");
    progress(label.sending);
    try {
      const packet = await prepareShared(scope, secret, clients(), text(), file());
      const { id, signature, parts } = packet.message;
      pending = signature;
      if (scope !== sharingHub()) throw new Error("hub changed");
      let { error } = await postShared(packet.message);
      for (let i = 0; i < parts && !error; i++) {
        const part = await packet.part(i);
        if (scope !== sharingHub()) throw new Error("hub changed");
        error = (await uploadShared(id, i, part)).error;
        progress(Math.round((i + 1) * 100 / parts) + "%");
      }
      if (!error) clear();
      else {
        fail(error === "full" ? label.full : error === "changed" ? label.changed : label.failed);
        refresh();
      }
    } catch (error) {
      fail(error instanceof RangeError ? label.long : label.failed);
      refresh();
    } finally {
      busy = false;
      progress("");
    }
  };

  const remove = async (id: string) => {
    if (!await confirm(label.confirm, label.remove)) return;
    try {
      const { error } = await deleteShared(id);
      fail(error ? label.changed : "");
    } catch { fail(label.failed); }
  };
  // Scrolling away stops further parts unless a save is following the same read.
  const files = new WeakMap<NonNullable<Row["item"]>, Blob | SharedRead<Blob>>();
  const read = (row: Row, signal?: AbortSignal): Promise<Blob> => {
    const item = row.item!;
    const cached = files.get(item);
    if (cached instanceof Blob) return Promise.resolve(cached);
    if (cached && !cached.aborted) return cached.follow(signal);
    const scope = sharingHub();
    const request = new SharedRead<Blob>(async cancel => {
      const blob = await item.download(async index => {
        cancel.throwIfAborted();
        if (!scope || scope !== sharingHub()) throw new Error("hub changed");
        const { data } = await readShared(row.id, index);
        if (!data) throw new Error("missing attachment");
        return data;
      });
      cancel.throwIfAborted();
      if (signal) files.set(item, blob);
      return blob;
    }, () => { if (files.get(item) === request) files.delete(item); });
    files.set(item, request);
    return request.follow(signal);
  };
  const download = (row: Row) => saveOnDevice(async report => {
    const name = suggestedName(row.item!.file!.name);
    const blob = await read(row);
    if (inTauri) return saveDocument(blob, name, report);
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    return true;
  });
  return {
    active, rows, clients, text, file, sending, error, failed, refresh, send, remove, read, download,
    edit(value: string) {
      if (busy) return;
      pending = undefined;
      setText(value);
      fail("");
    },
    attach(value?: File) {
      if (busy) return;
      if (value && value.size > UPLOAD_LIMIT) return fail(label.big);
      pending = undefined;
      setFile(value);
      fail("");
    },
  };
}
