import AppKit
import SwiftUI

// The startup animation, drawn: the hat bounce-taps the prompt, a burst of pixel-art game pieces flies out, the hat becomes
// a spinning particle, and a circle grows from it to reveal the Studio Manager (or the Welcome step). The timing and the
// physics are Intro.swift's (checked by check-intro.sh); this file only draws a frame for a time and runs the clock.
//
// One TimelineView and one Canvas draw every actor, so there is no timer per sprite. The layers are PNGs cut from the
// mark's own SVG by render-art.swift (hat, chevron, cursor), so the hat is the real hat. The window's one orchestrated
// moment: nothing else animates like this.

/// The animation's state for the run. It plays once per launch; any click or key skips to the end.
@MainActor @Observable
final class IntroPlayer {
    static let shared = IntroPlayer()
    /// Set when the animation has started in this process: it never plays again (the window is only reopened by launching).
    static var played = false
    /// The window's coordinate space, for the Welcome tile to say where it is.
    static let space = "gg-window"

    /// The cover is up. False once it has finished or been skipped: nothing of the animation is left in the window.
    var playing: Bool
    /// A fixed time, for pictures (GG_INTRO_T): the clock doesn't run.
    var forced: Double?
    /// The Welcome tile's centre in the window, once Welcome has laid it out.
    var tileCenter: CGPoint?
    private(set) var started: Date?
    /// The animation's clock (it holds while setup is read, and goes on from there) and when, on it, setup was read.
    @ObservationIgnored private(set) var clock = IntroClock()
    @ObservationIgnored var readyClock: Double?
    private var monitor: Any?

    init() {
        if Snapshot.active {
            let t = Double(Env.process["GG_INTRO_T"] ?? "")
            forced = t
            playing = t != nil || Env.process["GG_INTRO_FRAMES"] != nil
        } else {
            playing = !Self.played
        }
    }

    func begin() {
        guard playing, started == nil else { return }
        started = Date()
        Self.played = true
        guard !Snapshot.active else { return }
        // Any click or key skips to the end. The click or key is used up (a command key still reaches the menu).
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
            MainActor.assumeIsolated { self?.finish() }
            return event.type == .keyDown && event.modifierFlags.contains(.command) ? event : nil
        }
    }

    func finish() {
        playing = false
        if let m = monitor { NSEvent.removeMonitor(m); monitor = nil }
    }

    func elapsed(at date: Date) -> Double { forced ?? max(0, date.timeIntervalSince(started ?? date)) }

    /// The time to draw at `date`.
    func tick(at date: Date, ready: Bool, reduced: Bool) -> Double {
        clock.time(elapsed: elapsed(at: date), ready: ready, hold: reduced ? IntroReducedBeats.standard.holdAt : IntroBeats.standard.holdAt)
    }

    /// 1 if setup was read by the time the particle left; else how far the glide to the real target has come.
    func targetBlend(at t: Double, ready: Bool) -> Double {
        guard ready else { return 0 }
        guard let r = readyClock, r > IntroBeats.standard.particleStart else { return 1 }
        return Ease.clamp((t - r) / 0.4)
    }
}

private enum IntroImages {
    static func load(_ name: String) -> Image? {
        Bundle.main.url(forResource: name, withExtension: "png").flatMap(NSImage.init(contentsOf:)).map { Image(nsImage: $0) }
    }
    static let hat = load("hat")
    static let chevron = load("chevron")
    static let cursor = load("cursor")

    /// Each sprite's cells as one path per colour, centred on its middle, a cell a unit: one fill per colour per piece.
    static let sprites: [[(color: Color, path: Path)]] = IntroSprites.all.map { s in
        var byKey: [Character: Path] = [:]
        for (y, row) in s.rows.enumerated() {
            for (x, c) in row.enumerated() where c != "." {
                byKey[c, default: Path()].addRect(CGRect(x: Double(x) - Double(s.width) / 2, y: Double(y) - Double(s.height) / 2, width: 1, height: 1))
            }
        }
        return byKey.sorted { $0.key < $1.key }.map { (Color(hex: IntroSprites.palette[$0.key] ?? 0xffffff), $0.value) }
    }
}

/// The cover over the app while the animation plays. `ready` is whether the first look at setup is done (the app under it
/// exists): the animation never ends before then, and holds still on one frame if it must wait.
struct IntroOverlay: View {
    var player: IntroPlayer
    var ready: Bool
    /// Which step is under the cover: the Welcome tile gets the particle, Manage gets the wink.
    var welcome: Bool
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    private var reduced: Bool { systemReduceMotion || Env.process["GG_INTRO_REDUCED"] == "1" && Snapshot.active }

