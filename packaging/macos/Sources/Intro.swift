import Foundation

// The startup animation's timing and physics, with no UI: the beats, the seeded burst and where everything is at time t.
// IntroView.swift draws what this says; packaging/macos/check-intro.sh checks it (this file compiles alone, with
// check-intro.swift). Everything here is data or a pure function of t, so a frame can be drawn for any t, a snapshot is
// the same on every launch, and another platform's port can take the beats, the sprite grids and the formulas as they are.
//
// The picture: the app's own icon (the silver tile with the hat over the prompt, the same object the Welcome step shows)
// fades in on the dark ground, catches one slow sweep of light, is tapped like a well-made button, and game pieces drift out
// from behind it in every direction; then the icon becomes Welcome's tile (or dissolves, over Manage) as the app settles in.
//
// Units are points, from the window's centre (x right, y down). Times are seconds from the first frame.

// MARK: - Easing

enum Ease {
    static func clamp(_ x: Double) -> Double { min(1, max(0, x)) }
    static func smooth(_ x: Double) -> Double { let u = clamp(x); return u * u * (3 - 2 * u) }
    static func inQuad(_ x: Double) -> Double { let u = clamp(x); return u * u }
    static func outQuad(_ x: Double) -> Double { let u = clamp(x); return 1 - (1 - u) * (1 - u) }
    static func outCubic(_ x: Double) -> Double { let u = clamp(x); return 1 - pow(1 - u, 3) }
    static func outQuint(_ x: Double) -> Double { let u = clamp(x); return 1 - pow(1 - u, 5) }
    static func inOutCubic(_ x: Double) -> Double { let u = clamp(x); return u < 0.5 ? 4 * u * u * u : 1 - pow(-2 * u + 2, 3) / 2 }
    static func inOutSine(_ x: Double) -> Double { 0.5 - 0.5 * cos(Double.pi * clamp(x)) }
    static func lerp(_ a: Double, _ b: Double, _ u: Double) -> Double { a + (b - a) * u }
}

// MARK: - The beats

/// The whole timeline as data. A port reads these numbers and nothing else to line its frames up.
struct IntroBeats: Equatable {
    /// The icon fades in (a long ease-out), settling from a touch smaller.
    var iconIn = 0.15
    var iconInEnd = 1.20
    /// One slow sweep of light across the silver.
    var sweepStart = 0.90
    var sweepEnd = 1.60
    /// The tap: pressed in over `tapDown`, then released with one small spring.
    var tap = 1.50
    var tapDown = 0.12
    /// The pieces leave, staggered over `stagger`, from the moment of release.
    var burst = 1.62
    var stagger = 0.22
    /// The transition: the icon lands (or dissolves) and the app fades up behind it; the app is fully there by `destEnd`.
    var transition = 3.40
    var destEnd = 4.40
    var transitionEnd = 4.60
    /// Everything is settled; nothing is left over.
    var total = 5.0
    /// If the first look at setup isn't done by the transition, the picture holds on this frame; the pieces go on floating.
    var holdAt = 3.40

    static let standard = IntroBeats()
}

/// Reduce Motion: no tap, burst or move: the icon fades in on the ground, then the app fades up through it.
struct IntroReducedBeats: Equatable {
    var markIn = 0.15
    var holdAt = 0.15
    var fadeEnd = 0.60
    var total = 0.60

    static let standard = IntroReducedBeats()

    func iconAlpha(_ t: Double) -> Double { Ease.smooth(t / markIn) * (1 - destinationAlpha(t)) }
    func destinationAlpha(_ t: Double) -> Double { Ease.smooth((t - holdAt) / (fadeEnd - holdAt)) }
}

// MARK: - The sprites (pixel art in code)

/// 8x8 to 12x12 grids, one character a cell: '.' is empty, the rest are keys into `IntroSprites.palette`.
struct IntroSprite: Equatable {
    var name: String
    var rows: [String]
    var width: Int { rows.map(\.count).max() ?? 0 }
    var height: Int { rows.count }
}

