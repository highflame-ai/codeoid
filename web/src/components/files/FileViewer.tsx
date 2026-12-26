/**
 * Right-pane file viewer. Read-only. Renders shiki-highlighted source
 * for text files and images (PNG, JPEG, GIF, WebP, SVG) as images with
 * zoom; other binary files surface their size + a "binary preview not
 * available" message. The pane animates in (via the parent grid
 * `grid-template-columns` track transition) when `openedFile()` is non-null.
 *
 * An SVG is shown only through `<img>` (ImageViewer): an agent can write
 * one with a `<script>` in it, and as an image nothing in it runs.
 */

import { Component, Show, createEffect, createMemo, createResource, createSignal, on } from "solid-js";

import { drawableSize, rasterDataUrl, svgDataUrl } from "@highflame/codeoid-core";

import { closeFile, openedFile } from "../../state/files";
import { formatBytes, formatTokens } from "../../lib/format";
import { SHIKI_THEME, ensureLang } from "../../lib/shiki";
import ImageViewer from "../images/ImageViewer";

const FileViewer: Component = () => {
  return (
    <Show when={openedFile()}>
      {(file) => (
        <div class="flex h-full flex-col">
          <header class="flex items-center gap-2 border-b border-border bg-bg-elev px-3 py-2 text-[11px]">
            <span class="font-mono text-fg" title={file().path}>
              {file().path}
            </span>
            <Show when={file().language}>
              <span class="rounded border border-border px-1 py-0.5 text-[10px] uppercase tracking-wider text-fg-faint">
                {file().language}
              </span>
            </Show>
            <Show when={file().truncated}>
              <span class="rounded border border-warn/50 px-1 py-0.5 text-[10px] uppercase tracking-wider text-warn">
                truncated
              </span>
            </Show>
            <span class="ml-auto font-mono text-[10px] text-fg-faint">
              <Show when={file().mimeType} fallback={<>{file().size} bytes ≈ {formatTokens(Math.round(file().size / 4))} toks</>}>
                {formatBytes(file().size)}
              </Show>
            </span>
            <button
              type="button"
              onClick={closeFile}
              class="text-fg-faint hover:text-fg"
              title="Close (Esc)"
            >
              ✕
            </button>
          </header>
          <Show
            when={!file().loading}
            fallback={
              <div class="flex flex-1 items-center justify-center text-xs text-fg-faint">
                loading…
              </div>
            }
          >
            <Show when={file().error} fallback={<Body />}>
              <div class="flex flex-1 items-center justify-center px-4 text-sm text-danger">
                {file().error}
              </div>
            </Show>
          </Show>
        </div>
      )}
    </Show>
  );
};

/**
 * How the open file is shown: as an image (its `data:` URL, built from bytes
 * checked here again), as an image too large to show whole, or as text.
 */
type View =
  | { kind: "image"; src: string; svg: boolean }
  | { kind: "too-large" }
  | { kind: "text" }
  | { kind: "binary" };

function viewOf(f: NonNullable<ReturnType<typeof openedFile>>): View {
  if (f.mimeType && f.truncated) return { kind: "too-large" };
  // A raster image is drawn only at a size a browser can decode safely (the
  // daemon reads it from the header); a few MiB can declare gigapixels.
  if (f.mimeType && f.mimeType !== "image/svg+xml" && !drawableSize(f.width, f.height)) {
    return f.width && f.height ? { kind: "too-large" } : { kind: "binary" };
  }
  if (f.mimeType === "image/svg+xml" && f.encoding === "utf-8" && f.content !== null) {
    return { kind: "image", src: svgDataUrl(f.content), svg: true };
  }
  if (f.mimeType && f.mimeType !== "image/svg+xml" && f.encoding === "base64" && f.content !== null) {
    const src = rasterDataUrl(f.content, f.mimeType);
    if (src) return { kind: "image", src, svg: false };
  }
  return f.encoding === "base64" ? { kind: "binary" } : { kind: "text" };
}

