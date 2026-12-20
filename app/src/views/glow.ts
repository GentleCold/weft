import { perfect, PICKS, rhythm, tolerance, type Round, type Run } from "../lib/loom";
import { crossing, palettes, weave } from "../lib/weaving";

// One threading repeat, turned sideways. The cloth doubles as a progress bar.
export function ribbon(canvas: HTMLCanvasElement, run: Run) {
  const c = canvas.getContext("2d")!;
  const fabric = weave(run, rhythm(run.seed), perfect);
  const colors = palettes[fabric.palette];
  c.clearRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = "#ded8ce";
  for (let i = run.picks.length; i < PICKS; i++) {
    c.fillRect(i * 12 + 2, 12, 8, 4);
  }
  for (let y = 0; y < fabric.rows.length; y++) {
    for (let x = 0; x < fabric.threading.length; x++) {
      const { warp, weft, over } = crossing(fabric, x, y);
      c.fillStyle = colors[over ? warp : weft];
      c.fillRect(y * 6, x * 2, 6, 2);
    }
  }
}

// The eyelets move one pitch per beat. The visible centre of each opening
// and its hit radius use exactly the same scale as the simulation.
export function painter() {
  const trail: { at: number; spread: number }[] = [];
  let seed = -1;
  return function draw(canvas: HTMLCanvasElement, r: Round, gaps: number[], still: boolean) {
    const c = canvas.getContext("2d")!;
    const n = r.picks.length, phase = n + r.phase;
    const cx = 92, mid = 162, pitch = 132;
    const blue = "#82d3ef", red = "#ff9e83", gold = "#ffda81";
    c.setTransform(canvas.width / 400, 0, 0, canvas.height / 324, 0, 0);
    c.clearRect(0, 0, 400, 324);
    const sky = c.createLinearGradient(0, 0, 0, 324);
    sky.addColorStop(0, "#252d4a");
    sky.addColorStop(.52, "#323e64");
    sky.addColorStop(1, "#282d4b");
    c.fillStyle = sky;
    c.fillRect(0, 0, 400, 324);
    const dot = (x: number, y: number, radius: number, color: string) => {
      c.beginPath();
      c.arc(x, y, radius, 0, Math.PI * 2);
      c.fillStyle = color;
      c.fill();
    };
    const stroke = (ink: string, width: number) => {
      c.lineWidth = width;
      c.strokeStyle = ink;
      c.stroke();
    };
    const line = (x: number, y: number, x2: number, y2: number, ink: string, w: number) => {
      c.beginPath(); c.moveTo(x, y); c.lineTo(x2, y2); stroke(ink, w);
    };
    const dy = (gap: number) => 6 + gap * 1.09;
    for (let i = 0; i < 72; i++) {
      dot((i * 181) % 396, 12 + (i * 73) % 298, i % 4 ? .75 : 1.4, "#ffefbc3b");
    }
    for (const y of [47, mid, 277]) line(0, y, 400, y, "#f7edff14", 1);
    line(cx, 15, cx, 309, "#ffffff40", 1.25);
    for (const y of [14, 310]) dot(cx, y, 2.5, gold);
    const ring = (x: number, y: number, radius: number, ink: string, opacity: number) => {
      c.globalAlpha = opacity;
      c.beginPath();
      c.arc(x, y, radius, 0, 2 * Math.PI);
      stroke(ink, 3);
      c.beginPath();
      c.arc(x, y, radius + 4, -.7, .7);
      stroke(ink, 1.5);
      dot(x, y, 3, gold);
      c.globalAlpha = 1;
    };
    for (let i = n; i < Math.min(PICKS, n + 3); i++) {
      const x = cx + pitch * (i - n + (still ? 0 : 1 - r.phase));
      if (x > 430) continue;
      const a = i === n ? 1 : .46;
      const radius = tolerance(i) * 1.09, gap = dy(gaps[i]);
      line(x, 14, x, 310, "#f9eaff23", 1);
      if (gaps[i] === 0) ring(x, mid, radius + 6, gold, a);
      else {
        ring(x, mid - gap, radius, blue, a);
        ring(x, mid + gap, radius, red, a);
      }
    }
    if (still) {
      line(22, 300, 378, 300, "#ffffff40", 4);
      line(22, 300, 22 + Math.max(0, r.phase) * 356, 300, gold, 4);
    }
    if (seed !== r.seed || still) trail.length = 0;
    seed = r.seed;
    while (trail.length && phase - trail[0].at > 1) trail.shift();
    if (!trail.length || phase - trail.at(-1)!.at > .007) trail.push({ at: phase, spread: r.spread });
    c.lineCap = c.lineJoin = "round";
    for (const side of [-1, 1]) {
      const ink = side < 0 ? blue : red;
      const y = mid + side * dy(r.spread);
      c.beginPath();
      c.moveTo(0, mid + side * dy(trail[0].spread));
      for (const sample of trail) c.lineTo(cx - pitch * (phase - sample.at), mid + side * dy(sample.spread));
      c.lineTo(cx, y);
      stroke(ink + "32", 10);
      stroke(ink, 3);
      dot(cx, y, 14, ink + "35");
      c.beginPath();
      c.moveTo(cx + 12, y); c.lineTo(cx - 6, y - 5); c.lineTo(cx - 10, y);
      c.lineTo(cx - 6, y + 5); c.closePath();
      c.fillStyle = ink;
      c.fill();
      stroke("#fffaf3", 1.2);
    }
    if (n && r.phase < .4 && !still) {
      const error = Math.abs(r.picks[n - 1] - gaps[n - 1]);
      const spark = error > tolerance(n - 1) ? red : error <= perfect ? gold : "#ffffff";
      c.globalAlpha = 1 - r.phase / .4;
      for (const side of [-1, 1]) {
        const y = mid + side * dy(r.picks[n - 1]);
        for (let k = 0; k < 8; k++) {
          const angle = k * Math.PI / 4, d = 12 + r.phase * 58;
          dot(cx + d * Math.cos(angle), y + d * Math.sin(angle), 2.2, spark);
        }
      }
      c.globalAlpha = 1;
    }
  };
}