enum IntroSprites {
    /// The pixel pieces (the 2D half of the burst; the rest are rendered in 3D, see `IntroBurst.models`). One family: GlassGames' sage and silver, with gold and rose for warmth. Each hue has a base, a shade (lower right)
    /// and a light (upper left), so every sprite is lit the same way; no outlines.
    static let palette: [Character: UInt32] = [
        "s": 0xa9c8bc, "S": 0x6f9487, "e": 0xdcece5,         // sage: base, shade, light
        "w": 0xe3e5ec, "g": 0x9da3b3, "h": 0xffffff,         // silver
        "y": 0xf0c15c, "a": 0xb88a3a, "j": 0xfbe3a0,         // gold
        "r": 0xe58aa0, "R": 0xb3566f, "p": 0xf7bccb,         // rose
            ]

    static let all: [IntroSprite] = [
        IntroSprite(name: "heart", rows: [
            "..rr..rr..",
            ".pprrrrrrR",
            "pprrrrrrrR",
            "prrrrrrrrR",
            "rrrrrrrrrR",
            ".rrrrrrrR.",
            "..rrrrrR..",
            "...rrrR...",
            "....rR....",
        ]),
        IntroSprite(name: "star", rows: [
            "....yy....",
            "....yy....",
            "...yjyy...",
            "yyyyjyyyyy",
            ".yyyyyyyy.",
            "..yyyyyy..",
            "..yyyyyy..",
            ".yyyaayyy.",
            ".yyya.ayy.",
            ".yya....ay",
        ]),
        IntroSprite(name: "note", rows: [
            "....wwwwww",
            "....wggggw",
            "....wg...w",
            "....wg....",
            "....wg....",
            "....wg....",
            "..wwwg....",
            ".wwwwg....",
            ".wwwg.....",
            "..gg......",
        ]),
        IntroSprite(name: "block", rows: [
            "SSSSSSSSSS",
            "SeeeeSeeeS",
            "SessssSssS",
            "SessssSssS",
            "SSSSSSSSSS",
            "SeeeSeeeeS",
            "SsssSssssS",
            "SsssSssssS",
            "SSSSSSSSSS",
        ]),
    ]

    static func valid(_ s: IntroSprite) -> Bool {
        (8...12).contains(s.width) && (8...12).contains(s.height)
            && s.rows.allSatisfy { $0.count == s.width && $0.allSatisfy { $0 == "." || palette[$0] != nil } }
    }
}

// MARK: - The burst

/// SplitMix64: small, fast, the same sequence for the same seed on every machine and every launch.
struct IntroRNG {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    /// 0 up to (not including) 1.
    mutating func unit() -> Double { Double(next() >> 11) / Double(1 << 53) }
    mutating func range(_ lo: Double, _ hi: Double) -> Double { lo + (hi - lo) * unit() }
    mutating func int(_ n: Int) -> Int { Int(next() % UInt64(n)) }
}

struct IntroPiece: Equatable {
    /// Which item: an index into `IntroBurst.catalog` (the pixel sprites first, then the 3D models).
    var sprite: Int
    /// Radians from straight right, going round.
    var angle: Double
    /// How far it drifts out in all (points, before the window's `reach`).
    var distance: Double
    /// Radians a second, and the turn it starts with.
    var spin: Double
    var spin0: Double
    /// Scale of a cell (`IntroBurst.cell` points).
    var size: Double
    /// Seconds after the burst starts that this one leaves.
    var delay: Double
    var phase: Double
    /// The tumble of a 3D piece: where it starts (turns), and how fast it turns at first (turns a second).
    var tumble0 = 0.0
    var tumbleRate = 0.0
}

struct IntroPieceState: Equatable {
    /// The piece's place in `Intro.pieces`: the live 3D scene keeps one node for each.
    var id = 0
    var sprite: Int
    var position: IntroPoint
    var rotation: Double
    /// A pixel piece's cell, in points.
    var cell: Double
    /// A 3D piece's side, in points, how far round its tumble it is (0 up to 1, then round again), and the same as an angle
    /// that only grows (radians), for turning the live 3D object about its tilted axis.
    var side: Double
    var turn: Double
    var spin: Double
    var alpha: Double
}

