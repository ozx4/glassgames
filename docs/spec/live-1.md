# Live stream: `glassgames/live@1`

This is what a running game's dev build sends so people and agents can watch it from a terminal, frame by frame,
with the game's own pixels and a little of its state. It is read by `parseLive` and `LiveScreen` in
`src/live/protocol.ts`. A game written in any engine can serve it.

The JSON Schema for one message is [schemas/live-1.schema.json](schemas/live-1.schema.json). The rules below that
the schema can't state are in "Rules the schema can't state".

## Transport

- The game listens on a TCP port on `127.0.0.1`. It never listens on the network.
- Each viewer that connects gets the stream. The messages are newline-delimited JSON: one message per line.
- A line may be at most 16,777,216 (16 << 20) characters. A longer line is refused.
- The studio's Live tab and `ggd live HOST:PORT` connect. The default address is `127.0.0.1:7777`.
- In a shared studio, a viewer may only connect to the addresses in `hub.json` under `shared.live`.

## Messages

Hello, first on every connection:

```json
{"type":"hello","format":"glassgames/live@1","name":"My game","w":256,"h":144,"fps":60,"palette":["#07080d","#fafafa"],"clear":255}
```

Frame:

```json
{"type":"frame","tick":1200,"px":"<base64 raw deflate>","state":{"seed":42,"players":2}}
```

Event:

```json
{"type":"event","tick":1201,"text":"player 2 joined"}
```

## Fields

Hello:

| Field | Type | Rule |
|---|---|---|
| `type` | string | `hello`. |
| `format` | string | Exactly `glassgames/live@1`. |
| `name` | string | The game's name. A viewer cuts it to 80 characters and replaces control characters with spaces. |
| `w`, `h` | integer | 1 to 4096. |
| `fps` | integer | 1 to 240. |
| `palette` | list of strings | 1 to 255 colors, each `#rrggbb`. |
| `clear` | integer | Optional. The palette index drawn as transparent. A viewer uses 255 when it is missing or not an integer. |

Frame:

| Field | Type | Rule |
|---|---|---|
| `type` | string | `frame`. |
| `tick` | integer | The game's tick count. |
| `px` | string | Base64 of the raw deflate (no zlib or gzip header) of exactly `w * h` bytes: palette indices, each XOR the same pixel of the previous frame. Row by row from the top left. |
| `state` | object | Optional. Small flat JSON the game chooses (seed, players, positions). Viewers show it as is, with the limits below. |

Event:

| Field | Type | Rule |
|---|---|---|
| `type` | string | `event`. |
| `tick` | integer | |
| `text` | string | A viewer cuts it to 300 characters. |

## Behavior

- The first frame after a hello is XOR all zeros, so it is the whole picture.
- A new hello (a resize, a new palette) starts over: the viewer clears its picture and the next frame is XOR zeros
  again.
- A frame before any hello is an error.
- A frame whose `px` unpacks to a size other than `w * h` is an error. A viewer never inflates more than `w * h` + 1
  bytes.
- A malformed hello, a frame without an integer `tick` and a string `px`, an event without an integer `tick` and a
  string `text`, a line that isn't JSON, or any other `type` is an error. A viewer drops the connection on an error.
- Viewers keep the last five events.

## Rules the schema can't state

- `state` is for people to read. A viewer keeps the first 16 keys only. Each key is cut to 32 characters and each
  string value to 80. A number or boolean is kept; any other value (an object, a list, null) is shown as its JSON text
  cut to 80 characters. In all of those, control and invisible formatting characters become spaces.
- Any `type` other than these three is an error, so don't send others within `@1`.
- `px` must unpack to exactly `w * h` bytes of the latest hello.

## Writing a sender

A sender keeps the previous frame, XORs each new frame against it byte by byte, raw-deflates the result (level 1 is
fine for speed) and base64-encodes it. `encodeFrame` in `src/live/protocol.ts` does exactly that.
