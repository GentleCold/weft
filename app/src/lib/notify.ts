// System notifications. In the Tauri shell they go through the notification
// plugin, which works on every platform; in a browser, during development,
// through the page's own Notification.

import { android, inTauri, ios, mac } from "./device";
import { t } from "../strings";

export interface Note {
  /** One notification per tag: a new one replaces the old. */
  tag: string;
  title: string;
  body: string;
}

const previewKey = "weft.notice-preview";
export const noticePreviews = () => localStorage.getItem(previewKey) === "1";
export const showNoticePreviews = (enabled: boolean) => localStorage.setItem(previewKey, enabled ? "1" : "0");

const plugin = () => import("@tauri-apps/plugin-notification");
/** The notifications a browser still shows, by tag. */
const shown = new Map<string, Notification>();
// iOS returns the numeric identifier on a tap, but omits the extra
// fields. Keep the exact association for the lifetime of a live notice.
const tags = new Map<number, string>();
const ids = new Map<string, number>();
let open: (session: string) => void;
let listening: Promise<unknown> | undefined;

export function followNotifications(select: (session: string) => void): void {
  open = select;
  if (!inTauri) return;
  listening ??= plugin().then(({ onAction }) => onAction(({ notification }) => {
    if (!notification) return;
    const session = notification.extra?.session ?? tags.get(notification.id);
    if (typeof session === "string") open(session);
  })).catch(() => { listening = undefined; });
}

const notificationId = (tag: string) => parseInt(tag.slice(0, 8), 16) & 0x7fffffff;

function register(tag: string) {
  const existing = ids.get(tag);
  if (existing !== undefined) return existing;
  let id = notificationId(tag);
  // Zero is reserved for the local test, which has no thread to open.
  while (!id || tags.has(id)) id = (id + 1) & 0x7fffffff;
  ids.set(tag, id);
  tags.set(id, tag);
  return id;
}

/** Whether this device may show notifications. With `ask`, the system asks
 *  the user first if it has not yet. */
export async function allowed(ask: boolean): Promise<boolean> {
  try {
    if (inTauri) {
      const { isPermissionGranted, requestPermission } = await plugin();
      return (await isPermissionGranted()) || (ask && (await requestPermission()) === "granted");
    }
    if (!("Notification" in window)) return false;
    if (ask && Notification.permission === "default") await Notification.requestPermission();
    return Notification.permission === "granted";
  } catch {
    return false;
  }
}

let channel: Promise<string | undefined> | undefined;

async function soundOptions(api: Awaited<ReturnType<typeof plugin>>) {
  if (!android) {
    const sound = mac ? "Purr" : ios ? "default" : /Win/i.test(navigator.platform) ? "Default" : "message-new-instant";
    return { sound };
  }
  // Android owns sound on the channel. Leaving its URI unset uses the
  // system tone and preserves the user's choice on subsequent launches.
  const id = "weft-threads";
  channel ??= api.createChannel({
    id, name: t.settings.noticeChannel, importance: api.Importance.Default, visibility: api.Visibility.Private,
  }).then(() => id, () => { channel = undefined; return undefined; });
  return { channelId: await channel };
}

export function testNotification() {
  return notify({ tag: "", title: "Weft", body: t.settings.noticeTest }, () => true);
}

/** Shows a notification if the device allows it. */
export async function notify(note: Note, current: () => boolean): Promise<void> {
  if (!(await allowed(false)) || !current()) return;
  try {
    if (inTauri) {
      await listening;
      const api = await plugin();
      const options = await soundOptions(api);
      if (!current()) return;
      return api.sendNotification({
        id: note.tag ? register(note.tag) : 0, title: note.title, body: note.body, autoCancel: true,
        extra: note.tag ? { session: note.tag } : undefined, ...options,
      });
    }
    const made = new Notification(note.title, { body: note.body, tag: note.tag, silent: false });
    made.onclick = () => {
      window.focus();
      if (note.tag) open(note.tag);
      made.close();
    };
    made.onclose = () => shown.get(note.tag) === made && shown.delete(note.tag);
    shown.set(note.tag, made);
  } catch {
    // A notification that cannot be shown is not worth an error.
  }
}

/** Takes back the notification with this tag, where the system lets a page
 *  do that. */
export function dismiss(tag: string): void {
  if (inTauri) {
    const id = ids.get(tag) ?? notificationId(tag);
    if (!id || tags.has(id) && tags.get(id) !== tag) return;
    ids.delete(tag);
    tags.delete(id);
    void plugin().then(({ removeActive }) => {
      if (!tags.has(id)) return removeActive([{ id }]);
    }).catch(() => {});
    return;
  }
  shown.get(tag)?.close();
  shown.delete(tag);
}
