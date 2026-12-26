/**
 * `codeoid open`: only a raster image (by its bytes) goes to the system's
 * viewer, under a name codeoid makes; everything else is refused with what
 * would work instead.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { openerCommand, planOpen, resultBytes, saveBytes, tempFileName, writeTempImage } from "../terminal/open-file.js";

const IMAGES = JSON.parse(readFileSync(new URL("../../packages/core/test-fixtures/images.json", import.meta.url), "utf8")) as Record<string, string> & {
  png: string;
  webpLossy: string;
};

const read = (p: Partial<Parameters<typeof planOpen>[0]> & { content: string }) =>
  ({ path: "shot.png", encoding: "base64", truncated: false, size: 10, ...p }) as Parameters<typeof planOpen>[0];

const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("planOpen", () => {
  it("views a raster image, named by its sniffed type", () => {
    const plan = planOpen(read({ path: "out/screen shot.final.jpg", content: IMAGES.png, mimeType: "image/png" }));
    expect(plan).toMatchObject({ kind: "view", type: "image/png", fileName: "screen_shot_final.png" });
  });

  it("refuses an SVG, even one the daemon marked", () => {
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>";
    const plan = planOpen(read({ path: "x.svg", content: svg, encoding: "utf-8", mimeType: "image/svg+xml" }));
    expect(plan.kind).toBe("refuse");
    expect((plan as { reason: string }).reason).toContain("SVG");
    expect((plan as { reason: string }).reason).toContain("--output");
  });

  it("refuses a file merely named like an image, and a non-image", () => {
    expect(planOpen(read({ path: "evil.png", content: "<html><script>x</script>", encoding: "utf-8" })).kind).toBe("refuse");
    expect(planOpen(read({ path: "run.desktop", content: Buffer.from("[Desktop Entry]\nExec=sh").toString("base64") })).kind).toBe("refuse");
  });

  it("refuses an image cut at the read cap", () => {
    const plan = planOpen(read({ content: IMAGES.png, truncated: true, size: 20 * 1024 * 1024 }));
    expect(plan.kind).toBe("refuse");
    expect((plan as { reason: string }).reason).toContain("10 MiB");
  });
});

describe("tempFileName", () => {
  it("keeps only plain characters and the sniffed extension", () => {
    expect(tempFileName("a/b/photo.jpeg", "image/jpeg")).toBe("photo.jpg");
    expect(tempFileName("../../x.desktop", "image/png")).toBe("x.png");
    expect(tempFileName("$(rm -rf ~).gif", "image/gif")).toBe("rm_-rf.gif");
    expect(tempFileName("...", "image/webp")).toBe("image.webp");
    expect(tempFileName("C:\\shots\\one.png", "image/png")).toBe("one.png");
  });
});

describe("openerCommand", () => {
  it("names each platform's viewer", () => {
    expect(openerCommand("darwin", "/t/a.png")).toEqual(["open", "/t/a.png"]);
    expect(openerCommand("linux", "/t/a.png")).toEqual(["xdg-open", "/t/a.png"]);
    expect(openerCommand("win32", "C:\\t\\a.png")).toEqual(["explorer.exe", "C:\\t\\a.png"]);
    expect(openerCommand("aix", "/t/a.png")).toBeNull();
  });
});

describe("writing", () => {
  it("writes the image to a private temp dir", async () => {
    const plan = planOpen(read({ content: IMAGES.webpLossy }));
    if (plan.kind !== "view") throw new Error("expected view");
    const file = await writeTempImage(plan);
    cleanup.push(dirname(file));
    expect(basename(file)).toBe("shot.webp");
    expect(readFileSync(file).equals(Buffer.from(IMAGES.webpLossy, "base64"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(dirname(file)).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("saves a copy, replacing a file only when forced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeoid-open-test-"));
    cleanup.push(dir);
    const dest = join(dir, "copy.txt");
    writeFileSync(dest, "old");
    await expect(saveBytes(dest, Buffer.from("new"), false)).rejects.toMatchObject({ code: "EEXIST" });
    await saveBytes(dest, resultBytes({ content: "new", encoding: "utf-8" }), true);
    expect(readFileSync(dest, "utf8")).toBe("new");
  });
});
