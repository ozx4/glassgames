# Asset manifest: `glassgames/assets@1`

This is the format a game's art exporter prints so GlassGames can show its sprites, animations and scenes. It is
checked by `validateManifest` in `src/manifest.ts`. Anything that passes is accepted; anything else is refused with
a message that names the first problem. An exporter in any language or engine can target it.

The JSON Schema is [schemas/assets-1.schema.json](schemas/assets-1.schema.json). The schema covers the shape. A few
rules need code, so they are listed under "Rules the schema can't state" below. When the two disagree, the validator
wins.

## How a source delivers it

A source in `hub.json` is a game repo plus a command. The command prints one manifest as JSON on stdout and exits 0.
`{repo}` in the command becomes the repo's path. GlassGames runs it once per state of the repo (its commit, plus a
fingerprint of any uncommitted change) and caches the result.

The command is code from the game's repo, so it runs with a bare environment, a deadline and an output cap (see
[SECURITY.md](../../SECURITY.md)). The manifest is checked before anyone's terminal or browser unpacks it.

## Shape

```jsonc
{
  "format": "glassgames/assets@1",
  "name": "My game",
  "clear": 255,                  // palette index that means transparent; default 255
  "palette": ["#07080d", "..."], // 1 to 255 colors, "#rrggbb"
  "paletteNames": ["ink", "..."],// optional; one per color
  "groups": [{
    "id": "hero", "name": "Hero",
    "variants": ["blue", "red"], // 1 to 16; for example team colors
    "source": "src/art/hero.ts", // optional: the repo file that draws this set
    "anims": [{
      "id": "run", "name": "run", "secs": 0.07, "loop": true,
      "frames": [                // one list of frames per variant, in order
        [ { "w": 27, "h": 41, "ax": 10, "ay": 39, "px": "<base64 raw deflate>" } ],
        [ { "w": 27, "h": 41, "ax": 10, "ay": 39, "px": "<base64 raw deflate>" } ]
      ]
    }]
  }],
  "scenes": [{
    "id": "intro", "name": "Intro", "w": 256, "h": 144, "fps": 20,
    "frames": 260, "loopFrom": 220,
    "delta": "xor",
    "pixels": "<base64 raw deflate>",
    "source": "src/art/intro.ts",
    "markers": [{ "frame": 40, "label": "the door opens" }]
  }]
}
```

Unknown extra properties are ignored.

## Fields

Top level:

| Field | Type | Rule |
|---|---|---|
| `format` | string | Exactly `glassgames/assets@1`. |
| `name` | text | The manifest's name. |
| `clear` | integer 0-255 | Optional, default 255. Must be at least the palette's length (it can't be one of the palette's colors). |
| `palette` | list of strings | 1 to 255 entries, each `#rrggbb` (hex digits in either case). |
| `paletteNames` | list of text | Optional. If present, exactly as many as `palette`; each at most 64 characters. |
| `groups` | list | 0 to 64 groups. Required (may be empty). |
| `scenes` | list | 0 to 32 scenes. Required (may be empty). |

Group:

| Field | Type | Rule |
|---|---|---|
| `id` | id | Unique among groups. Not `scene`. |
| `name` | text | |
| `variants` | list of text | 1 to 16 names, each at most 64 characters. |
| `anims` | list | 1 to 512 animations. |
| `source` | repo path | Optional. |

Animation:

| Field | Type | Rule |
|---|---|---|
| `id` | id | Unique within its group. |
| `name` | text | |
| `secs` | number | Seconds per frame, 0.001 to 60. |
| `loop` | boolean | Whether it loops in the game. |
| `frames` | list of lists | Exactly one list per variant, in the group's `variants` order. Each list has 1 to 1024 frames. |

Frame:

| Field | Type | Rule |
|---|---|---|
| `w`, `h` | integer | 1 to 4096. |
| `ax`, `ay` | integer | The anchor: the point that stands on the ground, in pixels from the frame's top left. -4096 to 8192. |
| `px` | string | The picture: see "Packed pictures". |

Scene:

| Field | Type | Rule |
|---|---|---|
| `id` | id | Unique among scenes (scene ids and group ids are separate lists). |
| `name` | text | |
| `w`, `h` | integer | 1 to 4096. |
| `fps` | integer | 1 to 240. |
| `frames` | integer | 1 to 100000. |
| `loopFrom` | integer | Optional. 0 to `frames` - 1. Where playback goes back to after the last frame. Default 0. |
| `delta` | string | Exactly `xor`. |
| `pixels` | string | The scene's frames: see "Packed pictures". |
| `source` | repo path | Optional. |
| `markers` | list | Optional. 0 to 64 named moments. |

Marker: `frame` is an integer from 0 to the scene's `frames` - 1; `label` is text of at most 80 characters.

Types used above:

- **text**: a string of at most 120 UTF-16 code units (JavaScript's string length), unless a smaller limit is given.
  It must contain no control characters, no invisible formatting characters, no line or paragraph separators and no
  lone surrogates (Unicode categories Cc, Cf, Zl, Zp, Cs). This keeps terminal escape sequences and hidden text out
  of terminals, browsers and agents' context.
- **id**: text of at most 64 characters made only of ASCII letters, digits, `_` and `-`.
- **repo path**: a string of at most 200 characters that starts with an ASCII letter, digit or `_`, contains only
  ASCII letters, digits, `_`, `.`, `/` and `-`, and has no `..` segment. It names a file inside the game's repo, so
  the studio's code browser can open it. It is never read as an absolute path.

## Packed pictures

A frame's `px` is the base64 of the raw deflate (RFC 1951; no zlib or gzip header, so Node's `deflateRawSync`,
Python's `zlib.compressobj(wbits=-15)`) of exactly `w * h` bytes. Each byte is a palette index. Rows go top to
bottom, pixels left to right: the byte for column x, row y is at index `y * w + x`.

A viewer refuses a picture that unpacks to more or fewer bytes than stated. Every byte must be a valid palette index
(0 up to the palette's length minus 1) or the `clear` index; any other value is an error.

A scene's `pixels` is the base64 of the raw deflate of exactly `w * h * frames` bytes: frame 0's `w * h` bytes, then
frame 1's, and so on. Each frame is stored XOR the frame before it; frame 0 is XOR all zeros. To decode, keep the
previous frame and XOR each stored byte into it. Scene bytes are not checked against the palette (they are deltas);
players map every decoded byte through a 256-entry color table, so a value outside the palette draws as nothing.

## Rules the schema can't state

The validator checks these in code:

- `clear` is not less than the palette's length.
- `paletteNames`, when present, has exactly the palette's length.
- Group ids are unique; animation ids are unique within a group; scene ids are unique.
- Each animation has exactly as many frame lists as its group has variants.
- Every `px` and `pixels` unpacks to exactly the stated size (and never more than that size plus one byte is
  inflated, so a small file can't expand into a huge one).
- Every pixel of every group frame is a palette index or the `clear` index.
- A `source` or scene `source` has no `..` segment.
- The whole manifest has at most 20,000 group frames.
- The pictures' total size stays within 64 MiB (67,108,864 pixels): the sum of every group frame's `w * h` plus every
  scene's `w * h * frames`.
- Longest allowed `px` text is 67,108,864 characters; longest `pixels` text is 268,435,456 characters.

## Versioning

`@1` is the version. A change that could make an old manifest invalid, or that an old viewer would misread, gets a
new version number (`@2`). Added optional fields can come within `@1`; viewers ignore fields they don't know.