    var body: some View {
        Group {
            if player.forced != nil {
                IntroCanvas(player: player, t: player.forced ?? 0, welcome: welcome, reduced: reduced, blend: 1)
            } else {
                TimelineView(.animation(paused: !player.playing)) { tl in
                    let t = player.tick(at: tl.date, ready: ready, reduced: reduced)
                    IntroCanvas(player: player, t: t, welcome: welcome, reduced: reduced, blend: player.targetBlend(at: t, ready: ready))
                }
            }
        }
        .contentShape(Rectangle())
        .accessibilityHidden(true)
        .onAppear { player.begin() }
        .onChange(of: ready) { _, r in if r { player.readyClock = player.clock.shown } }
        // Over when setup has been read and the time is up: a quick status still plays all of it.
        .task(id: ready) {
            guard ready, player.forced == nil, !Snapshot.active else { return }
            let total = reduced ? IntroReducedBeats.standard.total : IntroBeats.standard.total
            let left = total - player.tick(at: Date(), ready: true, reduced: reduced)
            if left > 0 { try? await Task.sleep(nanoseconds: UInt64(left * 1_000_000_000)) }
            if !Task.isCancelled { player.finish() }
        }
    }
}

private struct IntroCanvas: View {
    var player: IntroPlayer
    var t: Double
    var welcome: Bool
    var reduced: Bool
    /// 0 to 1: how far the particle's target has moved from the window's middle to the real one (Welcome's tile). It is 1
    /// when setup was read before the particle left; if setup is read later it glides over, so the particle never jumps.
    var blend: Double

    var body: some View {
        GeometryReader { g in
            let size = g.size
            let stage = Stage(size: size)
            // Where the hat settles: on Welcome, the hat of the tile's mark; on Manage, the middle of the window.
            let tile = player.tileCenter
            let middle = IntroTarget(point: stage.unit(CGPoint(x: size.width / 2, y: size.height / 2)), endScale: 0.2, tile: false)
            let real: IntroTarget = {
                if welcome, let c = tile {
                    // The tile shows the mark at 78.4 points a 512 px image of the 640-unit canvas: 0.1225 points a unit,
                    // with the hat 17.8 units left of and 75.5 units above the canvas' centre.
                    let tk = 0.1225
                    return IntroTarget(point: stage.unit(CGPoint(x: c.x - 2.2, y: c.y - 9.2)), endScale: tk / stage.k, tile: true)
                }
                return middle
            }()
            let b = Ease.smooth(blend)
            let target = IntroTarget(point: IntroPoint(x: Ease.lerp(middle.point.x, real.point.x, b), y: Ease.lerp(middle.point.y, real.point.y, b)),
                                     endScale: Ease.lerp(middle.endScale, real.endScale, b), tile: real.tile && blend >= 1)
            if reduced {
                let r = IntroReducedBeats.standard
                ZStack {
                    SceneGround()
                    Canvas { ctx, sz in
                        IntroDraw.rest(ctx, stage: Stage(size: sz), alpha: r.markAlpha(t))
                    }
                }
                .opacity(r.coverAlpha(t))
            } else {
                let intro = Intro(target: target)
                let f = intro.frame(at: t)
                let center = stage.point(target.point)
                let radius = Intro.revealRadius(progress: f.reveal, from: IntroPoint(x: center.x, y: center.y), corners: [
                    IntroPoint(x: 0, y: 0), IntroPoint(x: size.width, y: 0), IntroPoint(x: 0, y: size.height), IntroPoint(x: size.width, y: size.height),
                ], feather: IntroDraw.feather)
                ZStack {
                    if f.reveal < 1 {
                        // The ground, with a circle cut out of it that grows from the particle; its edge is soft.
                        SceneGround()
                            .mask {
                                Canvas { ctx, sz in
                                    ctx.fill(Path(CGRect(origin: .zero, size: sz)), with: .color(.black))
                                    guard radius > 0 else { return }
                                    var cut = ctx
                                    cut.blendMode = .destinationOut
                                    let inner = max(0, (radius - IntroDraw.feather) / radius)
                                    cut.fill(Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2)),
                                             with: .radialGradient(Gradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: inner), .init(color: .clear, location: 1)]),
                                                                   center: center, startRadius: 0, endRadius: radius))
                                }
                            }
                    }
                    Canvas { ctx, sz in
                        IntroDraw.frame(ctx, f, stage: Stage(size: sz), center: center, radius: radius)
                    }
                }
            }
        }
    }
}

/// The mark's canvas on the window: one scale, the art's centre on the window's.
struct Stage {
    var size: CGSize
    /// Points a unit: the art is 543 units tall; it takes about 60% of the window's height at most.
    var k: Double { min(0.7, Double(size.height) * 0.62 / 543) }
    var origin: CGPoint { CGPoint(x: size.width / 2 - IntroArt.center.x * k, y: size.height / 2 - IntroArt.center.y * k - 6) }
    func point(_ p: IntroPoint) -> CGPoint { CGPoint(x: origin.x + p.x * k, y: origin.y + p.y * k) }
    func unit(_ p: CGPoint) -> IntroPoint { IntroPoint(x: (p.x - origin.x) / k, y: (p.y - origin.y) / k) }
    var canvasRect: CGRect { CGRect(x: IntroArt.originX, y: IntroArt.originY, width: IntroArt.width, height: IntroArt.height) }
}

private enum IntroDraw {
    static let feather = 90.0

