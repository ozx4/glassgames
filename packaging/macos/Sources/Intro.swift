import Foundation

// The startup animation's timing and physics, with no UI: keyframes, the seeded burst and where everything is at time t.
// IntroView.swift draws what this says; packaging/macos/check-intro.sh checks it (this file compiles alone, with
// check-intro.swift). Everything here is data or a pure function of t, so a frame can be drawn for any t, a snapshot is
// the same on every launch, and another platform's port can take the beats, the sprite grids and the formulas as they are.
//
// Units: the mark's own canvas (assets/emblem/mark-sage.svg, viewBox 320 190 420 640), written as SVG units with y down.
// IntroView maps them to the window with one scale (points per unit) and the window's centre, so none of the maths below
// knows the window's size. Times are seconds from the first frame.

// MARK: - Easing

enum Ease {
    static func clamp(_ x: Double) -> Double { min(1, max(0, x)) }
    static func smooth(_ x: Double) -> Double { let u = clamp(x); return u * u * (3 - 2 * u) }
    static func outQuad(_ x: Double) -> Double { let u = clamp(x); return 1 - (1 - u) * (1 - u) }
    static func outCubic(_ x: Double) -> Double { let u = clamp(x); return 1 - pow(1 - u, 3) }
    static func inOutCubic(_ x: Double) -> Double { let u = clamp(x); return u < 0.5 ? 4 * u * u * u : 1 - pow(-2 * u + 2, 3) / 2 }
    static func outBack(_ x: Double) -> Double { let u = clamp(x), c = 1.70158; return 1 + (c + 1) * pow(u - 1, 3) + c * pow(u - 1, 2) }
    static func lerp(_ a: Double, _ b: Double, _ u: Double) -> Double { a + (b - a) * u }
}

struct IntroPoint: Equatable {
    var x: Double
    var y: Double
}

// MARK: - The beats

/// The whole timeline as data. A port reads these numbers and nothing else to line its frames up.
struct IntroBeats: Equatable {
    /// The prompt settles in, and its cursor blinks once.
    var settleEnd = 0.42
    var blinkOff = 0.33
    var blinkOn = 0.45
    /// The hat starts to fall, and the two taps.
    var hatEnter = 0.47
    var tap1 = 0.80
    var tap2 = 1.12
    /// The hat, lifted off, becomes the particle; it whirls to the target by whirlEnd.
    var particleStart = 1.30
    var whirlEnd = 1.88
    /// The Studio Manager (or Welcome) is revealed by a circle growing from the particle.
    var revealStart = 1.84
    var revealEnd = 2.42
    /// The particle winks out (or settles into the tile), and the animation is over.
    var winkEnd = 2.58
    var total = 2.6
    /// If the first look at setup isn't done by here, the picture holds on this frame (nothing moves, nothing spins up).
    var holdAt = 1.84
    /// The prompt leaves while the particle takes over.
    var promptFadeStart = 1.40
    var promptFadeEnd = 1.74

    static let standard = IntroBeats()
}

/// Reduce Motion: no bounce, flight or spin: the ground with the mark fades in, then the app fades up through it.
struct IntroReducedBeats: Equatable {
    var markIn = 0.16
    var holdAt = 0.20
    var fadeEnd = 0.55
    var total = 0.55

    static let standard = IntroReducedBeats()

    func markAlpha(_ t: Double) -> Double { Ease.smooth(t / markIn) }
    /// The cover (the plain ground, with the mark on it) over the app: 1 until holdAt, then gone by fadeEnd.
    func coverAlpha(_ t: Double) -> Double { 1 - Ease.smooth((t - holdAt) / (fadeEnd - holdAt)) }
}

// MARK: - The mark's geometry (svg units)

