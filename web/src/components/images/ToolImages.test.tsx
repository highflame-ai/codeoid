// @vitest-environment jsdom
/**
 * A tool's images on its transcript card: thumbnails of what sniffs as the
 * raster type it says (anything else skipped), the omitted count said, and
 * a click opening the full view, which Esc closes.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render } from "@solidjs/testing-library";

import ToolImages from "./ToolImages";
import ImageLightbox, { closeImageLightbox } from "./ImageLightbox";

// vitest runs from web/ (jsdom gives import.meta.url no file: scheme).
const IMAGES = JSON.parse(readFileSync(resolve(process.cwd(), "../packages/core/test-fixtures/images.json"), "utf8")) as Record<string, string> & {
  png: string;
  gif: string;
};

afterEach(() => {
  closeImageLightbox();
  cleanup();
});

describe("ToolImages", () => {
  it("shows real images as thumbnails and skips one whose bytes don't match", () => {
    const r = render(() => (
      <ToolImages
        toolName="screenshot"
        images={[
          { mediaType: "image/png", data: IMAGES.png, width: 3, height: 2 },
          { mediaType: "image/png", data: btoa("<svg onload=alert(1)>") },
          { mediaType: "image/jpeg", data: IMAGES.gif },
        ]}
        omitted={1}
      />
    ));
    const imgs = r.container.querySelectorAll("img");
    expect(imgs.length).toBe(1);
    expect(imgs[0]!.getAttribute("src")).toBe(`data:image/png;base64,${IMAGES.png}`);
    // One the daemon left out, two refused here.
    expect(r.getByText(/3 more images not shown/)).toBeTruthy();
  });

  it("renders nothing without images", () => {
    const r = render(() => <ToolImages toolName="Bash" />);
    expect(r.container.querySelector("[data-testid=tool-images]")).toBeNull();
  });

  it("opens the full view on click; Esc closes it", () => {
    const r = render(() => (
      <>
        <ToolImages toolName="screenshot" images={[{ mediaType: "image/gif", data: IMAGES.gif, width: 7, height: 6 }]} />
        <ImageLightbox />
      </>
    ));
    fireEvent.click(r.getByTitle(/7 × 6 px/));
    const dialog = r.getByRole("dialog");
    expect(dialog.className).toContain("fixed inset-0");
    expect(dialog.querySelector("img")!.getAttribute("src")).toBe(`data:image/gif;base64,${IMAGES.gif}`);
    expect(r.getByTestId("image-size").textContent).toBe("7 × 6 px");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(r.queryByRole("dialog")).toBeNull();
  });
});
