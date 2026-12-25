/**
 * Images a tool returned (a browser screenshot, an image file the agent read),
 * carried from a backend's tool result to the transcript's tool card.
 *
 * Backends hand them over in one of a few block shapes; `toolResultImages`
 * picks them out of a result's content without judging them. What is kept is
 * decided once, in Session, by `admitToolImages`: the type is sniffed from the
 * bytes (a block's declared MIME type is never believed), only PNG, JPEG, GIF
 * and WebP pass, and the per-image, per-call count and total byte caps hold.
 * Nothing here reads a file: an image named only by a path is not shown.
 */

import {
  base64ByteLength,
  decodeBase64,
  drawableSize,
  imageDimensions,
  sniffImageType,
} from "@highflame/codeoid-core";

import {
  TOOL_IMAGE_MAX_BYTES,
  TOOL_IMAGE_MAX_COUNT,
  TOOL_IMAGE_MAX_TOTAL_BYTES,
  type ToolImage,
} from "../protocol/types.js";

/** An image block as a backend gave it: base64 data and the type it claims. */
export interface RawToolImage {
  data: string;
  mediaType?: string;
}

/** Blocks looked at per result: a result can't make the daemon walk an unbounded list. */
const MAX_BLOCKS_SCANNED = 256;
/** Raw images carried per result before admission (the rest only counted). */
const MAX_RAW_IMAGES = TOOL_IMAGE_MAX_COUNT * 4;

/**
 * The image blocks in a tool result's content, in order. Understands:
 *   - MCP / pi / ACP: `{ type: "image", data, mimeType }`
 *   - Anthropic (Claude, Qwen): `{ type: "image", source: { type: "base64", media_type, data } }`
 *   - ACP's wrapper: `{ type: "content", content: <block> }`
 *   - opencode's file part: `{ type: "file", mime, url | uri: "data:image/…;base64,…" }`
 * A `content` field holding such a list (an MCP call result) is looked into once.
 * Anything else, including an image named by a URL or path, is skipped.
 * `count` is every image block seen; `images` holds at most a bounded number.
 */
export function toolResultImages(content: unknown): { images: RawToolImage[]; count: number } {
  const images: RawToolImage[] = [];
  let count = 0;
  let list: unknown = content;
  if (list && typeof list === "object" && !Array.isArray(list) && Array.isArray((list as { content?: unknown }).content)) {
    list = (list as { content: unknown }).content;
  }
  if (!Array.isArray(list)) return { images, count };
  for (const entry of list.slice(0, MAX_BLOCKS_SCANNED)) {
    const raw = imageOf(entry) ?? imageOf((entry as { type?: unknown; content?: unknown } | null)?.type === "content" ? (entry as { content: unknown }).content : undefined);
    if (!raw) continue;
    count++;
    if (images.length < MAX_RAW_IMAGES) images.push(raw);
  }
  return { images, count };
}

function imageOf(block: unknown): RawToolImage | null {
  if (!block || typeof block !== "object") return null;
  const b = block as Record<string, unknown>;
  if (b.type === "image") {
    if (typeof b.data === "string") {
      return { data: b.data, ...(typeof b.mimeType === "string" ? { mediaType: b.mimeType } : {}) };
    }
    const src = b.source as Record<string, unknown> | undefined;
    if (src && src.type === "base64" && typeof src.data === "string") {
      return { data: src.data, ...(typeof src.media_type === "string" ? { mediaType: src.media_type } : {}) };
    }
    return null;
  }
  if (b.type === "file") {
    const url = typeof b.url === "string" ? b.url : typeof b.uri === "string" ? b.uri : null;
    const m = url ? /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(url) : null;
    if (url && m) return { data: url.slice(m[0].length), mediaType: m[1]!.toLowerCase() };
  }
  return null;
}

/**
 * The images to record for one tool call, and how many were left out. Each
 * must be valid base64 of a PNG, JPEG, GIF or WebP (by its bytes) of at most
 * TOOL_IMAGE_MAX_BYTES, whose header gives a size a browser can safely decode
 * (`drawableSize`); at most TOOL_IMAGE_MAX_COUNT are kept, within
 * TOOL_IMAGE_MAX_TOTAL_BYTES. `seen` is how many the result held (more than
 * `raw` when the extractor stopped carrying them).
 */
export function admitToolImages(raw: readonly RawToolImage[], seen = raw.length): { images: ToolImage[]; omitted: number } {
  const images: ToolImage[] = [];
  let total = 0;
  for (const r of raw) {
    if (images.length >= TOOL_IMAGE_MAX_COUNT) break;
    // Sized first, from the length alone (room for a wrapped encoding's line
    // breaks): an oversized block is never scanned.
    if (r.data.length > TOOL_IMAGE_MAX_BYTES * 2) continue;
    const data = r.data.replace(/\s+/g, "");
    if (data.length === 0 || data.length % 4 !== 0) continue;
    const bytes = base64ByteLength(data);
    if (bytes > TOOL_IMAGE_MAX_BYTES || total + bytes > TOOL_IMAGE_MAX_TOTAL_BYTES) continue;
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) continue;
    // Enough of the head for every header this reads a size from (a JPEG's
    // frame marker can sit past its metadata segments).
    const head = decodeBase64(data.slice(0, Math.min(data.length, 64 * 1024)));
    if (!head) continue;
    const mediaType = sniffImageType(head);
    if (!mediaType) continue;
    // A size that can't be read, or one too big to decode safely, isn't shown.
    const size = imageDimensions(head, mediaType);
    if (!size || !drawableSize(size.width, size.height)) continue;
    images.push({ mediaType, data, width: size.width, height: size.height });
    total += bytes;
  }
  return { images, omitted: Math.max(0, seen - images.length) };
}

/** The `tool_complete` fields for a result's content: nothing when it held no image. */
export function toolCompleteImages(content: unknown): { images?: RawToolImage[]; imagesSeen?: number } {
  const { images, count } = toolResultImages(content);
  if (count === 0) return {};
  return { images, ...(count > images.length ? { imagesSeen: count } : {}) };
}

/**
 * A message with its tool card's images taken out, counted in
 * `imagesOmitted`. A share pack carries none (nothing in one can scrub an
 * image), and an imported bundle's are dropped the same way, so images only
 * ever enter a transcript through `admitToolImages`.
 */
export function withoutToolImages<M extends { tool?: { state: unknown } }>(msg: M): M {
  const state = msg.tool?.state as { phase?: string; images?: unknown; imagesOmitted?: unknown } | undefined;
  if (!state || state.phase !== "completed" || state.images === undefined) return msg;
  const { images, imagesOmitted, ...rest } = state;
  const dropped = (Array.isArray(images) ? images.length : 0) + (typeof imagesOmitted === "number" && imagesOmitted > 0 ? imagesOmitted : 0);
  return { ...msg, tool: { ...msg.tool!, state: { ...rest, ...(dropped > 0 ? { imagesOmitted: dropped } : {}) } } };
}
