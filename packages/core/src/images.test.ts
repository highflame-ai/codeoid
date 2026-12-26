import { describe, expect, it } from "bun:test";

import {
  base64ByteLength,
  describeToolImages,
  decodeBase64,
  hasImageExtension,
  imageDimensions,
  looksLikeSvg,
  rasterDataUrl,
  sniffImageType,
  svgDataUrl,
} from "./images.js";
import { readFileSync } from "node:fs";

const TEST_IMAGES = JSON.parse(readFileSync(new URL("../test-fixtures/images.json", import.meta.url), "utf8")) as Record<
  "png" | "jpeg" | "jpegProgressive" | "gif" | "webpLossy" | "webpLossless" | "webpExtended",
  string
>;
const testImageBytes = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));

describe("sniffImageType + imageDimensions", () => {
  const cases: Array<[keyof typeof TEST_IMAGES, string, number, number]> = [
    ["png", "image/png", 3, 2],
    ["jpeg", "image/jpeg", 5, 4],
    ["jpegProgressive", "image/jpeg", 12, 13],
    ["gif", "image/gif", 7, 6],
    ["webpLossy", "image/webp", 9, 8],
    ["webpLossless", "image/webp", 8, 8],
    ["webpExtended", "image/webp", 11, 10],
  ];
  for (const [name, type, w, h] of cases) {
    it(`reads ${name} as ${type} ${w}×${h}`, () => {
      const bytes = testImageBytes(TEST_IMAGES[name]);
      const sniffed = sniffImageType(bytes);
      expect(sniffed).toBe(type as never);
      expect(imageDimensions(bytes, sniffed!)).toEqual({ width: w, height: h });
    });
  }

  it("recognizes nothing else", () => {
    const enc = new TextEncoder();
    expect(sniffImageType(enc.encode("<html><script>alert(1)</script>"))).toBeNull();
    expect(sniffImageType(enc.encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImageType(enc.encode("RIFF\0\0\0\0WAVEfmt "))).toBeNull();
    expect(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e]))).toBeNull();
    expect(sniffImageType(new Uint8Array())).toBeNull();
  });

  it("gives no size for a header cut short", () => {
    for (const name of ["png", "jpeg", "gif", "webpLossy", "webpLossless", "webpExtended"] as const) {
      const bytes = testImageBytes(TEST_IMAGES[name]);
      const type = sniffImageType(bytes)!;
      expect(imageDimensions(bytes.subarray(0, 12), type)).toBeNull();
    }
  });
});

describe("looksLikeSvg", () => {
  it("takes an svg root past a declaration, comments and a doctype", () => {
    expect(looksLikeSvg("<svg xmlns='http://www.w3.org/2000/svg'></svg>")).toBe(true);
    expect(looksLikeSvg('﻿<?xml version="1.0"?>\n<!-- made by hand -->\n<!DOCTYPE svg>\n<svg>')).toBe(true);
    expect(looksLikeSvg("  <SVG/>")).toBe(true);
  });
  it("refuses anything else", () => {
    expect(looksLikeSvg("<html><svg></svg></html>")).toBe(false);
    expect(looksLikeSvg("<svgfoo>")).toBe(false);
    expect(looksLikeSvg("hello")).toBe(false);
    expect(looksLikeSvg("<!-- never closed <svg>")).toBe(false);
  });
});

describe("base64", () => {
  it("decodes strictly", () => {
    expect(decodeBase64("aGk=")).toEqual(new Uint8Array([0x68, 0x69]));
    expect(decodeBase64("aG\nk=")).toEqual(new Uint8Array([0x68, 0x69]));
    expect(decodeBase64("aGk")).toBeNull();
    expect(decodeBase64("aG‹secret›k=")).toBeNull();
  });
  it("measures without decoding", () => {
    expect(base64ByteLength("aGk=")).toBe(2);
    expect(base64ByteLength("aGVsbG8=")).toBe(5);
    expect(base64ByteLength(TEST_IMAGES.png)).toBe(testImageBytes(TEST_IMAGES.png).length);
  });
});

describe("rasterDataUrl", () => {
  it("builds a data URL with the sniffed type", () => {
    expect(rasterDataUrl(TEST_IMAGES.gif)).toBe(`data:image/gif;base64,${TEST_IMAGES.gif}`);
    expect(rasterDataUrl(TEST_IMAGES.png, "image/png")).toStartWith("data:image/png;base64,");
  });
  it("refuses a type that doesn't match, bytes that aren't an image, and bad base64", () => {
    expect(rasterDataUrl(TEST_IMAGES.png, "image/jpeg")).toBeNull();
    expect(rasterDataUrl(btoa("<html>not an image</html>"))).toBeNull();
    expect(rasterDataUrl(`${TEST_IMAGES.png.slice(0, 40)}‹x›${TEST_IMAGES.png.slice(40)}`)).toBeNull();
  });
});

describe("svgDataUrl", () => {
  it("encodes UTF-8 text as base64", () => {
    const url = svgDataUrl("<svg><text>é</text></svg>");
    expect(url).toStartWith("data:image/svg+xml;base64,");
    const bytes = decodeBase64(url.slice(url.indexOf(",") + 1))!;
    expect(new TextDecoder().decode(bytes)).toBe("<svg><text>é</text></svg>");
  });
});

describe("hasImageExtension", () => {
  it("knows the viewer's formats by name", () => {
    for (const p of ["a.png", "dir/b.JPG", "c.jpeg", "d.gif", "e.webp", "f.svg"]) expect(hasImageExtension(p)).toBe(true);
    for (const p of ["a.txt", "png", ".png", "dir.png/file", "a.pngx"]) expect(hasImageExtension(p)).toBe(false);
  });
});

describe("describeToolImages", () => {
  it("names each image for a terminal", () => {
    expect(describeToolImages(undefined)).toBeNull();
    expect(describeToolImages([])).toBeNull();
    expect(describeToolImages([{ mediaType: "image/png", width: 1280, height: 720 }])).toBe("1 image: PNG 1280×720 — open the web UI to see them");
    expect(describeToolImages([{ mediaType: "image/png", width: 2, height: 1 }, { mediaType: "image/jpeg" }], 1)).toBe(
      "3 images: PNG 2×1, JPEG (+1 not shown) — open the web UI to see them",
    );
    expect(describeToolImages([], 2)).toBe("2 images (not shown)");
  });
});

describe("GIF size", () => {
  it("is the screen grown to the first frame, which a small screen can't hide", () => {
    // 1×1 screen, no colour table, one 60000×60000 image descriptor.
    const gif = new Uint8Array([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0,
      0x21, 0xf9, 4, 0, 0, 0, 0, 0, // a graphic control extension first
      0x2c, 0, 0, 0, 0, 0x60, 0xea, 0x60, 0xea, 0,
    ]);
    expect(imageDimensions(gif, "image/gif")).toEqual({ width: 60000, height: 60000 });
    // A descriptor not within the bytes: no size (so it isn't drawn).
    expect(imageDimensions(gif.subarray(0, 22), "image/gif")).toBeNull();
  });
});