enum IntroArt {
    /// The mark's canvas.
    static let width = 420.0, height = 640.0, originX = 320.0, originY = 190.0
    /// Where the art (hat, prompt) is centred, so it sits in the middle of the window.
    static let center = IntroPoint(x: 512, y: 499)
    /// The hat's drawn bounds (with its dark outline): its centre is the pivot for spinning.
    static let hatCenter = IntroPoint(x: 512.2, y: 434.5)
    /// The hat's lowest edge above the prompt's chevron (x 433 to 501), the line that squashes when it taps.
    static let hatBottom = 625.0
    /// The chevron's top edge: the hat comes to rest this far above it, and a tap goes down to meet it.
    static let promptTop = 657.5
    static let promptBottom = 770.0
    static let promptCenter = IntroPoint(x: 511.7, y: 714)
    /// How far the hat goes below its place in the mark when it taps: the dark outline overlaps the chevron's top a little, as a press does.
    static let tapDepth = 38.0
}

// MARK: - The prompt (the terminal)

struct IntroTerminal: Equatable {
    /// 0 to 1: the whole prompt, as it fades in and, later, out.
    var alpha = 0.0
    /// Settle: a small scale and a rise as it comes in.
    var scale = 1.0
    var dy = 0.0
    /// Squash from a tap, about the prompt's foot (1 = none, below 1 = pressed).
    var pressY = 1.0
    var cursorAlpha = 1.0
    var cursorScale = 1.0
    /// The sage glow behind the prompt (0 to 1): a soft fill, no outline.
    var flash = 0.0
}

// MARK: - The hat

struct IntroHat: Equatable {
    /// The hat's centre, its squash and stretch (about its foot while it is on the stage), its spin, its opacity.
    var center: IntroPoint
    var sx = 1.0
    var sy = 1.0
    var rotation = 0.0
    var alpha = 1.0
    /// 0 on the stage, 1 as the particle: the view draws a glow and a trail from this.
    var particle = 0.0
}

/// Where the hat settles and how: the Welcome tile's hat (it should seamlessly become it) or, on Manage, a wink.
struct IntroTarget: Equatable {
    var point: IntroPoint
    /// The hat's final size, as a multiple of its size in the mark on the stage.
    var endScale: Double
    var tile: Bool

    static let center = IntroTarget(point: IntroArt.center, endScale: 0.2, tile: false)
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
    /// The GG palette (graphite, sage, silver, amber, gold) and two warm accents, each with a shade and a highlight.
    static let palette: [Character: UInt32] = [
        "s": 0xa9c8bc, "S": 0x5f7a72, "e": 0xcfe6dc,         // sage, its shade, its light
        "w": 0xe3e5ec, "g": 0x9da3b3, "h": 0xf8f9fb,         // silver, its shade, white
        "a": 0xd9b56c, "A": 0x9a7a3c, "y": 0xf0c15c,         // amber, its shade, gold
        "r": 0xd9708a, "R": 0x94405c, "p": 0xf3a9bb,         // rose, its shade, its light
        "k": 0x232428, "i": 0x3a3c44,                        // graphite and its lift
    ]

