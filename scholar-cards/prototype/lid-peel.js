/**
 * Flexible page-like peel for the foil booster's top lid.
 *
 * The lid is rendered as a set of thin vertical strips.  Progress peels the
 * sheet from the left: the still-sealed right side stays flat, while the
 * freed left side rolls up into a soft spiral (front face, then back face
 * whenever a turn faces the viewer).  Nothing here touches the DOM beyond the
 * supplied canvas, so the draw routine can also be driven by a scrubber or test.
 */

export const LID_SHEET = Object.freeze({
  width: 236,
  height: 50,
  canvasWidth: 520,
  canvasHeight: 350,
  canvasTop: 250,
  curlRadius: 26,
  curlGrowth: 0.13,
});

let sheetBuffer = null;

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function clipTeeth(ctx, width, height) {
  ctx.beginPath();
  ctx.moveTo(0, 3);
  for (let x = 8; x <= 232; x += 8) {
    ctx.lineTo(x, (x / 8) % 2 === 1 ? 0 : 3);
  }
  ctx.lineTo(width, 3);
  ctx.lineTo(width, height);
  ctx.lineTo(0, height);
  ctx.closePath();
  ctx.clip();
}

function verticalGradient(ctx, y0, y1, stops) {
  const gradient = ctx.createLinearGradient(0, y0, 0, y1);
  for (const [offset, color] of stops) gradient.addColorStop(offset, color);
  return gradient;
}

function drawPullText(ctx, width, height) {
  const label = 'PULL TO TEAR';
  const arrow = '→';
  const spacing = 7 * 0.2;
  const mainFont = '900 7px Arial, "Segoe UI", sans-serif';
  const arrowFont = '900 10px Arial, "Segoe UI", sans-serif';
  const y = height - 3 - 8.4 / 2;

  ctx.save();
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#2a1706';
  ctx.shadowColor = 'rgba(255, 255, 255, 0.35)';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 1;
  ctx.shadowBlur = 0;

  ctx.font = mainFont;
  const letters = [...label];
  const widths = letters.map((letter) => ctx.measureText(letter).width);
  ctx.font = arrowFont;
  const arrowWidth = ctx.measureText(arrow).width;
  const total = widths.reduce((sum, value) => sum + value, 0) + spacing * (letters.length - 1) + 5 + arrowWidth;
  let x = width / 2 - total / 2;

  ctx.font = mainFont;
  letters.forEach((letter, index) => {
    ctx.fillText(letter, x, y);
    x += widths[index] + spacing;
  });
  ctx.font = arrowFont;
  ctx.fillText(arrow, x - spacing + 5, y - 0.4);
  ctx.restore();
}

function paintFront(ctx, width, height) {
  const base = ctx.createLinearGradient(0, 0, width, 0);
  for (const [offset, color] of [
    [0, '#07162e'],
    [0.16, '#1d426d'],
    [0.32, '#6e6b9f'],
    [0.46, '#152c58'],
    [0.62, '#7b3c72'],
    [0.78, '#18335b'],
    [1, '#07142a'],
  ]) {
    base.addColorStop(offset, color);
  }
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  for (let x = 0; x < width; x += 6) {
    ctx.fillStyle = 'rgba(3, 10, 24, 0.5)';
    ctx.fillRect(x, 0, 1, height);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
    ctx.fillRect(x + 1, 0, 1, height);
    ctx.fillStyle = 'rgba(7, 17, 36, 0.2)';
    ctx.fillRect(x + 2, 0, 2, height);
  }

  ctx.fillStyle = verticalGradient(ctx, 0, height, [
    [0, 'rgba(255, 255, 255, 0.38)'],
    [0.22, 'rgba(255, 255, 255, 0.06)'],
    [0.55, 'rgba(255, 255, 255, 0)'],
    [1, 'rgba(1, 6, 17, 0.34)'],
  ]);
  ctx.fillRect(0, 0, width, height);

  // Gold tear strip along the bottom of the lid.
  const bandTop = height - 15;
  ctx.fillStyle = 'rgba(5, 10, 20, 0.45)';
  ctx.fillRect(0, bandTop - 2, width, 2);
  ctx.fillStyle = verticalGradient(ctx, bandTop, height, [
    [0, '#fff0bf'],
    [0.3, '#e7b96b'],
    [0.55, '#a66e34'],
    [0.78, '#e1b266'],
    [1, '#8b5a29'],
  ]);
  ctx.fillRect(0, bandTop, width, 15);
  for (let x = 0; x < width; x += 3) {
    ctx.fillStyle = 'rgba(72, 40, 12, 0.22)';
    ctx.fillRect(x, bandTop, 1, 15);
  }
  ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
  ctx.fillRect(0, bandTop, width, 1);
  ctx.fillStyle = 'rgba(40, 20, 5, 0.5)';
  ctx.fillRect(0, height - 2, width, 2);

  drawPullText(ctx, width, height);

  // Tear notch on the left edge.
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(-2, height - 13);
  ctx.lineTo(9, height - 7.5);
  ctx.lineTo(-2, height - 2);
  ctx.closePath();
  ctx.fillStyle = '#070b15';
  ctx.fill();
  ctx.strokeStyle = 'rgba(255, 238, 190, 0.5)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(-1, height - 12.5);
  ctx.lineTo(8.5, height - 7.5);
  ctx.stroke();
  ctx.restore();
}

