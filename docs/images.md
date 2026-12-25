# Images

Codeoid shows the images a session works with: files in its folder, and the
screenshots and pictures its agent's tools return. You can see them in the web
UI, or open them from a terminal with `codeoid open`.

## In the file viewer

Click a PNG, JPEG, GIF, WebP or SVG file in the Files tree. It opens as an
image, not as text:

- **fit** (the default) scales it down to fit the pane. **1:1** shows it at its
  real pixel size, and **−** and **+** zoom out and in. Double-click switches
  between fit and 1:1.
- The toolbar shows the image's size in pixels and the current zoom.
- A checkerboard behind the image shows where it is transparent.
- Images up to 10 MiB are shown. A larger one says it is too large. Use
  `codeoid open` to save it instead.

The type is judged from the file's bytes, not its name. A `.png` that holds
text opens as text, and an image with no extension still opens as an image.

**SVG files are shown only as images.** An agent can write an SVG with a
script in it. Codeoid draws SVGs through an image element, where the browser
runs no script and loads nothing from the network, so such a script never runs
in the Codeoid page. **source** shows the SVG's markup as plain text.

## In the transcript

When a tool returns an image, the image appears under the tool's output as a
thumbnail. Examples are a browser screenshot from an MCP server, or an image
file the agent read. Click the thumbnail to see it full size, with the same
zoom controls. Esc closes it.

This works on every backend whose tool results carry images: Claude, Codex
(MCP tools), opencode, pi, the Gemini CLI, Qwen Code, and the MCP tools that
codeoid runs itself for the OpenAI, Gemini and llama.cpp backends.

To keep the transcript and the scrollback a reasonable size, these limits
apply:

- Each tool call keeps at most 4 images.
- Each image can be at most 2 MiB.
- All of a call's images together can be at most 4 MiB.

The card says how many images it left out. Only PNG, JPEG, GIF and WebP
images are kept, and their type is checked from their bytes.

Images are not shown when codeoid withholds the tool's output, for example
when a command printed credentials, or when a `tool_result` hook rewrote the
output. Codeoid can remove a secret from text, but it can't remove one from an
image.

Images are kept with the session's transcript, so they come back after you
reload the page or restart the daemon. They are not added to the conversation
history that codeoid gives a backend when you fork a session, switch backends
or go back a turn, and they are not stored in memory.

The terminal UI can't draw images, so it shows one line in their place, for
example `2 images: PNG 1280×720, JPEG 640×480`.

## From a terminal: `codeoid open`

```bash
codeoid open <session> <file>                  # show an image in your system's image viewer
codeoid open <session> <file> --output <path>  # save a copy of any file (--force replaces an existing file)
codeoid open <session> <file> --stdout         # write the file's bytes to stdout
```

The file is read through the daemon, from the session's folder, so this also
works with a daemon on another machine. The same rules apply as in the web UI:
paths outside the session's folder and credential folders are refused.

Without `--output` or `--stdout`, only PNG, JPEG, GIF and WebP images are
opened, judged from their bytes. Codeoid writes the image to a new private
temp folder, under a name it makes from the image's type, and opens it with
`open` on macOS, `xdg-open` on Linux or Explorer on Windows. Anything else is
refused, because the system picks the program from the file name, and the
agent chose that name. An SVG is refused too, since it usually opens in a
browser, where its scripts would run. Use `--output` to save a copy of such a
file.

Codeoid doesn't delete the temp copy, because the viewer may still have it
open.

The daemon sends a file that has no NUL bytes as text. If such a file isn't
valid UTF-8, its copy has replacement characters where its other bytes were,
and `codeoid open` warns you when that happens. Images always arrive exactly
as they are on disk.
