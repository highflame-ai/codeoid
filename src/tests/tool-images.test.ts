/**
 * tool-images.ts: picking image blocks out of every backend's tool result
 * shape, and admitting only real images within the caps.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { translatePiEvent } from "../daemon/providers/pi/translate.js";
import { admitToolImages, toolCompleteImages, toolResultImages } from "../daemon/tool-images.js";
import { TOOL_IMAGE_MAX_BYTES, TOOL_IMAGE_MAX_COUNT, TOOL_IMAGE_MAX_TOTAL_BYTES } from "../protocol/types.js";

const IMAGES = JSON.parse(readFileSync(new URL("../../packages/core/test-fixtures/images.json", import.meta.url), "utf8")) as Record<string, string> & {
  png: string;
  gif: string;
  jpeg: string;
};

/** Base64 of a PNG signature padded to `bytes` bytes. */
function pngOfSize(bytes: number): string {
  const buf = Buffer.alloc(bytes);
  Buffer.from(IMAGES.png, "base64").copy(buf);
  return buf.toString("base64");
}

describe("toolResultImages", () => {
  it("reads every backend's block shape", () => {
    const content = [
      { type: "text", text: "here" },
      { type: "image", data: IMAGES.png, mimeType: "image/png" }, // MCP, pi, ACP
      { type: "image", source: { type: "base64", media_type: "image/gif", data: IMAGES.gif } }, // Anthropic
      { type: "content", content: { type: "image", data: IMAGES.jpeg, mimeType: "image/jpeg" } }, // ACP wrapper
      { type: "file", mime: "image/gif", url: `data:image/gif;base64,${IMAGES.gif}` }, // opencode
    ];
    expect(toolResultImages(content)).toEqual({
      images: [
        { data: IMAGES.png, mediaType: "image/png" },
        { data: IMAGES.gif, mediaType: "image/gif" },
        { data: IMAGES.jpeg, mediaType: "image/jpeg" },
        { data: IMAGES.gif, mediaType: "image/gif" },
      ],
      count: 4,
    });
  });

  it("looks into an MCP call result's content", () => {
    expect(toolResultImages({ content: [{ type: "image", data: IMAGES.png }] }).count).toBe(1);
  });

  it("skips images named by a URL or a path, and non-lists", () => {
    expect(toolResultImages([
      { type: "image", source: { type: "url", url: "https://example.com/x.png" } },
      { type: "file", url: "file:///etc/passwd" },
      { type: "file", url: "data:text/html;base64,PGgxPg==" },
      { type: "resource_link", uri: "file:///tmp/a.png" },
      null,
      "image",
    ]).count).toBe(0);
    expect(toolResultImages("text").count).toBe(0);
    expect(toolResultImages(undefined).count).toBe(0);
  });

  it("carries a bounded number but counts them all", () => {
    const many = Array.from({ length: 40 }, () => ({ type: "image", data: IMAGES.gif }));
    const r = toolResultImages(many);
    expect(r.count).toBe(40);
    expect(r.images.length).toBeLessThan(40);
    expect(toolCompleteImages(many).imagesSeen).toBe(40);
    expect(toolCompleteImages([{ type: "text", text: "x" }])).toEqual({});
  });
});

describe("admitToolImages", () => {
  it("types by bytes and refuses what isn't an image or isn't base64", () => {
    const r = admitToolImages([
      { data: IMAGES.png, mediaType: "image/jpeg" },
      { data: btoa("<svg onload=alert(1)>"), mediaType: "image/svg+xml" },
      { data: "not base64!!" },
      { data: "" },
      { data: IMAGES.jpeg.replace(/(.{20})/, "$1\n") }, // a wrapped encoding is fine
    ]);
    expect(r.images.map((i) => [i.mediaType, i.width, i.height])).toEqual([
      ["image/png", 3, 2],
      ["image/jpeg", 5, 4],
    ]);
    expect(r.images[1]!.data).toBe(IMAGES.jpeg);
    expect(r.omitted).toBe(3);
  });

  it("holds the per-image, count and total caps", () => {
    expect(admitToolImages([{ data: pngOfSize(TOOL_IMAGE_MAX_BYTES + 1) }]).images).toEqual([]);
    expect(admitToolImages([{ data: pngOfSize(TOOL_IMAGE_MAX_BYTES) }]).images.length).toBe(1);
    const big = pngOfSize(TOOL_IMAGE_MAX_BYTES);
    const total = admitToolImages([{ data: big }, { data: big }, { data: big }]);
    expect(total.images.length).toBe(Math.floor(TOOL_IMAGE_MAX_TOTAL_BYTES / TOOL_IMAGE_MAX_BYTES));
    expect(total.omitted).toBe(3 - total.images.length);
    const many = admitToolImages(Array.from({ length: TOOL_IMAGE_MAX_COUNT + 3 }, () => ({ data: IMAGES.gif })), 50);
    expect(many.images.length).toBe(TOOL_IMAGE_MAX_COUNT);
    expect(many.omitted).toBe(50 - TOOL_IMAGE_MAX_COUNT);
  });
});

describe("backends hand their images over", () => {
  it("pi", () => {
    const [ev] = translatePiEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      result: { content: [{ type: "text", text: "shot" }, { type: "image", data: IMAGES.png, mimeType: "image/png" }] },
    } as never);
    expect(ev).toMatchObject({ type: "tool_complete", output: "shot", images: [{ data: IMAGES.png, mediaType: "image/png" }] });
  });
});

describe("codex", () => {
  it("an MCP result's image is an image, never base64 in its output", async () => {
    const { extractItemOutput } = await import("../daemon/providers/codex/index.js");
    const item = { type: "mcpToolCall", result: { content: [{ type: "text", text: "shot" }, { type: "image", data: IMAGES.png, mimeType: "image/png" }] } };
    expect(extractItemOutput(item)).toBe("shot\n[image]");
    expect(toolCompleteImages(item.result).images).toEqual([{ data: IMAGES.png, mediaType: "image/png" }]);
    // Without images, as before.
    expect(extractItemOutput({ type: "mcpToolCall", result: { content: [{ type: "text", text: "x" }] } })).toContain('"text":"x"');
  });
});

describe("decompression bombs", () => {
  it("refuses an image whose header claims a size too big to decode, or gives none", () => {
    const bomb = Buffer.from(IMAGES.png, "base64");
    bomb.writeUInt32BE(30_000, 16); // IHDR width
    bomb.writeUInt32BE(30_000, 20); // IHDR height
    const noSize = Buffer.from(IMAGES.png, "base64").subarray(0, 12); // signature only
    const r = admitToolImages([{ data: bomb.toString("base64") }, { data: noSize.toString("base64") }, { data: IMAGES.gif }]);
    expect(r.images.map((i) => i.mediaType)).toEqual(["image/gif"]);
    expect(r.omitted).toBe(2);
  });
});
