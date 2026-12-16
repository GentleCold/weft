import { createSignal } from "solid-js";

import { filesFrom } from "./runs";
import { profileKey } from "./pairing";
import { setZoomed, type Picture } from "./ui";

type Pin = Picture & { sessionId: string };
const KEY = profileKey("weft.pictures");

function saved(): Pin[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(list)) return list.filter((entry) => typeof entry?.sessionId === "string" &&
      typeof entry.path === "string" && typeof entry.label === "string" &&
      (entry.name === undefined || typeof entry.name === "string"));
  } catch {}
  return [];
}

let pins = saved();
const [pinned, setPinned] = createSignal(pins);
const [temporary, setTemporary] = createSignal(false);
export const temporaryPins = temporary;
export const pinnedPictures = (sessionId: string) => pinned().filter((entry) => entry.sessionId === sessionId);
export const isPinned = (sessionId: string, path: string) =>
  pinned().some((entry) => entry.sessionId === sessionId && entry.path === path);

function keep(next: Pin[]): void {
  pins = next;
  setPinned(next);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
    setTemporary(false);
  } catch {
    setTemporary(true);
  }
}

export function forgetPictures(gone: Set<string>): void {
  const next = pins.filter((entry) => !gone.has(entry.sessionId));
  if (next.length !== pins.length) keep(next);
}

export function togglePicture(sessionId: string, picture: Picture): void {
  const { path, label, name } = picture;
  const rest = pins.filter((entry) => entry.sessionId !== sessionId || entry.path !== path);
  keep(rest.length !== pins.length ? rest : [{ sessionId, path, label, name }, ...rest]);
}

export function showPicture(sessionId: string, picture: Picture, siblings?: Picture[]): void {
  const slides = siblings ?? filesFrom(sessionId, true).files.filter((file) => file.image);
  const index = slides.findIndex((file) => file.path === picture.path);
  setZoomed({ kind: "image", sessionId, index: Math.max(index, 0),
    slides: index < 0 ? [picture] : slides });
}
