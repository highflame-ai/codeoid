/**
 * A zoomable image: fit to the pane (the default), actual pixels, or a zoom
 * step in between, with the image's pixel size and the zoom shown.
 *
 * Every image goes through an `<img>` with a `data:` URL built from bytes the
 * caller already checked (`rasterDataUrl` / `svgDataUrl`). That is what keeps
 * an SVG an agent wrote harmless: inside `<img>` its scripts don't run and it
 * loads nothing from the network. Never render one as markup, `<object>`,
 * `<embed>` or `<iframe>`, and never open its URL as a page.
 */

import { Component, Show, createEffect, createSignal, on, onCleanup } from "solid-js";

/** Zoom steps the +/− buttons walk through (1 = actual pixels). */
const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

export type ZoomMode = "fit" | number;

/** The next zoom step from `current` in a direction (+1 in, −1 out). */
export function nextZoom(current: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find((z) => z > current + 1e-6) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 1e-6) ?? ZOOM_STEPS[0]!;
}

const ImageViewer: Component<{
  src: string;
  alt: string;
  /** Pixel size the daemon read from the header, shown until the image loads. */
  width?: number;
  height?: number;
  /** Extra header items (e.g. a "source" toggle for an SVG). */
  extra?: import("solid-js").JSX.Element;
}> = (props) => {
  const [mode, setMode] = createSignal<ZoomMode>("fit");
  const [natural, setNatural] = createSignal<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = createSignal(false);
  // The scale "fit" lands on, measured from the rendered image, so +/− step
  // from what is on screen rather than jumping from 100%.
  const [fitScale, setFitScale] = createSignal(1);
  let img: HTMLImageElement | undefined;

  createEffect(
    on(
      () => props.src,
      () => {
        setMode("fit");
        setNatural(null);
        setFailed(false);
      },
    ),
  );

  const size = () => natural() ?? (props.width && props.height ? { w: props.width, h: props.height } : null);
  const scale = () => {
    const m = mode();
    return m === "fit" ? fitScale() : m;
  };
  const measureFit = () => {
    const n = natural();
    if (img && n && n.w > 0) setFitScale(img.clientWidth / n.w);
  };
  const zoom = (dir: 1 | -1) => {
    measureFit();
    setMode(nextZoom(scale(), dir));
  };
  // The pane or window resizing changes what "fit" scales to: keep the shown
  // zoom true to what is drawn.
  // Watches whichever <img> is mounted (a new one after a failed decode).
  const ro =
    typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver(() => {
          if (mode() === "fit") measureFit();
        });
  onCleanup(() => ro?.disconnect());
  const setImg = (el: HTMLImageElement) => {
    if (img) ro?.unobserve(img);
    img = el;
    ro?.observe(el);
  };

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex flex-wrap items-center gap-1 border-b border-border bg-bg-elev px-3 py-1 text-[11px]">
        <button
          type="button"
          class="rounded border border-border px-1.5 py-0.5 hover:bg-bg"
          classList={{ "bg-bg text-fg": mode() === "fit", "text-fg-muted": mode() !== "fit" }}
          onClick={() => setMode("fit")}
          title="Fit to pane"
        >
          fit
        </button>
        <button
          type="button"
          class="rounded border border-border px-1.5 py-0.5 hover:bg-bg"
          classList={{ "bg-bg text-fg": mode() === 1, "text-fg-muted": mode() !== 1 }}
          onClick={() => setMode(1)}
          title="Actual pixels"
        >
          1:1
        </button>
        <button type="button" class="rounded border border-border px-1.5 py-0.5 text-fg-muted hover:bg-bg" onClick={() => zoom(-1)} title="Zoom out" aria-label="Zoom out">
          −
        </button>
        <button type="button" class="rounded border border-border px-1.5 py-0.5 text-fg-muted hover:bg-bg" onClick={() => zoom(1)} title="Zoom in" aria-label="Zoom in">
          +
        </button>
        <span class="ml-1 font-mono text-fg-faint" data-testid="image-zoom">
          {Math.round(scale() * 100)}%
        </span>
        <Show when={size()}>
          {(s) => (
            <span class="font-mono text-fg-faint" data-testid="image-size">
              {s().w} × {s().h} px
            </span>
          )}
        </Show>
        <span class="ml-auto flex items-center gap-1">{props.extra}</span>
      </div>
      <Show
        when={!failed()}
        fallback={
          <div class="flex flex-1 items-center justify-center px-4 text-sm text-fg-muted">
            This image couldn't be decoded.
          </div>
        }
      >
        <div
          class="image-checker flex-1 overflow-auto"
          classList={{ "flex items-center justify-center": mode() === "fit" }}
          onDblClick={() => setMode(mode() === "fit" ? 1 : "fit")}
        >
          <img
            ref={setImg}
            src={props.src}
            alt={props.alt}
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              setNatural({ w: el.naturalWidth, h: el.naturalHeight });
              queueMicrotask(measureFit);
            }}
            onError={() => setFailed(true)}
            class="block select-none"
            classList={{ "max-h-full max-w-full object-contain": mode() === "fit", "m-auto": mode() !== "fit" }}
            style={
              mode() === "fit" || !size()
                ? { "image-rendering": "auto" }
                : {
                    width: `${size()!.w * (mode() as number)}px`,
                    height: `${size()!.h * (mode() as number)}px`,
                    "max-width": "none",
                    // Past 2× a pixel is a block: crisp edges let a user count them.
                    "image-rendering": (mode() as number) >= 2 ? "pixelated" : "auto",
                  }
            }
          />
        </div>
      </Show>
    </div>
  );
};

export default ImageViewer;