function paintBack(ctx, width, height) {
  const base = ctx.createLinearGradient(0, 0, width * 0.97, height * 0.242);
  for (const [offset, color] of [
    [0, '#0b1a2f'],
    [0.2, '#243a55'],
    [0.36, '#66718c'],
    [0.53, '#223c5b'],
    [0.72, '#5e3d61'],
    [0.88, '#14233e'],
    [1, '#081429'],
  ]) {
    base.addColorStop(offset, color);
  }
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, width, height);

  ctx.fillStyle = verticalGradient(ctx, 0, height, [
    [0, 'rgba(255, 255, 255, 0.2)'],
    [0.18, 'rgba(255, 255, 255, 0)'],
    [0.78, 'rgba(255, 255, 255, 0)'],
    [1, 'rgba(0, 0, 0, 0.4)'],
  ]);
  ctx.fillRect(0, 0, width, height);

  for (let x = 0; x < width; x += 5) {
    ctx.fillStyle = 'rgba(2, 8, 18, 0.16)';
    ctx.fillRect(x, 0, 1, height);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.14)';
    ctx.fillRect(x + 1, 0, 1, height);
    ctx.fillStyle = 'rgba(7, 17, 36, 0.14)';
    ctx.fillRect(x + 2, 0, 2, height);
  }

  const bandTop = height - 15;
  ctx.fillStyle = verticalGradient(ctx, bandTop, height, [
    [0, '#d1b690'],
    [0.3, '#8e7658'],
    [0.55, '#4b4e5f'],
    [0.82, '#22344e'],
    [1, '#0a162b'],
  ]);
  ctx.fillRect(0, bandTop, width, 15);
  for (let x = 0; x < width; x += 3) {
    ctx.fillStyle = 'rgba(255, 238, 195, 0.2)';
    ctx.fillRect(x, bandTop, 1, 15);
  }
  ctx.fillStyle = 'rgba(255, 255, 255, 0.5)';
  ctx.fillRect(0, bandTop, width, 1);
  ctx.fillStyle = 'rgba(4, 9, 18, 0.45)';
  ctx.fillRect(0, bandTop - 1, width, 1);

  ctx.strokeStyle = 'rgba(255, 235, 187, 0.36)';
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, width - 1, height - 1);
}

export function createLidTextures(scale = 2) {
  const { width, height } = LID_SHEET;
  const make = (paint) => {
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.save();
    clipTeeth(ctx, width, height);
    paint(ctx, width, height);
    ctx.restore();
    return canvas;
  };
  return {
    width,
    height,
    scale,
    front: make(paintFront),
    back: make(paintBack),
  };
}

/**
 * Roll the freed length `a` into a spiral.  The curvature relaxes as paper
 * wraps over itself: radius(t) = r0 + growth * t, so the roll stays small and
 * layered instead of standing up like one big rigid hoop.
 */
function buildStrips(a, r0, growth) {
  const strips = [];
  const step = 0.5;
  let t = 0;
  let theta = 0;
  let x = a;
  let y = 0;
  while (t < a - 1e-5) {
    const t1 = Math.min(a, t + step);
    const ds = t1 - t;
    const radius = r0 + growth * (t + ds / 2);
    const dTheta = ds / radius;
    const mid = theta + dTheta / 2;
    const x1 = x - Math.cos(mid) * ds;
    const y1 = y - Math.sin(mid) * ds;
    strips.push({
      s0: t,
      s1: t1,
      theta: theta + dTheta,
      x: Math.min(x, x1),
      midX: (x + x1) / 2,
      w: Math.abs(x1 - x),
      y: Math.min(y, y1),
    });
    t = t1;
    theta += dTheta;
    x = x1;
    y = y1;
  }
  return strips;
}

function ensureSheetBuffer(pixelWidth, pixelHeight) {
  if (!sheetBuffer) sheetBuffer = document.createElement('canvas');
  if (sheetBuffer.width !== pixelWidth || sheetBuffer.height !== pixelHeight) {
    sheetBuffer.width = pixelWidth;
    sheetBuffer.height = pixelHeight;
  }
  return sheetBuffer;
}

/**
 * Paint one peel frame onto `canvas`.
 *
 * @param {HTMLCanvasElement} canvas  overlay canvas inside .booster-lid
 * @param {ReturnType<typeof createLidTextures>} textures
 * @param {number} progress  0 = sealed flat, 1 = fully detached curl
 * @param {object} pose      optional detach pose: offsetX, offsetY, rotation,
 *                           alpha, shadowAlpha
 */
