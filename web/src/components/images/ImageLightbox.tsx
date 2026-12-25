/**
 * Full-window view of an image from the transcript (a tool's screenshot),
 * opened from its thumbnail. One at a time; Esc, the ✕ or a click on the
 * backdrop closes it. The root is `fixed inset-0`, which App's global Esc
 * handler reads as "an overlay owns Esc".
 */

import { Component, Show, createSignal, onCleanup, onMount } from "solid-js";

import ImageViewer from "./ImageViewer";

interface LightboxImage {
  /** A `data:` URL built from checked bytes (`rasterDataUrl`). */
  src: string;
  alt: string;
  width?: number;
  height?: number;
}

const [shown, setShown] = createSignal<LightboxImage | null>(null);

export function openImageLightbox(img: LightboxImage): void {
  setShown(img);
}

export function closeImageLightbox(): void {
  setShown(null);
}

const ImageLightbox: Component = () => {
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && shown()) {
      e.preventDefault();
      closeImageLightbox();
    }
  };
  onMount(() => window.addEventListener("keydown", onKey));
  onCleanup(() => window.removeEventListener("keydown", onKey));

  return (
    <Show when={shown()}>
      {(img) => (
        <div
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          role="dialog"
          aria-modal="true"
          aria-label={img().alt || "Image"}
          onClick={(e) => {
            if (e.target === e.currentTarget) closeImageLightbox();
          }}
        >
          <div class="flex h-full max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-border bg-bg-elev shadow-2xl">
            <ImageViewer
              src={img().src}
              alt={img().alt}
              {...(img().width ? { width: img().width } : {})}
              {...(img().height ? { height: img().height } : {})}
              extra={
                <button type="button" class="px-1 text-fg-faint hover:text-fg" onClick={closeImageLightbox} title="Close (Esc)" aria-label="Close">
                  ✕
                </button>
              }
            />
          </div>
        </div>
      )}
    </Show>
  );
};

export default ImageLightbox;
