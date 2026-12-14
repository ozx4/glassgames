# The startup animation's 3D pieces, as sprite sheets

The Mac app builds these eleven objects live in SceneKit (`packaging/macos/Sources/IntroModels.swift`) and does not bundle
these sheets. They are kept for a port to a platform without that renderer.

Each `NAME.png` is one full tumble about a tilted vertical axis: 96 frames of 144 px (rendered at 2x for about 70 points),
12 across, row by row, transparent background; frame `i` is the object turned `i / 96` of a turn. `sheets.json` has the
counts.

For Windows, either:

- draw them: pick the frame from the piece's tumble angle and blend the two adjacent frames (a nearest-frame pick at 96
  frames steps at half the display rate when the piece turns slowly, and looks laggy), or
- render live with the platform's own 3D API from the geometry and materials in `IntroModels.swift` (satin metals, a soft
  studio environment, a soft knee on the brightest values); the timing and the motion are in `Intro.swift`, which is plain
  data and formulas.

`packaging/macos/render-intro-3d.sh` regenerates them.