    static let all: [IntroSprite] = [
        IntroSprite(name: "coin", rows: [
            "...AAAA...",
            "..AyyyyA..",
            ".AyhhyyyyA",
            ".AyhyAAyyA",
            "AyyyyAayyA",
            "AyyyyAayyA",
            ".AyyyAayyA",
            ".AyyyyyyaA",
            "..AayyyaA.",
            "...AAAA...",
        ]),
        IntroSprite(name: "heart", rows: [
            "..rr..rr..",
            ".rpprrrrrR",
            "rpprrrrrrR",
            "rprrrrrrrR",
            "rrrrrrrrrR",
            ".rrrrrrrR.",
            "..rrrrrR..",
            "...rrrR...",
            "....rR....",
        ]),
        IntroSprite(name: "sword", rows: [
            "........hw",
            ".......hwg",
            "......hwg.",
            ".....hwg..",
            "..a.hwg...",
            "...ahg....",
            "...aa.....",
            "..AaaA....",
            ".Aa..A....",
            "A.........",
        ]),
        IntroSprite(name: "key", rows: [
            "...yyyy...",
            "..yAAAAy..",
            "..yA..Ay..",
            "..yA..Ay..",
            "..yAAAAy..",
            "...yyyy...",
            "....yA....",
            "....yAyy..",
            "....yA....",
            "....yAyy..",
        ]),
        IntroSprite(name: "gem", rows: [
            "..eeeeee..",
            ".esseeessS",
            "esssssssSS",
            "ssssssssSS",
            ".sssssssS.",
            "..SssssS..",
            "...SssS...",
            "....SS....",
        ]),
        IntroSprite(name: "potion", rows: [
            "...gggg...",
            "....ww....",
            "....ww....",
            "...wwww...",
            "..wrrrrw..",
            ".wrprrrrRw",
            ".wrprrrrRw",
            ".wrrrrrrRw",
            "..wrrrRRw.",
            "...wwwww..",
        ]),
        IntroSprite(name: "controller", rows: [
            "..gggggggg..",
            ".gwwwwwwwwg.",
            "gwwwkwwwwswg",
            "gwwkkkwwrwwg",
            "gwwwkwwwwwwg",
            "gwwwwwwwwwwg",
            "gwwwggggwwwg",
            "gwwg....gwwg",
            ".gg......gg.",
        ]),
        IntroSprite(name: "die", rows: [
            "..gggggggg..",
            ".gwwwwwwwwg.",
            "gwwwwwwwwwwg",
            "gwwkkwwkkwwg",
            "gwwkkwwkkwwg",
            "gwwwwkkwwwwg",
            "gwwwwkkwwwwg",
            "gwwkkwwkkwwg",
            "gwwkkwwkkwwg",
            "gwwwwwwwwwwg",
            ".gwwwwwwwwg.",
            "..gggggggg..",
        ]),
        IntroSprite(name: "star", rows: [
            "....yy....",
            "....yy....",
            "...yhyy...",
            "yyyyhyyyyy",
            ".yyyyyyyy.",
            "..yyyyyy..",
            "..yyyyyy..",
            ".yyyAAyyy.",
            ".yyA..Ayy.",
            ".yA....Ay.",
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
        IntroSprite(name: "scroll", rows: [
            ".aaaaaaaa.",
            "aAaaaaaaAa",
            ".aAAAAAAa.",
            "..aAsssAa.",
            "..aAAAAAa.",
            "..aAsAsAa.",
            "..aAAAAAa.",
            "..aAsssAa.",
            ".aAaaaaAAa",
            ".aaaaaaaa.",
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
    var sprite: Int
    var origin: IntroPoint
    /// Launch velocity, svg units a second (y down, so up is negative).
    var vx: Double
    var vy: Double
    /// Radians a second.
    var spin: Double
    var spin0: Double
    var size: Double
    /// Seconds after the tap that this one leaves.
    var delay: Double
}

struct IntroPieceState: Equatable {
    var position: IntroPoint
    var rotation: Double
    /// Scale of a cell's size (the sprite's own size is the product with `IntroBurst.cell`).
    var scale: Double
    var alpha: Double
}

enum IntroBurst {
    static let seed: UInt64 = 0x474C_4153_5347_414D   // "GLASSGAM"
    static let count = 18
    static let gravity = 2400.0
    /// One sprite cell, in svg units: a 10 x 10 sprite is about 37 points across at the stage's usual scale.
    static let cell = 5.25
    /// How long a piece lives after it leaves, and when it starts to fade.
    static let life = 0.55
    static let fadeFrom = 0.30

    /// The pieces, the same every time. All twelve sprites appear once (so none is missed), the rest are drawn at random;
    /// angles are spread evenly across the fan with a little jitter, then dealt out in a shuffled order so that
    /// neighbours in the fan are different sprites.
    static func make(seed: UInt64 = IntroBurst.seed, count: Int = IntroBurst.count) -> [IntroPiece] {
        var rng = IntroRNG(seed: seed)
        var sprites = Array(0..<IntroSprites.all.count)
        while sprites.count < count { sprites.append(rng.int(IntroSprites.all.count)) }
        sprites = Array(sprites.prefix(count))
        for i in stride(from: sprites.count - 1, to: 0, by: -1) { sprites.swapAt(i, rng.int(i + 1)) }
        let origin = IntroPoint(x: IntroArt.promptCenter.x, y: IntroArt.promptTop + 30)
        let fan = 150.0 * Double.pi / 180
        return (0..<count).map { i in
            let u = count > 1 ? Double(i) / Double(count - 1) : 0.5
            let angle = -Double.pi / 2 + (u - 0.5) * fan + rng.range(-0.07, 0.07)
            // The middle of the fan goes highest; the sides go out.
            let speed = rng.range(560, 1500) * (1 - 0.12 * abs(u - 0.5) * 2)
            return IntroPiece(
                sprite: sprites[i],
                origin: IntroPoint(x: origin.x + rng.range(-34, 34), y: origin.y + rng.range(-8, 8)),
                vx: cos(angle) * speed, vy: sin(angle) * speed,
                spin: (rng.unit() < 0.5 ? -1 : 1) * rng.range(2.5, 9),
                spin0: rng.range(-0.6, 0.6),
                size: rng.range(0.9, 1.3),
                delay: rng.range(0, 0.13))
        }
    }

    /// Where a piece is at `t`, for a burst that starts at `start`; nil when it hasn't left or has gone.
    static func state(_ p: IntroPiece, at t: Double, start: Double) -> IntroPieceState? {
        let tau = t - start - p.delay
        guard tau >= 0, tau <= life else { return nil }
        let alpha = 1 - Ease.smooth((tau - fadeFrom) / (life - fadeFrom))
        return IntroPieceState(
            position: IntroPoint(x: p.origin.x + p.vx * tau, y: p.origin.y + p.vy * tau + 0.5 * gravity * tau * tau),
            rotation: p.spin0 + p.spin * tau,
            scale: p.size * Ease.outBack(tau / 0.10),
            alpha: alpha)
    }
}

// MARK: - The animation at time t

struct IntroTrailDot {
    var point: IntroPoint
    var radius: Double
    var alpha: Double
}

struct IntroLivePiece {
    var sprite: Int
    var state: IntroPieceState
}

struct IntroFrame {
    var terminal: IntroTerminal
    var hat: IntroHat?
    /// Earlier places of the particle, newest first, for its sage trail.
    var trail: [IntroTrailDot]
    var pieces: [IntroLivePiece]
    /// How far the reveal circle has come, 0 to 1 (see `revealRadius`).
    var reveal: Double
    /// The ring that goes out as the particle winks (0 to 1; nil before).
    var wink: Double?
}

struct Intro {
    var beats = IntroBeats.standard
    var target = IntroTarget.center
    var pieces = IntroBurst.make()

    /// The hat's drop from above its place in the mark (units): where it starts.
    static let hatStartDy = -720.0
    /// The first bounce's height above the contact point, and the flight after the second tap.
    static let bounceHeight = 52.0
    static let liftHeight = 190.0
    /// The particle: how small it gets, how wide its orbit, how many turns it spins and swings round.
    static let particleScale = 0.26
    static let orbitRadius = 90.0
    static let spinTurns = 2.0
    static let swingTurns = 1.25
    static let trailSteps = 14
    static let trailStep = 0.022

    /// A tap's squash `s` seconds after contact: it presses in over 20 ms (so no frame jumps), then rings back.
    static func impact(_ s: Double, _ amount: Double, decay: Double, rate: Double) -> Double {
        amount * Ease.smooth(s / 0.02) * exp(-s * decay) * cos(s * rate)
    }

    // MARK: The prompt

    func terminal(at t: Double) -> IntroTerminal {
        let b = beats
        var p = IntroTerminal()
        let into = Ease.outBack(t / b.settleEnd)
        p.alpha = Ease.smooth(t / (b.settleEnd * 0.6))
        p.scale = 0.92 + 0.08 * into
        p.dy = 18 * (1 - into)
        // The cursor blinks once, off and on quickly, before the hat comes.
        if t > b.blinkOff && t < b.blinkOn { p.cursorAlpha = 0.0 }
        // Each tap: a press that rings back, a pulse in the cursor, a flash.
        for (at, press, pulse, flash) in [(b.tap1, 0.08, 0.35, 0.5), (b.tap2, 0.16, 0.7, 1.0)] {
            let s = t - at
            guard s >= 0 else { continue }
            p.pressY -= Intro.impact(s, press, decay: 12, rate: 36)
            p.cursorScale += pulse * exp(-s / 0.09)
            p.flash += flash * exp(-s / 0.14)
        }
        p.flash = min(1, p.flash)
        p.alpha *= 1 - Ease.smooth((t - b.promptFadeStart) / (b.promptFadeEnd - b.promptFadeStart))
        return p
    }

    // MARK: The hat

    /// The hat's offset from its place in the mark, going down (units), and its squash, while it is on the stage.
    private func stageHat(at t: Double) -> (dy: Double, sx: Double, sy: Double)? {
        let b = beats
        let contact = IntroArt.tapDepth
        guard t >= b.hatEnter else { return nil }
        if t < b.tap1 {
            // Falls from above: gravity, so it gains speed; stretched while it falls fast.
            let u = (t - b.hatEnter) / (b.tap1 - b.hatEnter)
            let dy = Ease.lerp(Intro.hatStartDy, contact, pow(u, 2.2))
            let stretch = 0.12 * Ease.smooth(u * 1.4) * (1 - Ease.smooth((u - 0.85) / 0.15))
            return (dy, 1 - stretch * 0.5, 1 + stretch)
        }
        if t < b.tap2 {
            // The first tap, then a short hop: one parabola, a squash at the start and a stretch in the air.
            let u = (t - b.tap1) / (b.tap2 - b.tap1)
            let dy = min(contact, contact - 4 * Intro.bounceHeight * u * (1 - u))
            let s = t - b.tap1
            let squash = Intro.impact(s, 0.22, decay: 16, rate: 26)
            let air = 0.06 * sin(Double.pi * u)
            var sy = 1 - squash + air, sx = 1 + squash * 0.7 - air * 0.5
            // Coming back down onto the second tap it stretches again.
            if u > 0.8 { let k = Ease.smooth((u - 0.8) / 0.2); sy += 0.05 * k; sx -= 0.03 * k }
            return (dy, sx, sy)
        }
        // The second tap, harder (deeper, a bigger squash), then it goes up and away.
        let s = t - b.tap2
        let squash = Intro.impact(s, 0.38, decay: 14, rate: 24)
        let depth = 6.0 * exp(-s * 18)
        let u = s / (b.particleStart - b.tap2)
        let dy = contact + depth - (contact + Intro.liftHeight) * Ease.outQuad(u)
        let stretch = 0.12 * sin(Double.pi * min(1, u * 1.2))
        return (dy, 1 + squash * 0.7 - stretch * 0.5, 1 - squash + stretch)
    }

    /// The stage hat, placed: squash holds the foot where it was, so the centre moves with it.
    private func staged(at t: Double) -> IntroHat? {
        guard let h = stageHat(at: t) else { return nil }
        let foot = IntroArt.hatBottom + h.dy
        let cy = foot - (IntroArt.hatBottom - IntroArt.hatCenter.y) * h.sy
        return IntroHat(center: IntroPoint(x: IntroArt.hatCenter.x, y: cy), sx: h.sx, sy: h.sy)
    }

    /// The hat as it is drawn at `t`: on the stage until `particleStart`, then the particle until the end.
    func hat(at t: Double) -> IntroHat? {
        let b = beats
        guard t >= b.hatEnter else { return nil }
        if t < b.particleStart { return staged(at: t) }
        // The particle: from where the hat was lifted to the target, in a swing that tightens, spinning upright again.
        guard let from = staged(at: b.particleStart) else { return nil }
        let lin = Ease.clamp((t - b.particleStart) / (b.whirlEnd - b.particleStart))
        let e = Ease.inOutCubic(lin)
        // The swing and the spin ease with a sine, whose speed peaks lower than the cubic's: at 60 fps they stay readable.
        let w = 0.5 - 0.5 * cos(Double.pi * lin)
        let base = IntroPoint(x: Ease.lerp(from.center.x, target.point.x, e), y: Ease.lerp(from.center.y, target.point.y, e))
        let radius = Intro.orbitRadius * sin(Double.pi * e)
        let theta = -Double.pi / 2 + 2 * Double.pi * Intro.swingTurns * w
        let shrink = Ease.outCubic((t - b.particleStart) / 0.26)
        var scale = Ease.lerp(1, Intro.particleScale, shrink)
        scale = Ease.lerp(scale, target.endScale, Ease.smooth((e - 0.55) / 0.45))
        var alpha = 1.0
        if t > b.whirlEnd {
            // After the whirl: on Welcome it holds on the tile and fades into it; on Manage it winks out.
            let w = Ease.clamp((t - b.revealEnd) / (b.winkEnd - b.revealEnd))
            if target.tile { alpha = 1 - Ease.smooth(w) }
            else { scale = target.endScale * (w < 0.4 ? Ease.lerp(1, 1.35, Ease.outQuad(w / 0.4)) : Ease.lerp(1.35, 0, Ease.smooth((w - 0.4) / 0.6))) }
        }
        let center = t > b.whirlEnd ? target.point : IntroPoint(x: base.x + radius * cos(theta), y: base.y + radius * sin(theta))
        return IntroHat(center: center, sx: scale, sy: scale, rotation: 2 * Double.pi * Intro.spinTurns * w, alpha: alpha, particle: Ease.smooth((t - b.particleStart) / 0.2))
    }

    /// The particle's trail: its own earlier places, so it needs no state.
    func trail(at t: Double) -> [IntroTrailDot] {
        let b = beats
        guard t > b.particleStart, t < b.whirlEnd + 0.1 else { return [] }
        var out: [IntroTrailDot] = []
        for i in 1...Intro.trailSteps {
            let past = t - Double(i) * Intro.trailStep
            guard past > b.particleStart + 0.02, let h = hat(at: past) else { break }
            let f = 1 - Double(i) / Double(Intro.trailSteps + 1)
            let fadeOut = 1 - Ease.smooth((t - b.whirlEnd) / 0.1)
            out.append(IntroTrailDot(point: h.center, radius: 4 + 16 * f, alpha: 0.4 * f * f * fadeOut))
        }
        return out
    }

    // MARK: The reveal

    /// 0 until the reveal starts, 1 when the circle has covered the window.
    func reveal(at t: Double) -> Double { Ease.inOutCubic((t - beats.revealStart) / (beats.revealEnd - beats.revealStart)) }

    /// The reveal circle's radius, in the same units as the target: it reaches the window's farthest corner, with a soft
    /// edge of `feather` beyond it, so progress 1 is clear all over. `corners` are the window's corners in svg units.
    static func revealRadius(progress: Double, from point: IntroPoint, corners: [IntroPoint], feather: Double) -> Double {
        let far = corners.map { hypot($0.x - point.x, $0.y - point.y) }.max() ?? 0
        return progress * (far + feather)
    }

    /// The wink's ring, 0 to 1, on Manage (nil on Welcome and before it).
    func wink(at t: Double) -> Double? {
        let b = beats
        guard !target.tile, t >= b.revealEnd else { return nil }
        return Ease.clamp((t - b.revealEnd) / (b.winkEnd - b.revealEnd))
    }

    // MARK: Everything

    func frame(at t: Double) -> IntroFrame {
        let t = max(0, t)
        let live = pieces.compactMap { p in
            IntroBurst.state(p, at: t, start: beats.tap2).map { IntroLivePiece(sprite: p.sprite, state: $0) }
        }
        return IntroFrame(terminal: terminal(at: t), hat: hat(at: t), trail: trail(at: t), pieces: live, reveal: reveal(at: t), wink: wink(at: t))
    }

    func finished(elapsed: Double, ready: Bool) -> Bool { ready && elapsed >= beats.total }
}

/// The animation's clock: it runs with real time, holds at `hold` while the first look at setup isn't done, and then goes
/// on from there (the time spent waiting is not counted), so the reveal always plays in full after a slow status.
struct IntroClock {
    private var lost = 0.0
    private var holdStart: Double?
    /// The time shown at the last call.
    private(set) var shown = 0.0

    mutating func time(elapsed e: Double, ready: Bool, hold: Double) -> Double {
        if !ready && e - lost >= hold {
            if holdStart == nil { holdStart = e - (e - lost - hold) }
            shown = hold
            return hold
        }
        if let h = holdStart { lost += e - h; holdStart = nil }
        shown = e - lost
        return shown
    }
}