const Body: Component = () => {
  const file = openedFile;
  const view = createMemo(() => {
    const f = file();
    return f ? viewOf(f) : ({ kind: "text" } as View);
  });
  // An SVG can be read as source too (highlighted text — never markup).
  const [svgSource, setSvgSource] = createSignal(false);
  // Each file opens as an image again.
  createEffect(on(() => file()?.path, () => setSvgSource(false), { defer: true }));
  const showText = () => view().kind === "text" || (view().kind === "image" && (view() as { svg: boolean }).svg && svgSource());
  const [highlighted] = createResource(
    () => {
      const f = file();
      return f && showText() && f.encoding === "utf-8" && f.content !== null
        ? { content: f.content, language: f.language }
        : null;
    },
    async (input) => {
      if (!input) return null;
      try {
        const requested = input.language ?? "text";
        const hl = await ensureLang(requested);
        const lang = hl.getLoadedLanguages().includes(requested as never)
          ? requested
          : "text";
        return hl.codeToHtml(input.content, {
          lang,
          theme: SHIKI_THEME,
        });
      } catch (err) {
        console.warn("[codeoid] shiki failed; falling back to plain text", err);
        return null;
      }
    },
  );

  const sourceToggle = () => (
    <button
      type="button"
      class="rounded border border-border px-1.5 py-0.5 text-fg-muted hover:bg-bg"
      onClick={() => setSvgSource(!svgSource())}
      title={svgSource() ? "Show the SVG as an image" : "Show the SVG's source"}
    >
      {svgSource() ? "image" : "source"}
    </button>
  );

  return (
    <div class="flex min-h-0 flex-1 flex-col overflow-auto">
      <Show when={view().kind === "image" && !showText() ? (view() as Extract<View, { kind: "image" }>) : null}>
        {(v) => (
          <ImageViewer
            src={v().src}
            alt={file()?.path ?? "image"}
            {...(file()?.width ? { width: file()!.width! } : {})}
            {...(file()?.height ? { height: file()!.height! } : {})}
            {...(v().svg ? { extra: sourceToggle() } : {})}
          />
        )}
      </Show>
      <Show when={view().kind === "too-large"}>
        <div class="flex h-full flex-col items-center justify-center gap-1 px-4 py-6 text-center text-fg-muted">
          <p class="text-sm">
            Image too large to preview ({formatBytes(file()?.size ?? 0)}
            <Show when={file()?.width && file()?.height}>, {file()!.width} × {file()!.height} px</Show>).
          </p>
          <p class="text-xs text-fg-faint">
            The viewer shows images up to 10 MiB and 50 megapixels. Open it with <code>codeoid open</code>.
          </p>
        </div>
      </Show>
      <Show when={view().kind === "binary"}>
        <BinaryPreview />
      </Show>
      <Show when={showText()}>
        <Show when={view().kind === "image"}>
          <div class="flex items-center border-b border-border bg-bg-elev px-3 py-1 text-[11px]">
            <span class="ml-auto">{sourceToggle()}</span>
          </div>
        </Show>
        <Show
          when={highlighted()}
          fallback={
            <pre class="m-0 whitespace-pre-wrap break-words p-3 font-mono text-[12px] text-fg">
              {file()?.content}
            </pre>
          }
        >
          {/* eslint-disable-next-line solid/no-innerhtml -- shiki-highlighted HTML (code is escaped by shiki) */}
          <div class="shiki-out p-3 font-mono text-[12px] [&_pre]:!bg-transparent [&_pre]:!m-0" innerHTML={highlighted() ?? ""} />
        </Show>
      </Show>
    </div>
  );
};

const BinaryPreview: Component = () => (
  <div class="flex h-full flex-col items-center justify-center gap-1 px-4 py-6 text-center text-fg-muted">
    <p class="text-sm">Binary file — preview not available.</p>
    <p class="text-xs text-fg-faint">
      Save a copy with <code>codeoid open &lt;session&gt; &lt;file&gt; --output &lt;path&gt;</code>.
    </p>
  </div>
);

export default FileViewer;