export function drawLidPeel(canvas, textures, progress, pose = {}) {
  const {
    width: W,
    height: H,
    canvasWidth: CW,
    canvasHeight: CH,
    canvasTop: TOP,
    curlRadius,
    curlGrowth,
  } = LID_SHEET;
  const dpr = clamp(window.devicePixelRatio || 1, 1, 2.5);
  const pixelWidth = Math.round(CW * dpr);
  const pixelHeight = Math.round(CH * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  const main = canvas.getContext('2d');
  main.setTransform(dpr, 0, 0, dpr, 0, 0);
  main.clearRect(0, 0, CW, CH);

  const a = clamp(progress, 0, 1) * W;
  if (a <= 0.01) return;

  const strips = buildStrips(a, curlRadius, curlGrowth);
  const textureScale = textures.scale;
  const shadowAlpha = clamp(pose.shadowAlpha ?? 1, 0, 1);

  // The part that is still sealed stays flat on the pack.
  if (a < W - 0.01) {
    main.save();
    main.translate(0, TOP);
    main.drawImage(
      textures.front,
      a * textureScale,
      0,
      (W - a) * textureScale,
      H * textureScale,
      a,
      0,
      W - a,
      H,
    );
    main.restore();
  }

  // Soft cast shadow of the lifted curl onto the remaining pack front.
  if (shadowAlpha > 0.01) {
    main.save();
    main.setTransform(dpr, 0, 0, dpr, 0, 0);
    main.translate(0, TOP);
    main.beginPath();
    main.rect(0, 0, W, H + 30);
    main.clip();
    main.filter = 'blur(6px)';
    main.fillStyle = `rgba(0, 0, 0, ${0.34 * shadowAlpha})`;
    main.translate(6, 13);
    main.beginPath();
    for (const strip of strips) {
      main.rect(strip.x, strip.y, Math.max(strip.w, 0.6), H);
    }
    main.fill();
    main.restore();
  }

  // Render the detached/curled sheet onto a transparent scratch buffer so the
  // shading overlays (source-atop) never bleed into the teeth gaps.
  const buffer = ensureSheetBuffer(pixelWidth, pixelHeight);
  const sheet = buffer.getContext('2d');
  sheet.setTransform(dpr, 0, 0, dpr, 0, 0);
  sheet.clearRect(0, 0, CW, CH);
  sheet.save();
  sheet.translate(0, TOP);
  sheet.globalCompositeOperation = 'source-over';

  for (const strip of strips) {
    if (strip.w < 0.01) continue;
    const cycle = ((strip.theta % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const front = cycle < Math.PI;
    const texture = front ? textures.front : textures.back;
    const slice = (strip.s1 - strip.s0) * textureScale;
    let sx;
    if (front) {
      sx = (a - strip.s1) * textureScale;
    } else {
      // A sheet folded over shows its reverse mirrored.
      sx = (W - a + strip.s0) * textureScale;
    }
    sx = clamp(sx, 0, texture.width - slice);
    sheet.drawImage(
      texture,
      sx,
      0,
      slice,
      H * textureScale,
      strip.midX - strip.w / 2,
      strip.y,
      strip.w + 0.35,
      H,
    );
  }

  // Lighting: darken the sheet as it turns edge-on and lighten the crest.
  sheet.globalCompositeOperation = 'source-atop';
  for (const strip of strips) {
    if (strip.w < 0.01) continue;
    const cycle = ((strip.theta % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    const facing = Math.abs(Math.sin(cycle));
    const front = cycle < Math.PI;
    const darkness = (front ? 0.3 : 0.36) * (1 - facing) + 0.05;
    const sheen = 0.08 * Math.exp(-Math.pow((cycle - 1.18) / 0.22, 2));
    if (darkness > 0.004) {
      sheet.fillStyle = `rgba(2, 5, 12, ${darkness.toFixed(3)})`;
      sheet.fillRect(strip.midX - strip.w / 2, strip.y, strip.w + 0.35, H);
    }
    if (sheen > 0.004) {
      sheet.fillStyle = `rgba(255, 244, 222, ${sheen.toFixed(3)})`;
      sheet.fillRect(strip.midX - strip.w / 2, strip.y, strip.w + 0.35, H);
    }
  }

  // A faint travelling highlight along the sheet's top edge.
  if (strips.length > 1) {
    sheet.beginPath();
    strips.forEach((strip, index) => {
      const px = strip.midX;
      const py = strip.y + 0.6;
      if (index === 0) sheet.moveTo(px, py);
      else sheet.lineTo(px, py);
    });
    sheet.strokeStyle = 'rgba(255, 241, 214, 0.26)';
    sheet.lineWidth = 0.8;
    sheet.stroke();
  }
  sheet.restore();

  // Composite the curled sheet, optionally tilted and drifting away.
  main.save();
  main.setTransform(dpr, 0, 0, dpr, 0, 0);
  main.globalAlpha = clamp(pose.alpha ?? 1, 0, 1);
  const offsetX = pose.offsetX ?? 0;
  const offsetY = pose.offsetY ?? 0;
  const rotation = pose.rotation ?? 0;
  main.translate(offsetX, offsetY);
  if (rotation) {
    const rx = W * 0.82;
    const ry = TOP - H * 0.9;
    main.translate(rx, ry);
    main.rotate(rotation);
    main.translate(-rx, -ry);
  }
  main.drawImage(buffer, 0, 0, CW, CH);
  main.restore();
}
