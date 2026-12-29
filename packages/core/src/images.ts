/**
 * Image recognition shared by the daemon, the web UI and the CLI.
 *
 * A file's or a tool result's type is decided from its bytes, never from a
 * name or a declared MIME type an agent chose: a `.png` holding HTML, or a
 * tool block claiming `image/png` around something else, is not an image.
 *
 * Only raster formats every browser decodes are recognized: PNG, JPEG, GIF,
 * WebP. SVG is markup, so it is recognized separately (`looksLikeSvg`) and is
 * only ever shown through an `<img>` element, where its scripts don't run.
 */

export type RasterMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export const RASTER_MEDIA_TYPES: readonly RasterMediaType[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/** The file extension a recognized type is written with (`codeoid open`'s temp file). */
export const RASTER_EXTENSION: Readonly<Record<RasterMediaType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** Extensions the viewer treats as images before reading (to ask for the larger read cap). */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "jpe", "gif", "webp", "svg"]);

/** True when a path's extension names an image format the viewer shows. */
export function hasImageExtension(path: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 && IMAGE_EXTENSIONS.has(base.slice(dot + 1));
}

/** True when a path's extension is `.svg`. */
export function hasSvgExtension(path: string): boolean {
  return /\.svg$/i.test(path);
}

/** The raster format `bytes` starts with, or null for none of the four. */
export function sniffImageType(bytes: Uint8Array): RasterMediaType | null {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) {
    return "image/gif";
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && // RIFF
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50 // WEBP
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * The pixel size a raster image declares in its header, or null when the
 * header is cut short or malformed. Read from the bytes only (no decode), so
 * the daemon can describe an image without an image library.
 */
export function imageDimensions(bytes: Uint8Array, type: RasterMediaType): { width: number; height: number } | null {
  const b = bytes;
  const u16be = (i: number) => (b[i]! << 8) | b[i + 1]!;
  const u16le = (i: number) => b[i]! | (b[i + 1]! << 8);
  const u24le = (i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
  const u32be = (i: number) => ((b[i]! << 24) >>> 0) + ((b[i + 1]! << 16) | (b[i + 2]! << 8) | b[i + 3]!);
  const ok = (w: number, h: number) => (w > 0 && h > 0 ? { width: w, height: h } : null);
  switch (type) {
    case "image/png":
      // Signature, then the IHDR chunk: length(4) "IHDR"(4) width(4) height(4).
      if (b.length < 24 || b[12] !== 0x49 || b[13] !== 0x48 || b[14] !== 0x44 || b[15] !== 0x52) return null;
      return ok(u32be(16), u32be(20));
    case "image/gif": {
      // The canvas browsers draw is the logical screen grown to the first
      // frame (a 1×1 screen can carry a 60000×60000 frame), so the first
      // image descriptor is read too; none within the bytes = no size.
      if (b.length < 13) return null;
      let w = u16le(6);
      let h = u16le(8);
      let i = 13;
      if (b[10]! & 0x80) i += 3 * (1 << ((b[10]! & 7) + 1)); // global colour table
      while (i < b.length) {
        const block = b[i]!;
        if (block === 0x2c) {
          if (i + 9 > b.length) return null;
          w = Math.max(w, u16le(i + 1) + u16le(i + 5));
          h = Math.max(h, u16le(i + 3) + u16le(i + 7));
          return ok(w, h);
        }
        if (block !== 0x21 || i + 2 >= b.length) return null; // only extensions come before it
        i += 2; // introducer, label
        while (i < b.length && b[i] !== 0) i += b[i]! + 1; // data sub-blocks
        i++; // terminator
      }
      return null;
    }
    case "image/webp": {
      if (b.length < 30) return null;
      const chunk = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
      if (chunk === "VP8 ") {
        // Frame tag(3), start code 9d 01 2a, then 14-bit width and height.
        if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
        return ok(u16le(26) & 0x3fff, u16le(28) & 0x3fff);
      }
      if (chunk === "VP8L") {
        if (b[20] !== 0x2f) return null;
        const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
        return ok((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
      if (chunk === "VP8X") return ok(u24le(24) + 1, u24le(27) + 1);
      return null;
    }
    case "image/jpeg": {
      // Walk the segments to the first start-of-frame marker.
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const marker = b[i + 1]!;
        if (marker === 0xff) {
          i++; // fill byte
          continue;
        }
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2; // markers without a length
          continue;
        }
        const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
        if (isSof) return ok(u16be(i + 7), u16be(i + 5));
        const len = u16be(i + 2);
        if (len < 2) return null;
        i += 2 + len;
      }
      return null;
    }
  }
}

/**
 * True when `text` is an SVG document: its first element (past an XML
 * declaration, comments, a doctype and whitespace) is `<svg`. Used only with
 * a `.svg` name, to tell an SVG from a file merely named so.
 */
export function looksLikeSvg(text: string): boolean {
  // The root element sits near the top; a prolog longer than this isn't looked through.
  let s = text.slice(0, 64 * 1024).replace(/^\uFEFF/, "");
  for (let guard = 0; guard < 64; guard++) {
    s = s.trimStart();
    if (s.startsWith("<?")) {
      const end = s.indexOf("?>");
      if (end < 0) return false;
      s = s.slice(end + 2);
    } else if (s.startsWith("<!--")) {
      const end = s.indexOf("-->");
      if (end < 0) return false;
      s = s.slice(end + 3);
    } else if (/^<!doctype/i.test(s)) {
      const end = s.indexOf(">");
      if (end < 0) return false;
      s = s.slice(end + 1);
    } else {
      return /^<svg[\s>/]/i.test(s);
    }
  }
  return false;
}

/**
 * Decode standard base64 into bytes, or null when it isn't valid base64
 * (whitespace is tolerated, as in a wrapped encoding). Strict: a string with
 * any other character is refused, so a value that was edited in transit
 * (a scrubbed marker spliced in) is never handed to an image decoder.
 */
export function decodeBase64(data: string): Uint8Array | null {
  const clean = data.replace(/\s+/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  try {
    const bin = atob(clean);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** Decoded byte length of a valid base64 string, without decoding it. */
export function base64ByteLength(data: string): number {
  const clean = data.replace(/\s+/g, "");
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, (clean.length / 4) * 3 - pad);
}

/** Base64 of a string's UTF-8 bytes (an SVG's text, for a `data:` URL). */
export function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

/**
 * A `data:` URL to show an image through `<img>`, or null when the bytes are
 * not the raster type they claim. The type is the sniffed one; a caller's is
 * only checked against it.
 */
export function rasterDataUrl(base64: string, claimed?: string): string | null {
  const clean = base64.replace(/\s+/g, "");
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  // The whole string is valid base64; only its head is decoded to sniff.
  const bytes = decodeBase64(clean.slice(0, 64));
  if (!bytes) return null;
  const type = sniffImageType(bytes);
  if (!type || (claimed !== undefined && claimed !== type)) return null;
  return `data:${type};base64,${clean}`;
}

/** A `data:` URL that shows SVG text through `<img>` — never as live markup. */
export function svgDataUrl(text: string): string {
  return `data:image/svg+xml;base64,${utf8ToBase64(text)}`;
}

/**
 * One line naming the images a tool returned, for a client that can't draw
 * them (the terminal): `2 images: PNG 1280×720, JPEG 640×480 (+1 not shown) — open the web UI to see them`.
 * Null when there are none.
 */
export function describeToolImages(
  images: ReadonlyArray<{ mediaType: string; width?: number; height?: number }> | undefined,
  omitted = 0,
): string | null {
  const list = images ?? [];
  if (list.length === 0 && omitted <= 0) return null;
  const names = list.map((i) => {
    const kind = (i.mediaType.split("/")[1] ?? "image").toUpperCase();
    return i.width && i.height ? `${kind} ${i.width}×${i.height}` : kind;
  });
  const total = list.length + Math.max(0, omitted);
  const head = `${total} ${total === 1 ? "image" : "images"}`;
  const shown = names.length > 0 ? `: ${names.join(", ")}` : "";
  const more = omitted > 0 && names.length > 0 ? ` (+${omitted} not shown)` : omitted > 0 ? " (not shown)" : "";
  return `${head}${shown}${more}${names.length > 0 ? " — open the web UI to see them" : ""}`;
}

/** Most pixels an image may declare and still be drawn (decoded, ~200 MB of RGBA). */
export const MAX_IMAGE_PIXELS = 50_000_000;
/** Longest side an image may declare and still be drawn. */
export const MAX_IMAGE_SIDE = 16_384;

/**
 * True when a declared pixel size is safe for a browser to decode: known,
 * within MAX_IMAGE_SIDE per side and MAX_IMAGE_PIXELS in all. A few MiB of
 * PNG or WebP can declare a size that decodes to gigabytes.
 */
export function drawableSize(width: number | undefined, height: number | undefined): boolean {
  return (
    typeof width === "number" && typeof height === "number" &&
    width > 0 && height > 0 && width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE && width * height <= MAX_IMAGE_PIXELS
  );
}