struct IntroPoint: Equatable {
    var x: Double
    var y: Double
}

/// What a piece is: a pixel sprite (`IntroSprites.all[spriteIndex]`) or a 3D model, pre-rendered as a rotation sprite sheet
/// (assets/intro/NAME.png, rendered by render-intro-3d.swift; sheets.json says how many frames).
struct IntroItem: Equatable {
    var name: String
    var model: Bool
    var spriteIndex = 0
}

enum IntroBurst {
    static let models = ["coin", "gem", "potion", "sword", "key", "die", "controller", "chest", "shield", "crystal", "scroll"]
    /// Pixel sprites first, then models: a piece's `sprite` indexes this.
    static let catalog: [IntroItem] = IntroSprites.all.enumerated().map { IntroItem(name: $1.name, model: false, spriteIndex: $0) } + models.map { IntroItem(name: $0, model: true) }
    /// The fastest a 3D piece tumbles, in turns a second (at launch; it slows to about half): slow enough that a highlight
    /// takes a long time to cross an object.
    static let fastestTumble = 0.3
    /// A 3D piece's sheet frame is this many points on a side (the object fills about 85% of it).
    static let modelSide = 72.0
    /// Long, thin objects are drawn larger so they read as clearly as a coin: the factor on `modelSide`.
    static let modelBoost: [String: Double] = ["sword": 1.35, "scroll": 1.25, "key": 1.2, "controller": 1.1, "crystal": 1.05]
    static let seed: UInt64 = 0x474C_4153_5347_414D   // "GLASSGAM"
    static let count = 18
    /// A sprite cell in points: a 10 x 10 sprite is 45 to 60 points across.
    static let cell = 5.0
    /// Launch fast, then drag: the distance is `distance * (1 - exp(-t / drag))`, so the speed falls smoothly to a drift.
    static let drag = 0.35
    static let drift = 14.0
    /// Full opacity for this long after leaving, then a slow fade, gone at `life`.
    static let fullFor = 1.5
    static let life = 2.6

    /// The pieces, the same every time. They are spread evenly round the whole circle (a little jitter, a half-step offset
    /// so none lies straight up the icon's edge), alternating an inner and an outer ring so neighbours don't touch; the
    /// twelve sprites each appear once and the rest are drawn at random; the sprites are dealt out in a shuffled order.
    static func make(seed: UInt64 = IntroBurst.seed, count: Int = IntroBurst.count) -> [IntroPiece] {
        var rng = IntroRNG(seed: seed)
        var sprites = Array(0..<catalog.count)
        while sprites.count < count { sprites.append(IntroSprites.all.count + rng.int(models.count)) }   // the extras are 3D
        sprites = Array(sprites.prefix(count))
        for i in stride(from: sprites.count - 1, to: 0, by: -1) { sprites.swapAt(i, rng.int(i + 1)) }
        // no two neighbours alike, and the pixel pieces spread out among the models
        for _ in 0..<20 {
            var fixed = true
            for i in 0..<sprites.count where sprites[i] == sprites[(i + 1) % sprites.count] || (!catalog[sprites[i]].model && !catalog[sprites[(i + 1) % sprites.count]].model) {
                sprites.swapAt((i + 1) % sprites.count, rng.int(sprites.count)); fixed = false
            }
            if fixed { break }
        }
        let step = 2 * Double.pi / Double(count)
        let turn = rng.range(0, step)
        return (0..<count).map { i in
            let inner = i % 2 == 0
            return IntroPiece(
                sprite: sprites[i],
                angle: turn + step * Double(i) + rng.range(-0.12, 0.12),
                distance: inner ? rng.range(165, 215) : rng.range(255, 310),
                spin: (rng.unit() < 0.5 ? -1 : 1) * rng.range(0.25, 0.8),
                spin0: rng.range(-0.35, 0.35),
                size: rng.range(0.92, 1.2),
                delay: rng.range(0, 0.22),
                phase: rng.range(0, 2 * Double.pi),
                tumble0: rng.range(0, 1),
                tumbleRate: (rng.unit() < 0.5 ? -1 : 1) * rng.range(0.15, 0.3))
        }
    }

