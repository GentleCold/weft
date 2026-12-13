// Reading a QR code with the camera, in the page itself: the camera's
// pictures are looked through here, so nothing of the system is needed but
// the camera (a phone without Google's services has no scanner to ask).
// Only a touch device is offered it; a desktop takes the code as text.

import { touch } from "./device";

export const canScan = touch && !!navigator.mediaDevices?.getUserMedia;

/** The longer side of the picture a code is looked for in, in pixels:
 *  enough for a pairing code that fills a third of it, and quick on a phone. */
const FRAME = 720;
/** How long the camera rests between two looks, in ms. */
const REST = 100;

/** Shows the back camera in `video` and looks for a QR code in it; `seen`
 *  gets what a code says, each time one is found. Resolves with what stops
 *  the camera, and rejects when the camera may not be used. */
export async function watchQr(video: HTMLVideoElement, seen: (text: string) => void): Promise<() => void> {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
  let timer = 0;
  const stop = () => {
    window.clearTimeout(timer);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null;
  };
  try {
    const { default: jsQR } = await import("jsqr");
    video.srcObject = stream;
    await video.play();
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const look = () => {
      const scale = Math.min(1, FRAME / Math.max(video.videoWidth, video.videoHeight));
      const width = Math.round(video.videoWidth * scale);
      const height = Math.round(video.videoHeight * scale);
      if (width > 0) {
        canvas.width = width;
        canvas.height = height;
        context.drawImage(video, 0, 0, width, height);
        const picture = context.getImageData(0, 0, width, height);
        const found = jsQR(picture.data, width, height, { inversionAttempts: "dontInvert" });
        if (found?.data) seen(found.data);
      }
      timer = window.setTimeout(look, REST);
    };
    look();
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}