    /// The mark at rest (Reduce Motion): hat above the prompt, as the mark has it.
    static func rest(_ ctx: GraphicsContext, stage: Stage, alpha: Double) {
        var c = ctx
        c.opacity = alpha
        c.translateBy(x: stage.origin.x, y: stage.origin.y)
        c.scaleBy(x: stage.k, y: stage.k)
        for img in [IntroImages.chevron, IntroImages.cursor, IntroImages.hat] {
            if let img { c.draw(c.resolve(img), in: stage.canvasRect) }
        }
    }

    static func frame(_ ctx: GraphicsContext, _ f: IntroFrame, stage: Stage, center: CGPoint, radius: Double) {
        let k = stage.k
        let sage = GG.sage
        let term = f.terminal

        // The prompt's glow and rings, behind it.
        let pc = stage.point(IntroArt.promptCenter)
        if term.flash > 0.01 && term.alpha > 0 {
            let r = 230 * k
            ctx.fill(Path(ellipseIn: CGRect(x: pc.x - r, y: pc.y - r * 0.8, width: r * 2, height: r * 1.6)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(0.42 * term.flash * term.alpha), sage.opacity(0)]), center: pc, startRadius: 0, endRadius: r))
        }

        // The prompt: settles in, presses on a tap about its foot; the cursor blinks and pulses on its own.
        if term.alpha > 0.005 {
            var c = ctx
            c.opacity = term.alpha
            c.translateBy(x: stage.origin.x, y: stage.origin.y + term.dy * k)
            c.scaleBy(x: k, y: k)
            // About the prompt's foot.
            let foot = CGPoint(x: IntroArt.promptCenter.x, y: IntroArt.promptBottom)
            c.translateBy(x: foot.x, y: foot.y)
            c.scaleBy(x: term.scale, y: term.scale * term.pressY)
            c.translateBy(x: -foot.x, y: -foot.y)
            if let img = IntroImages.chevron { c.draw(c.resolve(img), in: stage.canvasRect) }
            if term.cursorAlpha > 0.001, let img = IntroImages.cursor {
                var cc = c
                cc.opacity = term.alpha * term.cursorAlpha
                let mid = CGPoint(x: 556.7, y: 759)
                cc.translateBy(x: mid.x, y: mid.y)
                cc.scaleBy(x: term.cursorScale, y: term.cursorScale)
                cc.translateBy(x: -mid.x, y: -mid.y)
                cc.draw(cc.resolve(img), in: stage.canvasRect)
                if term.cursorScale > 1.05 {
                    // The pulse also lights the cursor.
                    var glow = cc
                    glow.opacity = min(1, (term.cursorScale - 1) * 1.2) * term.alpha
                    glow.blendMode = .plusLighter
                    glow.draw(glow.resolve(img), in: stage.canvasRect)
                }
            }
        }

        // The game pieces: pixel art, a cell a few points, rotating freely; one fill per colour.
        for piece in f.pieces {
            let s = piece.state
            let pos = stage.point(s.position)
            var c = ctx
            c.opacity = s.alpha
            c.translateBy(x: pos.x, y: pos.y)
            c.rotate(by: .radians(s.rotation))
            let cell = IntroBurst.cell * k * s.scale
            c.scaleBy(x: cell, y: cell)
            for (color, path) in IntroImages.sprites[piece.sprite] { c.fill(path, with: .color(color)) }
        }

        // The particle's trail, then the hat (or the particle), with a glow while it is a particle.
        for dot in f.trail {
            let p = stage.point(dot.point), r = dot.radius * k * 1.6
            ctx.fill(Path(ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(dot.alpha), sage.opacity(0)]), center: p, startRadius: 0, endRadius: r))
        }
        if let h = f.hat, let img = IntroImages.hat {
            let p = stage.point(h.center)
            if h.particle > 0.01 {
                let r = 120 * k * h.sx * 1.6 + 6 * min(1, h.sx / 0.12)
                ctx.fill(Path(ellipseIn: CGRect(x: p.x - r, y: p.y - r, width: r * 2, height: r * 2)),
                         with: .radialGradient(Gradient(colors: [sage.opacity(0.8 * h.particle * h.alpha * min(1, h.sx / 0.12)), sage.opacity(0)]), center: p, startRadius: 0, endRadius: r))
            }
            var c = ctx
            c.opacity = h.alpha
            c.translateBy(x: p.x, y: p.y)
            c.rotate(by: .radians(h.rotation))
            c.scaleBy(x: h.sx * k, y: h.sy * k)
            c.translateBy(x: -IntroArt.hatCenter.x, y: -IntroArt.hatCenter.y)
            c.draw(c.resolve(img), in: stage.canvasRect)
        }

        // The wink: a soft pulse of sage where the particle goes out (a fill, no outline).
        if let w = f.wink, w < 1 {
            let r = (20 + 60 * Ease.outCubic(w)) * (k / 0.7)
            ctx.fill(Path(ellipseIn: CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(0.35 * (1 - w)), sage.opacity(0)]), center: center, startRadius: 0, endRadius: r))
        }
    }
}
