import { terrain, type Realm, type Shrine } from "../lib/expedition";

const palette: Record<Realm, [string, string, string]> = {
  grove: ["#ebf2e4", "#497855", "#c69041"], kiln: ["#f8ebdc", "#b56540", "#a17b49"],
  delta: ["#e0f1ed", "#3d898d", "#59806a"], frost: ["#e9eff9", "#5481ac", "#939bc4"],
  ruins: ["#f4efdc", "#8a7347", "#728269"], dusk: ["#efebf6", "#78659f", "#9e708e"],
};
const tau = 2 * Math.PI;
const side = 648;

// A repeat of woven ground. Bake the paper, diagonals and local motifs
// together once per region, leaving the high contrast for live objects.
export function landscape(realm: Realm, seed: number, act: number) {
  const ground = terrain(seed, act);
  const [base, ridge, detail] = palette[realm];
  const tile = document.createElement("canvas");
  tile.width = tile.height = side;
  const c = tile.getContext("2d")!;
  c.fillStyle = base;
  c.fillRect(0, 0, side, side);
  c.fillStyle = ["#ffffff00", "#88d8ec31", "#ffbc8529", "#cba5db30", "#8abda22b", "#9585df27"][ground];
  c.fillRect(0, 0, side, side);
  const roll = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const polygon = (xy: number[], fill: string) => {
    c.beginPath();
    for (let i = 0; i < xy.length; i += 2) c.lineTo(xy[i], xy[i + 1]);
    c.closePath();
    c.fillStyle = fill;
    c.fill();
  };
  c.lineWidth = 1;
  c.strokeStyle = ridge + "13";
  c.beginPath();
  for (let i = -side; i < side; i += 24) {
    c.moveTo(i, 0); c.lineTo(i + side, side);
    c.moveTo(-i, 0); c.lineTo(-i - side, side);
  }
  c.stroke();
  for (let i = 0; i < 3400; i++) {
    c.fillStyle = i % 2 ? "#ffffff66" : ridge + "1b";
    c.fillRect(roll() * side, roll() * side, 1 + roll() * 4, .85);
  }
  // Six grounds per region. The tile repeats at the edges, so only the
  // interior carries large motifs. Ink stays pale behind the red warnings.
  const shore = (x: number) => side * .48 + 80 * Math.sin(tau * x / side) + 24 * Math.sin(2 * tau * x / side);
  c.lineWidth = 2;
  c.fillStyle = detail + "17";
  c.strokeStyle = ridge + "26";
  if (ground === 0) {
    for (const bank of [-1, 1]) for (let line = 0; line < 7; line++) {
      c.beginPath();
      for (let x = 0; x <= side; x += 4) {
        const spread = 34 + line * (8 + 4 * Math.cos(tau * x / side));
        c.lineTo(x, shore(x) + bank * spread);
      }
      c.strokeStyle = ridge + (line === 0 ? "38" : "1a");
      c.lineWidth = line === 0 ? 2.5 : 1.1;
      c.stroke();
    }
    c.lineWidth = 65;
    c.beginPath();
    for (let x = 0; x <= side; x += 4) c.lineTo(x, shore(x));
    c.strokeStyle = detail + "16";
    c.stroke();
  } else if (ground === 1) {
    // Ponds and ripples
    for (const [x, y, r] of [[136, 114, 74], [418, 303, 138], [173, 478, 105], [544, 560, 41]]) {
      for (let i = 0; i < 5; i++) {
        c.beginPath();
        c.ellipse(x, y, r + i * 9, r * .72 + i * 8, -.4, 0, tau);
        if (!i) c.fill();
        c.stroke();
      }
    }
  } else if (ground === 2) {
    // Terraced hills
    for (let y = 0; y < side; y += 81) {
      c.beginPath();
      for (let x = 0; x <= side; x += 54) {
        c.lineTo(x, y + 40 + 29 * Math.sin(tau * x / side + y / 130));
      }
      c.lineWidth = 24;
      c.strokeStyle = detail + "12";
      c.stroke();
      c.lineWidth = 2;
      c.strokeStyle = ridge + "26";
      c.stroke();
    }
  } else if (ground === 3) {
    // Arched bridges
    for (const y of [105, 429]) for (let x = 0; x < side; x += 162) {
      c.beginPath();
      c.arc(x + 81, y + 68, 73, Math.PI, tau);
      c.lineTo(x + 154, y + 109);
      c.lineTo(x + 8, y + 109);
      c.closePath();
      c.fill();
      c.stroke();
      c.fillRect(x, y - 31, 162, 14);
    }
  } else if (ground === 4) {
    // Quilt of diamond fields
    for (let y = 0; y <= side; y += 81) for (let x = y % 162; x <= side; x += 162) {
      for (const r of [76, 54]) polygon([x - r, y, x, y - r, x + r, y, x, y + r], detail + "0d");
      polygon([x - 37, y, x, y - 37, x + 37, y, x, y + 37], "#ffffff55");
    }
  } else {
    // Ruined compass
    c.save();
    c.translate(side / 2, side / 2);
    for (let i = 0; i < 24; i++) {
      c.rotate(tau / 24);
      c.fillRect(181, -4, i % 3 ? 28 : 72, 8);
      if (i % 3 === 0) polygon([54, 0, 92, -20, 149, 0, 92, 20], detail + "26");
    }
    for (const radius of [42, 170, 220, 230, 280]) {
      c.beginPath();
      c.arc(0, 0, radius, 0, tau);
      c.stroke();
    }
    c.restore();
  }
  for (let i = 0; i < 30; i++) {
    c.save();
    const x = 56 + (side - 112) * roll();
    const y = 56 + (side - 112) * roll();
    c.translate(x, y);
    const size = .48 + .83 * roll();
    c.scale(size, size);
    c.strokeStyle = ridge;
    c.lineWidth = 2;
    c.lineCap = "round";
    c.globalAlpha = .12 + .12 * roll();
    if (i > 11 || !ground && Math.abs(y - shore(x)) < 72) {
      polygon([0, -7, 4, 0, 0, 7, -4, 0], detail);
      c.fillStyle = detail;
      c.fillRect(-12, -1, 24, 2);
    } else if (realm === "grove") {
      for (const x of [-17, 18, 0]) {
        const y = x === 0 ? -9 : 12;
        c.fillStyle = detail;
        c.fillRect(x - 2, y, 4, 17);
        for (const k of [9, -3, -14]) {
          polygon([x - 15, y + k, x, y + k - 23, x + 15, y + k], ridge);
          polygon([x, y + k, x, y + k - 23, x + 15, y + k], "#f7f7e3");
        }
      }
    } else if (realm === "kiln") {
      for (const k of [-1, 0, 1]) {
        const x = k * 23, y = k ? 12 : -8;
        polygon([x, y - 22, x + 15, y - 10, x + 7, y + 16, x - 11, y + 16, x - 14, y - 2], ridge);
        polygon([x, y - 22, x + 15, y - 10, x + 5, y + 16], "#fff2d5");
      }
    } else if (realm === "delta") {
      for (const y of [-9, 0, 9]) {
        c.beginPath();
        c.moveTo(-36, y);
        c.bezierCurveTo(-12, y - 30, 6, y + 26, 36, y - 8);
        c.stroke();
      }
      polygon([-26, -16, -36, -36, -31, -35, -23, -23], detail);
    } else if (realm === "frost") {
      polygon([-38, 21, -4, -30, 11, -9, 21, -17, 39, 21], ridge);
      polygon([-4, -30, 22, 21, 2, 16], detail);
      polygon([-18, -9, -4, -30, 9, -11, 0, -14, -7, -7, -11, -12], "#fff");
    } else if (realm === "ruins") {
      for (const x of [-21, 0, 21]) {
        c.fillStyle = ridge;
        c.fillRect(x - 6, -20, 12, 40);
        c.fillStyle = detail;
        c.fillRect(x - 9, -20, 18, 6);
        c.fillRect(x - 9, 18, 18, 6);
      }
      polygon([-36, -22, 0, -34, 36, -22], ridge);
    } else {
      c.beginPath();
      c.arc(0, 0, 26, .28, tau - .28);
      c.arc(16, 0, 12, -.63, .63, true);
      c.fillStyle = ridge;
      c.fill();
      polygon([20, -13, 24, -5, 34, 0, 24, 4, 20, 13, 16, 4, 7, 0, 16, -5], detail);
    }
    c.restore();
  }
  return (c: CanvasRenderingContext2D, x: number, y: number, width: number, height: number) => {
    x += side / 2;
    y += side / 2;
    for (let l = Math.floor((x - width / 2) / side) * side; l < x + width / 2; l += side) {
      for (let t = Math.floor((y - height / 2) / side) * side; t < y + height / 2; t += side) {
        c.drawImage(tile, l - x, t - y, side + .5, side + .5);
      }
    }
  };
}

