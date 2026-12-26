// @vitest-environment jsdom
/**
 * The file viewer's image preview: a raster image as an <img>, an SVG only
 * ever as an <img> (never markup that could run its script), an image past
 * the read cap as "too large", and image files asked for with the larger cap.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, waitFor } from "@solidjs/testing-library";

const clientRequestMock = vi.hoisted(() => vi.fn<(msg: { type: string; id: string; path?: string; maxBytes?: number }) => Promise<unknown>>());
vi.mock("../../state/connection", () => ({
  newRequestId: () => "r",
  getClient: () => ({ request: clientRequestMock }),
}));

import FileViewer from "./FileViewer";
import { IMAGE_READ_MAX_BYTES, _resetFilesForTest, openFilePath } from "../../state/files";

// vitest runs from web/ (jsdom gives import.meta.url no file: scheme).
const IMAGES = JSON.parse(readFileSync(resolve(process.cwd(), "../packages/core/test-fixtures/images.json"), "utf8")) as Record<string, string> & {
  png: string;
};

afterEach(() => {
  cleanup();
  _resetFilesForTest();
  clientRequestMock.mockReset();
});

function serve(result: Record<string, unknown>) {
  clientRequestMock.mockImplementation(async (msg) => ({ type: "fs.read.result", requestId: msg.id, path: msg.path, truncated: false, ...result }));
}

describe("FileViewer images", () => {
  it("shows a PNG as an image with its pixel size, asking for the larger read cap", async () => {
    serve({ content: IMAGES.png, encoding: "base64", size: 277, mimeType: "image/png", width: 3, height: 2 });
    const r = render(() => <FileViewer />);
    await openFilePath("s1", "shots/a.png");
    expect(clientRequestMock.mock.calls[0]![0]).toMatchObject({ type: "fs.read", path: "shots/a.png", maxBytes: IMAGE_READ_MAX_BYTES });
    const img = await waitFor(() => {
      const el = r.container.querySelector("img");
      if (!el) throw new Error("no img yet");
      return el;
    });
    expect(img.getAttribute("src")).toBe(`data:image/png;base64,${IMAGES.png}`);
    expect(r.getByTestId("image-size").textContent).toBe("3 × 2 px");
    expect(r.getByTestId("image-zoom").textContent).toBe("100%");
    fireEvent.click(r.getByLabelText("Zoom in"));
    expect(r.getByTestId("image-zoom").textContent).toBe("150%");
    fireEvent.click(r.getByText("fit"));
    expect(r.queryByText(/preview not available/)).toBeNull();
  });

  it("reads an image under another name again, whole, when the default cap cut it", async () => {
    clientRequestMock.mockImplementation(async (msg) => ({
      type: "fs.read.result", requestId: msg.id, path: msg.path, content: IMAGES.png, encoding: "base64",
      size: 2 * 1024 * 1024, mimeType: "image/png", width: 3, height: 2, truncated: msg.maxBytes === undefined,
    }));
    const r = render(() => <FileViewer />);
    await openFilePath("s1", "shot");
    expect(clientRequestMock.mock.calls.map((c) => c[0].maxBytes)).toEqual([undefined, IMAGE_READ_MAX_BYTES]);
    await waitFor(() => expect(r.container.querySelector("img")).not.toBeNull());
  });

  it("asks for the default cap for a file that isn't named as an image", async () => {
    serve({ content: "hello", encoding: "utf-8", size: 5 });
    render(() => <FileViewer />);
    await openFilePath("s1", "README.md");
    expect(clientRequestMock.mock.calls[0]![0]).not.toHaveProperty("maxBytes");
  });

  it("shows an SVG only through <img>, with its source a click away as text", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__pwned = true</script><circle r="4"/></svg>';
    serve({ content: svg, encoding: "utf-8", size: svg.length, mimeType: "image/svg+xml", language: "xml" });
    const r = render(() => <FileViewer />);
    await openFilePath("s1", "icon.svg");
    const img = await waitFor(() => {
      const el = r.container.querySelector("img");
      if (!el) throw new Error("no img yet");
      return el;
    });
    expect(img.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
    // Nothing of the SVG is in the page as markup.
    expect(r.container.querySelector("svg, script, object, embed, iframe")).toBeNull();
    expect((window as { __pwned?: boolean }).__pwned).toBeUndefined();
    fireEvent.click(r.getByText("source"));
    await waitFor(() => expect(r.container.textContent).toContain("<script>window.__pwned = true</script>"));
    expect(r.container.querySelector("script")).toBeNull();
    expect(r.container.querySelector("img")).toBeNull();
  });

  it("calls an image cut at the cap too large, never half-drawn", async () => {
    serve({ content: IMAGES.png, encoding: "base64", size: 20 * 1024 * 1024, mimeType: "image/png", truncated: true });
    const r = render(() => <FileViewer />);
    await openFilePath("s1", "huge.png");
    await waitFor(() => expect(r.getByText(/Image too large to preview \(20 MiB\)/)).toBeTruthy());
    expect(r.container.querySelector("img")).toBeNull();
  });

  it("shows bytes that don't match their type as a binary file, not an image", async () => {
    serve({ content: btoa("<html>not a png</html>"), encoding: "base64", size: 22, mimeType: "image/png" });
    const r = render(() => <FileViewer />);
    await openFilePath("s1", "fake.png");
    await waitFor(() => expect(r.getByText(/preview not available/)).toBeTruthy());
    expect(r.container.querySelector("img")).toBeNull();
  });
});
