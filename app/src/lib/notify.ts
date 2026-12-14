// System notifications. In the Tauri shell they go through the notification
// plugin, which works on every platform; in a browser, during development,
// through the page's own Notification.

import { inTauri } from "./device";

export interface Note {
  /** One notification per tag: a new one replaces the old. */
  tag: string;
  title: string;
  body: string;
}

const plugin = () => import("@tauri-apps/plugin-notification");
/** The notifications a browser still shows, by tag. */
const shown = new Map<string, Notification>();
let open: (session: string) => void;
let listening: Promise<unknown> | undefined;

export function followNotifications(select: (session: string) => void): void {
  open = select;
  if (!inTauri) return;
  listening = plugin().then(({ onAction }) => onAction(({ notification }) => {
    const session = notification?.extra?.session;
    if (typeof session === "string") open(session);
  })).catch(() => {});
}

const notificationId = (tag: string) => parseInt(tag.slice(0, 8), 16) & 0x7fffffff;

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

/** Shows a notification if the device allows it. */
export async function notify(note: Note): Promise<void> {
  if (!(await allowed(false))) return;
  try {
    if (inTauri) {
      await listening;
      const { sendNotification } = await plugin();
      return sendNotification({
        id: notificationId(note.tag), title: note.title, body: note.body, autoCancel: true,
        extra: { session: note.tag },
      });
    }
    const made = new Notification(note.title, { body: note.body, tag: note.tag });
    made.onclick = () => {
      window.focus();
      open(note.tag);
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
    void plugin().then(({ removeActive }) => removeActive([{ id: notificationId(tag) }])).catch(() => {});
    return;
  }
  shown.get(tag)?.close();
  shown.delete(tag);
}