    /// Where a piece is at `t`, for a burst that starts at `start`. `idle` is the time the picture has been held (the
    /// pieces go on floating gently); `reach` scales the distances to the window (1 = a window 600 points across or more).
    static func state(_ p: IntroPiece, at t: Double, start: Double, idle: Double = 0, reach: Double = 1) -> IntroPieceState? {
        let tau = t - start - p.delay
        guard tau >= 0, tau <= life else { return nil }
        let d = p.distance * reach * (1 - exp(-tau / drag)) + drift * tau
        let bob = Ease.smooth(idle / 0.5) * 3.5
        let pos = IntroPoint(x: cos(p.angle) * d + sin(idle * 1.2 + p.phase) * bob, y: sin(p.angle) * d + cos(idle * 0.95 + p.phase * 1.3) * bob)
        let pop = 0.7 + 0.3 * Ease.outCubic(tau / 0.3)
        let model = catalog[p.sprite].model
        // A 3D piece tumbles fast as it leaves and slows to a steady turn; a flat one only turns a little in its plane.
        let turns = p.tumble0 + p.tumbleRate * (0.55 * tau + 0.45 * 0.5 * (1 - exp(-tau / 0.5)))
        return IntroPieceState(
            sprite: p.sprite, position: pos, rotation: (model ? 0.35 : 1) * (p.spin0 + p.spin * tau), cell: cell * p.size * pop,
            side: modelSide * (modelBoost[catalog[p.sprite].name] ?? 1) * p.size * pop, turn: turns - floor(turns), spin: turns * 2 * Double.pi,
            alpha: Ease.smooth(tau / 0.14) * (1 - Ease.smooth((tau - fullFor) / (life - fullFor))))
    }
}

// MARK: - The icon and the app

struct IntroRing: Equatable {
    var radius: Double
    var alpha: Double
}

struct IntroIconPose: Equatable {
    /// The tile's side, and its centre's offset from the window's centre, in points.
    var size: Double
    var dx = 0.0
    var dy = 0.0
    var alpha = 0.0
    /// The light sweep's progress, 0 to 1; nil when it isn't passing.
    var sweep: Double?
    /// A soft light behind the tile (0 to 1).
    var glow = 0.0
    /// The ring of light that goes out from the tile's edge at the tap, as a soft band.
    var ring: IntroRing?
}

struct IntroDestinationPose: Equatable {
    var alpha: Double
    var scale: Double
}

/// Where the icon goes at the end: Welcome's own tile (its centre's offset from the window's centre, and its side), or,
/// over Manage, nowhere (it dissolves).
struct IntroTarget: Equatable {
    var dx: Double
    var dy: Double
    var size: Double
    var tile: Bool

    static let none = IntroTarget(dx: 0, dy: 0, size: Intro.iconSize, tile: false)
}

struct IntroFrame {
    var icon: IntroIconPose
    var destination: IntroDestinationPose
    var pieces: [IntroPieceState]
}

struct Intro {
    var beats = IntroBeats.standard
    var target = IntroTarget.none
    var pieces = IntroBurst.make()

    /// The icon's side at rest on the stage.
    static let iconSize = 168.0

    // MARK: The icon

