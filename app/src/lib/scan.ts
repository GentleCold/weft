// The phone scans locally. A full frame catches a nearby code even outside
// the guide. A second pass samples the centre at higher resolution.
import { touch } from "./device";

export const canScan = touch && !!navigator.mediaDevices?.getUserMedia;

type Optics = { focusMode?: string[]; zoom?: { min: number; max: number; step: number } };
type Settings = MediaTrackConstraintSet & { focusMode?: string; zoom?: number };

export async function watchQr(video: HTMLVideoElement, signal: AbortSignal, seen: (text: string) => void,
  changed: (zoom: number) => void): Promise<(zoom: number) => void> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
  });
  let timer = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    window.clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
  if (signal.aborted) { stop(); return () => {}; }
  signal.addEventListener("abort", stop, { once: true });

  const track = stream.getVideoTracks()[0];
  const capabilities = track.getCapabilities?.() as Optics | undefined;
  const focus = capabilities?.focusMode?.includes("continuous");
  const apply = (settings: Settings) => track.applyConstraints({ advanced: [settings] });
  let magnification = 1;
  let manual = false;
  let adjustment = 0;
  const zoom = async (factor: number) => {
    const request = ++adjustment;
    const range = capabilities?.zoom;
    let digital = true;
    if (range && range.max >= factor && range.min <= factor) {
      try {
        await apply({ zoom: factor, ...(focus && { focusMode: "continuous" }) });
        digital = false;
      } catch { /* The camera may disallow optical zoom in this mode. */ }
    }
    if (stopped || request !== adjustment) return;
    magnification = digital ? factor : 1;
    video.style.transform = `scale(${magnification})`;
    changed(factor);
  };
  try {
    video.srcObject = stream;
    if (focus) void apply({ focusMode: "continuous" }).catch(() => {});
    const [{ default: decode }] = await Promise.all([import("jsqr"), video.play()]);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    let attempts = 0;
    const look = () => {
      if (stopped) return;
      const { videoWidth: w, videoHeight: h } = video;
      if (w && h && !document.hidden) {
        // Start wide. Only zoom in after giving a close code time to focus.
        if (!manual && attempts === 10) void zoom(1.5);
        const centre = attempts++ % 3 === 2;
        const crop = Math.min(w, h) / Math.max(1.55, magnification);
        const sw = centre ? crop : w, sh = centre ? crop : h;
        const scale = Math.min(1, 900 / Math.max(sw, sh));
        const width = canvas.width = Math.round(sw * scale);
        const height = canvas.height = Math.round(sh * scale);
        context.drawImage(video, (w - sw) / 2, (h - sh) / 2, sw, sh, 0, 0, width, height);
        const picture = context.getImageData(0, 0, width, height);
        const found = decode(picture.data, width, height, { inversionAttempts: centre ? "attemptBoth" : "dontInvert" });
        if (found?.data) {
          stop();
          seen(found.data);
          return;
        }
      }
      timer = window.setTimeout(look, 115);
    };
    look();
    return (factor) => { manual = true; void zoom(factor); };
  } catch (error) {
    stop();
    throw error;
  }
}
