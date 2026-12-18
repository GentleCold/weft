import { filesFrom } from "./runs";
import { earlierFiles } from "./related";
import { openPreview, pinnedPreview, pinPreview, setPinnedPreview, setZoomed, zoomed, type Picture } from "./ui";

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
  openPreview({ kind: "image", sessionId, index: Math.max(index, 0), slides: initial, pending: gallery }, origin);
  if (!gallery) return;
  // Open immediately and extend the gallery around the picture the user
  // is looking at when the older links arrive.
  const { signal } = gallery;
  void earlierFiles(sessionId, signal).then((items) => {
    if (signal.aborted || !items.length) return;
    const active = [zoomed(), pinnedPreview()].find((window) => window?.kind === "image" && window.slides === initial);
    if (active?.kind !== "image") return;
    const current = active.slides[active.index];
    if (!("path" in current)) return;
    const all = filesFrom(sessionId, true, items).files.filter((file) => file.image);
    const index = all.findIndex((file) => file.path === current.path);
    if (index < 0) return;
    const replace = active === pinnedPreview() ? setPinnedPreview : setZoomed;
    replace({ ...active, slides: all, index, pending: undefined });
  }).catch(() => {});
}
