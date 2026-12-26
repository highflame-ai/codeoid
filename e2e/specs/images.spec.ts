import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createSessionInUi, expect, messages, openUi, send, setMode, test, waitIdle } from "../harness";

const SHOT = readFileSync(join(import.meta.dirname, "..", "fixtures", "screenshot.png"));
const EVIL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>window.__svgRan = true</script><circle cx="32" cy="32" r="28" fill="#38bdf8"/></svg>';

test("an image in the workdir opens as an image, zooms, and an SVG never runs its script", async ({ page, codeoid }) => {
  writeFileSync(join(codeoid.workdir, "screenshot.png"), SHOT);
  writeFileSync(join(codeoid.workdir, "icon.svg"), EVIL_SVG);
  await openUi(page, codeoid);
  await createSessionInUi(page, "images", codeoid.workdir);

  await page.getByRole("button", { name: /screenshot\.png/ }).click();
  const pane = page.getByRole("complementary").filter({ has: page.getByTitle("Close (Esc)") });
  const img = pane.getByRole("img", { name: "screenshot.png" });
  await expect(img).toBeVisible();
  await expect(pane.getByTestId("image-size")).toHaveText("1280 × 720 px");
  // Fit: the whole image inside the pane, no wider than it.
  const fit = await img.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const box = el.parentElement!.getBoundingClientRect();
    return { w: r.width, h: r.height, boxW: box.width, natural: (el as unknown as { naturalWidth: number }).naturalWidth };
  });
  expect(fit.natural).toBe(1280);
  expect(fit.w).toBeLessThanOrEqual(fit.boxW + 0.5);
  expect(Math.abs(fit.w / fit.h - 1280 / 720)).toBeLessThan(0.02);
  // The zoom shown is what is drawn, at more than one window size.
  for (const size of [{ width: 1920, height: 1080 }, { width: 1280, height: 300 }]) {
    await page.setViewportSize(size);
    await expect(async () => {
      const drawn = await img.evaluate((el) => el.getBoundingClientRect().width);
      expect(await pane.getByTestId("image-zoom").textContent()).toBe(`${Math.round((drawn / 1280) * 100)}%`);
    }).toPass();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await pane.getByRole("button", { name: "1:1" }).click();
  await expect(pane.getByTestId("image-zoom")).toHaveText("100%");
  expect(await img.evaluate((el) => el.getBoundingClientRect().width)).toBeCloseTo(1280, 0);
  await pane.getByRole("button", { name: "Zoom in" }).click();
  await expect(pane.getByTestId("image-zoom")).toHaveText("150%");

  await page.getByRole("button", { name: /icon\.svg/ }).click();
  const svg = pane.getByRole("img", { name: "icon.svg" });
  await expect(svg).toBeVisible();
  expect(await svg.getAttribute("src")).toMatch(/^data:image\/svg\+xml;base64,/);
  expect(await page.evaluate(() => (globalThis as { __svgRan?: boolean }).__svgRan)).toBeUndefined();
  expect(await page.locator("aside script, aside svg circle").count()).toBe(0);
  await pane.getByRole("button", { name: "source" }).click();
  await expect(pane).toContainText("window.__svgRan = true");
  expect(await page.evaluate(() => (globalThis as { __svgRan?: boolean }).__svgRan)).toBeUndefined();
});

test("a screenshot a tool returned shows on its card and opens full size", async ({ page, codeoid }) => {
  codeoid.setScript([
    {
      match: "^look",
      steps: [
        {
          tool: "mcp__browser__screenshot",
          input: {},
          output: "Captured the page.",
          content: [
            { type: "text", text: "Captured the page." },
            { type: "image", data: SHOT.toString("base64"), mimeType: "image/png" },
          ],
        },
        { text: "Here it is." },
      ],
    },
  ]);
  await openUi(page, codeoid);
  await createSessionInUi(page, "shots", codeoid.workdir);
  await setMode(page, "autonomous");
  await send(page, "look");
  await expect(messages(page).filter({ hasText: "Here it is." })).toHaveCount(1);
  await waitIdle(page);

  const card = messages(page).filter({ hasText: "mcp__browser__screenshot" });
  const thumb = card.getByRole("img", { name: /mcp__browser__screenshot image 1/ });
  await expect(thumb).toBeVisible();
  const box = await thumb.boundingBox();
  expect(box!.height).toBeLessThanOrEqual(192.5); // max-h-48
  expect(box!.width).toBeGreaterThan(50);

  await card.getByTitle(/1280 × 720 px/).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("img")).toBeVisible();
  await expect(dialog.getByTestId("image-size")).toHaveText("1280 × 720 px");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  // Esc closed the overlay only: the session was idle and stays so.
  await waitIdle(page);

  // After a reload, the screenshot is replayed from the scrollback.
  await page.reload();
  await expect(page.getByRole("img", { name: /mcp__browser__screenshot image 1/ })).toBeVisible();
});

test("codeoid open saves an image or any file, and won't hand an SVG to the system's viewer", async ({ codeoid }) => {
  writeFileSync(join(codeoid.workdir, "screenshot.png"), SHOT);
  writeFileSync(join(codeoid.workdir, "icon.svg"), EVIL_SVG);
  await codeoid.cliOk("new", "files", codeoid.workdir);

  const dest = join(codeoid.root, "copy.png");
  expect(await codeoid.cliOk("open", "files", "screenshot.png", "--output", dest)).toContain("Saved screenshot.png");
  expect(readFileSync(dest).equals(SHOT)).toBe(true);
  // An existing file is kept unless --force.
  const again = await codeoid.cli("open", "files", "screenshot.png", "--output", dest);
  expect(again.code).toBe(1);
  expect(again.output).toContain("already exists");

  const svg = await codeoid.cli("open", "files", "icon.svg");
  expect(svg.code).toBe(1);
  expect(svg.output).toContain("is an SVG");
  const svgCopy = join(codeoid.root, "icon-copy.svg");
  await codeoid.cliOk("open", "files", "icon.svg", "--output", svgCopy);
  expect(readFileSync(svgCopy, "utf8")).toBe(EVIL_SVG);

  // Outside the workdir is refused by the daemon, as for the web UI.
  const outside = await codeoid.cli("open", "files", "../../etc/passwd", "--output", join(codeoid.root, "x"));
  expect(outside.code).toBe(1);
  expect(outside.output).toMatch(/escapes session workdir|no such path/);
});
