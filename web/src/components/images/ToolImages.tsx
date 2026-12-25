/**
 * The images a tool returned (a screenshot, an image file it read), shown
 * under its output as thumbnails; a click opens the full view. The daemon
 * already checked them (tool-images.ts), and each is checked again here from
 * its bytes before it becomes an `<img>`: one that doesn't sniff as the
 * raster type it says is skipped, whatever produced it.
 */

import { Component, For, Show, createMemo } from "solid-js";

import { drawableSize, rasterDataUrl } from "@highflame/codeoid-core";
import type { ToolImage } from "../../protocol/types";
import { openImageLightbox } from "./ImageLightbox";

const ToolImages: Component<{ images?: ToolImage[]; omitted?: number; toolName: string }> = (props) => {
  // Checked once per image list, not on every render.
  const shown = createMemo(() =>
    (props.images ?? []).flatMap((img, i) => {
      const src = drawableSize(img.width, img.height) ? rasterDataUrl(img.data, img.mediaType) : null;
      return src ? [{ src, img, alt: `${props.toolName} image ${i + 1}` }] : [];
    }),
  );
  // Left out by the daemon, plus any this check refused.
  const omitted = () => (props.omitted ?? 0) + (props.images?.length ?? 0) - shown().length;
  return (
    <Show when={shown().length > 0 || omitted() > 0}>
      <div class="flex flex-wrap items-end gap-2" data-testid="tool-images">
        <For each={shown()}>
          {(s) => (
            <button
              type="button"
              class="group relative overflow-hidden rounded border border-border bg-bg hover:border-accent"
              title={s.img.width && s.img.height ? `${s.img.width} × ${s.img.height} px — click to enlarge` : "Click to enlarge"}
              onClick={() =>
                openImageLightbox({
                  src: s.src,
                  alt: s.alt,
                  ...(s.img.width ? { width: s.img.width } : {}),
                  ...(s.img.height ? { height: s.img.height } : {}),
                })
              }
            >
              <img src={s.src} alt={s.alt} loading="lazy" class="image-checker block max-h-48 max-w-[min(100%,24rem)] object-contain" />
              <Show when={s.img.width && s.img.height}>
                <span class="absolute bottom-0 right-0 rounded-tl bg-black/60 px-1 font-mono text-[10px] text-white/80 opacity-0 group-hover:opacity-100">
                  {s.img.width}×{s.img.height}
                </span>
              </Show>
            </button>
          )}
        </For>
        <Show when={omitted() > 0}>
          <span class="text-[11px] text-fg-faint">
            {omitted()} more {omitted() === 1 ? "image" : "images"} not shown (too large or not a PNG, JPEG, GIF or WebP)
          </span>
        </Show>
      </div>
    </Show>
  );
};

export default ToolImages;