    func icon(at t: Double) -> IntroIconPose {
        let b = beats
        var size = Intro.iconSize
        var p = IntroIconPose(size: size)
        // In: a long ease-out, from a touch smaller.
        let into = (t - b.iconIn) / (b.iconInEnd - b.iconIn)
        p.alpha = Ease.outCubic(into)
        size *= Ease.lerp(0.96, 1, Ease.outQuint((t - b.iconIn) / (b.iconInEnd - b.iconIn + 0.3)))
        // The tap: pressed in with an ease-in, then one small spring.
        let s = t - b.tap
        if s >= 0 {
            if s < b.tapDown { size *= 1 - 0.07 * Ease.inQuad(s / b.tapDown) }
            else { let r = s - b.tapDown; size *= 1 - 0.07 * exp(-r * 9) * cos(r * 14) }
        }
        // The sweep of light, once, and the soft light behind the tile that the tap brightens.
        if t > b.sweepStart && t < b.sweepEnd { p.sweep = Ease.inOutSine((t - b.sweepStart) / (b.sweepEnd - b.sweepStart)) }
        p.glow = (0.12 + 0.5 * Ease.smooth(s < 0 ? 0 : 1) * exp(-max(0, s - b.tapDown) / 0.55)) * Ease.smooth(into)
        if s >= b.tapDown {
            let u = (s - b.tapDown) / 0.9
            if u < 1 { p.ring = IntroRing(radius: Intro.iconSize * 0.5 + 8 + 90 * Ease.outCubic(u), alpha: 0.55 * pow(1 - u, 1.6)) }
        }
        // The transition: onto Welcome's tile, exactly; or, over Manage, a gentle swell as it dissolves.
        let e = Ease.inOutCubic((t - b.transition) / (b.transitionEnd - b.transition))
        if target.tile {
            size = Ease.lerp(size, target.size, e)
            p.dx = target.dx * e; p.dy = target.dy * e
            p.glow *= 1 - e
        } else {
            size *= 1 + 0.06 * e
            p.alpha *= 1 - Ease.smooth((e - 0.1) / 0.8)
            p.glow *= 1 - Ease.smooth(e)
        }
        p.size = size
        return p
    }

    /// The app under the icon: dark until the transition, then it fades up and settles from a touch larger.
    func destination(at t: Double) -> IntroDestinationPose {
        let b = beats
        let u = (t - b.transition) / (b.destEnd - b.transition)
        let e = Ease.outCubic(u)
        return IntroDestinationPose(alpha: Ease.smooth(u * 1.15), scale: Ease.lerp(1.02, 1, e))
    }

    // MARK: Everything

    func frame(at t: Double, idle: Double = 0, reach: Double = 1) -> IntroFrame {
        let t = max(0, t)
        let live = pieces.enumerated().compactMap { i, p in IntroBurst.state(p, at: t, start: beats.burst, idle: idle, reach: reach).map { st -> IntroPieceState in var s = st; s.id = i; return s } }
        return IntroFrame(icon: icon(at: t), destination: destination(at: t), pieces: live)
    }

    /// How far out the pieces may go in a window of this size, so the outer ring stays inside it (1 = a wide window).
    static func reach(width: Double, height: Double) -> Double { min(1, max(0.6, (min(width, height) / 2 - 48) / 340)) }

    func finished(elapsed: Double, ready: Bool) -> Bool { ready && elapsed >= beats.total }
}

// MARK: - The clock

/// The animation's clock: it runs with real time, holds at `hold` while the first look at setup isn't done, and then goes
/// on from there (the time spent waiting is not counted), so the transition always plays in full after a slow status.
/// `idle` is how long it has been held, for the pieces' gentle float.
struct IntroClock {
    private var lost = 0.0
    private var holdBegan: Double?
    private var held = false
    private(set) var shown = 0.0
    private(set) var idle = 0.0

    mutating func time(elapsed e: Double, ready: Bool, hold: Double) -> Double {
        if !ready && e - lost >= hold {
            if !held { held = true; if holdBegan == nil { holdBegan = lost + hold } }
            shown = hold
            idle = e - (holdBegan ?? e)
            return hold
        }
        if held { lost = e - hold; held = false }
        shown = e - lost
        idle = holdBegan.map { max(0, e - $0) } ?? 0
        return shown
    }
}
