import { createSignal } from "solid-js";
import { filesFrom } from "./runs";
import { earlierFiles } from "./related";
import { openPreview, pinnedPreview, pinPreview, setPinnedPreview, type Picture } from "./ui";

export function isPinned(id: string, path: string) {
  const active = pinnedPreview();
  if (active?.kind !== "image" || active.sessionId !== id) return false;
  const slide = active.slides[active.index];
  return "path" in slide && slide.path === path;
}

export function togglePicture(sessionId: string, picture: Picture, siblings?: Picture[]) {
  if (isPinned(sessionId, picture.path)) return setPinnedPreview(null);
  const slides = siblings ?? [picture];
  const index = slides.findIndex((entry) => entry.path === picture.path);
  pinPreview({ kind: "image", sessionId, index: Math.max(0, index), slides: index < 0 ? [picture] : slides });
}

let gallery: AbortController | undefined;
export function showPicture(sessionId: string, picture: Picture, origin?: Element | null, siblings?: Picture[]): void {
  gallery?.abort();
  const slides = siblings ?? filesFrom(sessionId, true).files.filter((file) => file.image);
  const index = slides.findIndex((file) => file.path === picture.path);
  const initial = index < 0 ? [picture] : slides;
  gallery = siblings ? undefined : new AbortController();
  // Updating the list must not remount the keyed preview mid-animation.
  const [expanded, extend] = createSignal<Picture[]>();
  openPreview({ kind: "image", sessionId, index: Math.max(index, 0), slides: initial, pending: gallery, expanded }, origin);
  if (!gallery) return;
  // Open immediately and extend the gallery around the picture the user
  // is looking at when the older links arrive.
  const { signal } = gallery;
  void earlierFiles(sessionId, signal).then((items) => {
    if (signal.aborted || !items.length) return;
    extend(filesFrom(sessionId, true, items).files.filter((file) => file.image));
  }).catch(() => {});
}
