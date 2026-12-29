// The arithmetic of a crop box, for `crop`: reading a shape (16:9) and an area
// (800x600+10+20), and moving and resizing the box inside the image. Boxes are
// { x, y, width, height } in whole image pixels, always inside the image. No DOM.

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/** '16:9' (or 16/9, 16x9, 1.78) -> width / height; '' or 'free' -> null, any shape. */
export function parseRatio(text) {
  const v = String(text ?? '').trim().toLowerCase();
  if (!v || v === 'free') return null;
  const m = /^(\d+(?:\.\d+)?)(?:\s*[:/x×]\s*(\d+(?:\.\d+)?))?$/.exec(v);
  const r = m ? Number(m[1]) / Number(m[2] ?? 1) : 0;
  if (!(r >= 0.001 && r <= 1000)) throw new Error(`the shape is a ratio like 16:9 or 1:1, or free, not '${text}'`);
  return r;
}

/** A box as text, the way ImageMagick writes one: '800x600+10+20'. */
export const areaText = ({ x, y, width, height }) => `${width}x${height}+${x}+${y}`;

/**
 * '800x600+10+20' (width x height + left + top) as a box in a `width` × `height`
 * image. Without the position it's centred. What goes past the image is cut off.
 */
export function parseArea(text, width, height) {
  const m = /^(\d{1,6})\s*[x×]\s*(\d{1,6})(?:\s*\+\s*(\d{1,6})\s*\+\s*(\d{1,6}))?$/i.exec(String(text).trim());
  if (!m || !Number(m[1]) || !Number(m[2])) throw new Error(`the area is width x height + left + top, like 800x600+10+20, not '${text}'`);
  const w = Math.min(Number(m[1]), width), h = Math.min(Number(m[2]), height);
  if (m[3] == null) return { x: Math.floor((width - w) / 2), y: Math.floor((height - h) / 2), width: w, height: h };
  const x = Number(m[3]), y = Number(m[4]);
  if (x >= width || y >= height) throw new Error(`the area ${text} is outside the image (${width} × ${height})`);
  return { x, y, width: Math.min(w, width - x), height: Math.min(h, height - y) };
}

/** The largest box of shape `ratio` inside `box`, in its middle. One that has that shape already, to the pixel, stays as it is. */
export function fitRatio(box, ratio) {
  if (!ratio || Math.round(box.width / ratio) === box.height || Math.round(box.height * ratio) === box.width) return box;
  const width = clamp(Math.round(box.height * ratio), 1, box.width);
  const height = clamp(Math.round(box.width / ratio), 1, box.height);
  return { x: box.x + Math.floor((box.width - width) / 2), y: box.y + Math.floor((box.height - height) / 2), width, height };
}

/** The box moved by dx, dy, stopping at the edges of the `width` × `height` image. */
export const moveBox = (box, dx, dy, { width, height }) => ({
  ...box,
  x: clamp(Math.round(box.x + dx), 0, width - box.width),
  y: clamp(Math.round(box.y + dy), 0, height - box.height),
});

/**
 * The box with the sides in `sides` ('n', 'se', …) moved by dx, dy. The
 * opposite sides stay where they are. With a `ratio` it keeps that shape: a
 * corner follows the pointer along the diagonal, and a single side
 * takes the other two with it, evenly.
 */
export function resizeBox(box, sides, dx, dy, { width, height, ratio = null }) {
  const [n, s, w, e] = ['n', 's', 'w', 'e'].map((c) => sides.includes(c));
  const right = box.x + box.width, bottom = box.y + box.height;
  const x1 = w ? clamp(Math.round(box.x + dx), 0, right - 1) : box.x;
  const x2 = e ? clamp(Math.round(right + dx), box.x + 1, width) : right;
  const y1 = n ? clamp(Math.round(box.y + dy), 0, bottom - 1) : box.y;
  const y2 = s ? clamp(Math.round(bottom + dy), box.y + 1, height) : bottom;
  const free = { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
  if (!ratio) return free;
  // The room there is, with the opposite side fixed; a side that isn't dragged can go either way.
  const roomX = w ? right : e ? width - box.x : width;
  const roomY = n ? bottom : s ? height - box.y : height;
  const want = !w && !e ? free.height * ratio : !n && !s ? free.width : (free.width + free.height * ratio) / 2;
  const exact = Math.min(want, roomX, roomY * ratio);
  const size = { width: clamp(Math.round(exact), 1, roomX), height: clamp(Math.round(exact / ratio), 1, roomY) };
  return {
    x: w ? right - size.width : e ? box.x : clamp(Math.round(box.x + (box.width - size.width) / 2), 0, width - size.width),
    y: n ? bottom - size.height : s ? box.y : clamp(Math.round(box.y + (box.height - size.height) / 2), 0, height - size.height),
    ...size,
  };
}
