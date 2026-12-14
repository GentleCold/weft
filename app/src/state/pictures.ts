import { createSignal } from "solid-js";

import { sharedFiles } from "../lib/changes";
import { baseName } from "../lib/paths";
import { profileKey } from "./pairing";
import { readAll } from "./sessions";
import { docked, setZoomed, view, type Picture } from "./ui";

type Pin = Picture & { sessionId: string };
const KEY = profileKey("weft.pictures");

function saved(): Pin[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    if (Array.isArray(list)) return list.filter((entry) => typeof entry?.sessionId === "string" &&
      typeof entry.path === "string" && typeof entry.label === "string");
  } catch {}
  return [];
}

let pins = saved();
const [pinned, setPinned] = createSignal(pins);
export const pinnedPictures = (sessionId: string) => pinned().filter((entry) => entry.sessionId === sessionId);
export const isPinned = (sessionId: string, path: string) =>
  pinned().some((entry) => entry.sessionId === sessionId && entry.path === path);

function keep(next: Pin[]): void {
  pins = next;
  setPinned(next);
  try { localStorage.setItem(KEY, JSON.stringify(next)); } catch {}
}

export function forgetPictures(gone: Set<string>): void {
  const next = pins.filter((entry) => !gone.has(entry.sessionId));
  if (next.length !== pins.length) keep(next);
}

export function togglePicture(sessionId: string, picture: Picture): void {
  const { path, label } = picture;
  const rest = pins.filter((entry) => entry.sessionId !== sessionId || entry.path !== path);
  if (rest.length !== pins.length) return keep(rest);
  keep([{ sessionId, path, label }, ...rest]);
  if (docked()) openPictureFile(sessionId, picture);
}

export function openPictureFile(sessionId: string, { path, label }: Picture, siblings?: Picture[]): void {
  const name = label && baseName(path).endsWith(`-${label}`) ? label : undefined;
  view({ kind: "file", sessionId, path, name, siblings });
}

export function showPicture(sessionId: string, path: string, label: string, siblings?: Picture[]): void {
  const slides = siblings ?? readAll(sessionId, (items) =>
    sharedFiles(items, true).filter((file) => file.image).reverse());
  const index = slides.findIndex((file) => file.path === path);
  setZoomed({ kind: "image", sessionId, index: Math.max(index, 0),
    slides: index < 0 ? [{ path, label: label || baseName(path) }] : slides });
}