export function landmark(kind: Shrine, lit: boolean) {
  const tile = document.createElement("canvas");
  tile.width = tile.height = 136;
  const c = tile.getContext("2d")!;
  c.translate(68, 68);
  c.scale(2, 2);
  c.lineJoin = "round";
  const shell = "#fffdf0";
  const roof = lit ? "#127368" : "#83502c";
  const edge = lit ? "#61c9b4" : "#e8af52";
  const shade = lit ? "#329985" : "#b47a3d";
  const wall = lit ? "#d1f7df" : "#fff1c5";
  const rect = (x: number, y: number, w: number, h: number, fill: string) => {
    c.fillStyle = fill;
    c.fillRect(x, y, w, h);
  };
  const slab = (y: number, w: number) => {
    c.beginPath();
    c.moveTo(0, y - 8);
    c.lineTo(w, y);
    c.lineTo(0, y + 9);
    c.lineTo(-w, y);
    c.closePath();
    c.fillStyle = wall;
    c.fill();
    c.strokeStyle = roof;
    c.stroke();
    c.beginPath();
    c.moveTo(-w, y + 3);
    c.lineTo(0, y + 12);
    c.lineTo(w, y + 3);
    c.strokeStyle = shade;
    c.lineWidth = 3;
    c.stroke();
  };
  const canopy = (y: number, w: number) => {
    c.beginPath();
    c.moveTo(-w, y);
    c.quadraticCurveTo(-5, y - 2, 0, y - 15);
    c.quadraticCurveTo(5, y - 2, w, y);
    c.lineTo(0, y + 5);
    c.closePath();
    c.fillStyle = roof;
    c.fill();
    c.lineWidth = 1.6;
    c.strokeStyle = shell;
    c.stroke();
    c.beginPath();
    c.moveTo(0, y - 11);
    c.lineTo(0, y + 2);
    c.lineTo(-w + 6, y);
    c.fillStyle = shade;
    c.fill();
    rect(-1.7, y - 16, 3.4, 4, edge);
  };
  const color = lit ? "#0e776b" : "#a4682f";
  c.save();
  c.beginPath();
  c.ellipse(1, 13, 25, 13, 0, 0, tau);
  c.fillStyle = "#39294b28";
  c.fill();
  c.beginPath();
  c.arc(0, 0, 30, 0, tau);
  c.strokeStyle = color;
  c.setLineDash([3, 6]);
  c.lineWidth = 1.7;
  c.stroke();
  c.setLineDash([]);
  slab(11, 23);
  if (kind === "well") {
    rect(-14, 1, 28, 11, shade);
    slab(0, 14);
    rect(-6, -2, 12, 5, "#55a5b4");
    for (const x of [-11, 9]) rect(x, -11, 2, 11, roof);
    canopy(-10, 17);
  } else if (kind === "gate") {
    for (const x of [-14, 9]) {
      rect(x, -13, 5, 26, roof);
      rect(x, 7, 5, 5, edge);
    }
    rect(-19, -5, 38, 4, shade);
    rect(-23, -16, 46, 5, roof);
    rect(-19, -11, 38, 2, edge);
    rect(-4, -11, 8, 9, shade);
  } else if (kind === "vault") {
    rect(-15, -9, 30, 22, roof);
    rect(-13, -7, 26, 7, edge);
    rect(-13, 2, 26, 9, shade);
    for (const x of [-10, 8]) rect(x, -9, 2, 21, wall);
    rect(-4, -2, 8, 7, wall);
    rect(-1, 0, 2, 4, roof);
  } else if (kind === "forge") {
    rect(1, -22, 9, 17, shade);
    rect(0, -23, 12, 4, roof);
    rect(-14, -9, 28, 20, shade);
    rect(-16, -10, 32, 4, roof);
    rect(-9, -3, 18, 15, roof);
    rect(-6, 4, 12, 7, edge);
    rect(-2, 1, 4, 10, "#fff5a9");
  } else {
    const tower = kind === "tower";
    for (const x of [-13, 9]) rect(x, -6, 4, 18, shade);
    if (tower) {
      rect(-9, -18, 18, 29, wall);
      rect(-4, 1, 8, 11, roof);
      canopy(-1, 20);
      canopy(-11, 15);
    } else {
      rect(-7, -7, 14, 12, edge);
      rect(-9, 5, 18, 3, roof);
      rect(-2, 8, 4, 3, shade);
      canopy(-7, 19);
    }
  }
  c.restore();
  return tile;
}
