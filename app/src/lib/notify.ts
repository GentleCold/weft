// System notifications. In the Tauri shell they go through the notification
// plugin, which works on every platform; in a browser, during development,
// through the page's own Notification.

import { inTauri } from "./socket";

export interface Note {
  /** One notification per tag: a new one replaces the old. */
  tag: string;
  title: string;
  body: string;
  /** Runs when the notification is clicked, where the system reports that. */
  onClick(): void;
}

/** True on a phone, where a push to the system can stand in for the app. */
export const phone = /Android/i.test(navigator.userAgent);

const plugin = () => import("@tauri-apps/plugin-notification");
/** The notifications a browser still shows, by tag. */
const shown = new Map<string, Notification>();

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
      const { sendNotification } = await plugin();
      return sendNotification({ title: note.title, body: note.body });
    }
    const made = new Notification(note.title, { body: note.body, tag: note.tag });
    made.onclick = () => {
      window.focus();
      note.onClick();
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
  shown.get(tag)?.close();
  shown.delete(tag);
}
