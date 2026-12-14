import AppKit
import ImageIO
import SwiftUI

// The startup animation, drawn: the app's own icon (the silver tile with the hat over the prompt, the Welcome step's
// MarkTile) fades in on the dark ground, catches a sweep of light, is tapped, and game pieces drift out from behind it;
// then the icon lands on Welcome's tile (or dissolves, over Manage) as the app fades up behind it. The timing and the
// physics are Intro.swift's (checked by check-intro.sh); this file only draws a frame for a time and runs the clock.
//
// One TimelineView and one Canvas draw the pieces, the glow and the ring; the tile is the real MarkTile view. The app
// underneath is faded and settled by `IntroDestination`, on the same clock. Nothing else in the app animates like this.

/// The animation's state for the run. It plays once per launch; any click or key skips to the end.
@MainActor @Observable
final class IntroPlayer {
    static let shared = IntroPlayer()
    /// Set when the animation has started in this process: it never plays again (the window is only reopened by launching).
    static var played = false
    /// The window's coordinate space, for the Welcome tile to say where it is.
    static let space = "gg-window"
    /// Welcome's tile, which the icon lands on.
    static let tileSize = 112.0

    /// The cover is up. False once it has finished or been skipped: nothing of the animation is left in the window.
    var playing: Bool
    /// A fixed time, for pictures (GG_INTRO_T): the clock doesn't run.
    var forced: Double?
    /// The Welcome tile's centre in the window, once Welcome has laid it out.
    var tileCenter: CGPoint?
    private(set) var started: Date?
    /// The animation's clock: it holds while setup is read, and goes on from there.
    @ObservationIgnored private(set) var clock = IntroClock()
    @ObservationIgnored private var monitor: Any?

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

    /// The time to draw at `date` (and, in `clock.idle`, how long it has been held).
    func tick(at date: Date, ready: Bool, reduced: Bool) -> Double {
        if let f = forced { return f }
        let e = max(0, date.timeIntervalSince(started ?? date))
        return clock.time(elapsed: e, ready: ready, hold: reduced ? IntroReducedBeats.standard.holdAt : IntroBeats.standard.holdAt)
    }

    var idle: Double { forced == nil ? clock.idle : 0 }

    /// Whether to draw the Reduce Motion crossfade: the system's setting (a snapshot can ask for it).
    static func reduced(system: Bool) -> Bool { system || (Snapshot.active && Env.process["GG_INTRO_REDUCED"] == "1") }
}

private enum IntroImages {
    /// The 3D pieces' rotation sheets (assets/intro, copied into the app's Resources/intro by build-app.sh): each sheet's
    /// frames, cut once, in tumble order. Empty if the sheets aren't in the bundle (then those pieces are left out).
    static let models: [String: [Image]] = {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("intro"),
              let meta = (try? Data(contentsOf: dir.appendingPathComponent("sheets.json"))).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }),
              let frames = meta["frames"] as? Int, let cols = meta["cols"] as? Int, let size = meta["frame"] as? Int else { return [:] }
        var out: [String: [Image]] = [:]
        for name in IntroBurst.models {
            guard let src = CGImageSourceCreateWithURL(dir.appendingPathComponent("\(name).png") as CFURL, nil), let sheet = CGImageSourceCreateImageAtIndex(src, 0, nil) else { continue }
            out[name] = (0..<frames).compactMap { i in
                sheet.cropping(to: CGRect(x: (i % cols) * size, y: (i / cols) * size, width: size, height: size))
                    .map { Image(decorative: $0, scale: 2) }
            }
        }
        return out
    }()

    /// Each sprite's cells as one path per colour, centred on its middle, a cell a unit.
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

/// The app's fade-up and settle behind the animation, on the animation's clock. It wraps the window's content for good
/// (paused when the animation is over, at full opacity and scale) so the content's identity never changes.
struct IntroDestination: ViewModifier {
    var player: IntroPlayer
    var ready: Bool
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    func body(content: Content) -> some View {
        let reduced = IntroPlayer.reduced(system: systemReduceMotion)
        TimelineView(.animation(paused: !player.playing)) { tl in
            if player.playing {
                let t = player.tick(at: tl.date, ready: ready, reduced: reduced)
                let d = reduced ? IntroDestinationPose(alpha: IntroReducedBeats.standard.destinationAlpha(t), scale: 1) : Intro().destination(at: t)
                content.opacity(d.alpha).scaleEffect(d.scale)
            } else {
                content
            }
        }
    }
}

/// The animation over the app: the pieces, the glow, the ring and the icon. `ready` is whether the first look at setup is
/// done (the app under it exists): the animation never ends before then, and holds on one frame if it must wait.
struct IntroOverlay: View {
    var player: IntroPlayer
    var ready: Bool
    /// Which step is under the cover: the icon lands on Welcome's tile, and dissolves over Manage.
    var welcome: Bool
    @Environment(\.accessibilityReduceMotion) private var systemReduceMotion

    private var reduced: Bool { IntroPlayer.reduced(system: systemReduceMotion) }

    var body: some View {
        TimelineView(.animation(paused: !player.playing)) { tl in
            IntroCanvas(t: player.tick(at: tl.date, ready: ready, reduced: reduced), idle: player.idle, welcome: welcome, tile: player.tileCenter, reduced: reduced)
        }
        .contentShape(Rectangle())
        .accessibilityHidden(true)
        .onAppear { player.begin() }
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
    var t: Double
    var idle: Double
    var welcome: Bool
    var tile: CGPoint?
    var reduced: Bool

    var body: some View {
        GeometryReader { g in
            let size = g.size
            let mid = CGPoint(x: size.width / 2, y: size.height / 2)
            if reduced {
                let r = IntroReducedBeats.standard
                IconView(pose: IntroIconPose(size: Intro.iconSize, alpha: r.iconAlpha(t)))
                    .position(mid)
            } else {
                let target = welcome && tile != nil
                    ? IntroTarget(dx: tile!.x - mid.x, dy: tile!.y - mid.y, size: IntroPlayer.tileSize, tile: true)
                    : IntroTarget.none
                let f = Intro(target: target).frame(at: t, idle: idle, reach: Intro.reach(width: size.width, height: size.height))
                ZStack {
                    Canvas { ctx, sz in IntroDraw.frame(ctx, f, center: CGPoint(x: sz.width / 2, y: sz.height / 2)) }
                    IconView(pose: f.icon).position(x: mid.x + f.icon.dx, y: mid.y + f.icon.dy)
                }
            }
        }
    }
}

/// The real MarkTile, with the sweep of light over it.
private struct IconView: View {
    var pose: IntroIconPose

    var body: some View {
        let s = pose.size
        MarkTile(size: s)
            .overlay {
                if let p = pose.sweep {
                    let q = -0.35 + 1.7 * p
                    RoundedRectangle(cornerRadius: s * 0.235, style: .continuous)
                        .fill(LinearGradient(stops: [.init(color: .white.opacity(0), location: 0), .init(color: .white.opacity(0.5), location: 0.5), .init(color: .white.opacity(0), location: 1)],
                                             startPoint: UnitPoint(x: q - 0.3, y: 0.15), endPoint: UnitPoint(x: q + 0.3, y: 0.85)))
                        .allowsHitTesting(false)
                }
            }
            .opacity(pose.alpha)
    }
}

private enum IntroDraw {
    static func frame(_ ctx: GraphicsContext, _ f: IntroFrame, center: CGPoint) {
        let sage = GG.sage
        let icon = f.icon
        let c0 = CGPoint(x: center.x + icon.dx, y: center.y + icon.dy)

        // The soft light behind the tile, and the ring that goes out from its edge: fills, no outlines.
        if icon.glow > 0.005 && icon.alpha > 0.005 {
            let r = icon.size * 1.25
            ctx.fill(Path(ellipseIn: CGRect(x: c0.x - r, y: c0.y - r, width: r * 2, height: r * 2)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(0.30 * icon.glow * icon.alpha), sage.opacity(0)]), center: c0, startRadius: icon.size * 0.3, endRadius: r))
        }
        if let ring = icon.ring {
            let outer = ring.radius + 22, inner = max(0, ring.radius - 22)
            ctx.fill(Path(ellipseIn: CGRect(x: c0.x - outer, y: c0.y - outer, width: outer * 2, height: outer * 2)),
                     with: .radialGradient(Gradient(stops: [.init(color: sage.opacity(0), location: inner / outer), .init(color: sage.opacity(ring.alpha), location: ring.radius / outer), .init(color: sage.opacity(0), location: 1)]),
                                           center: c0, startRadius: 0, endRadius: outer))
        }

        // The pieces, behind the icon, each with a soft dark shadow and a faint sage light so they stand off the ground.
        // A pixel piece is crisp squares a few points each; a 3D piece is the frame of its pre-rendered tumble that matches
        // its turn, blended with the next frame so the rotation is continuous.
        for p in f.pieces where p.alpha > 0.002 {
            let pos = CGPoint(x: center.x + p.position.x, y: center.y + p.position.y)
            let item = IntroBurst.catalog[p.sprite]
            let halo = (item.model ? p.side * 0.55 : p.cell * 6.5)
            ctx.fill(Path(ellipseIn: CGRect(x: pos.x - halo, y: pos.y - halo, width: halo * 2, height: halo * 2)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(0.16 * p.alpha), sage.opacity(0)]), center: pos, startRadius: 0, endRadius: halo))
            var c = ctx
            c.translateBy(x: pos.x, y: pos.y)
            c.rotate(by: .radians(p.rotation))
            if item.model {
                guard let sheet = IntroImages.models[item.name], !sheet.isEmpty else { continue }
                let at = p.turn * Double(sheet.count)
                let i0 = Int(at) % sheet.count, i1 = (i0 + 1) % sheet.count, mix = at - floor(at)
                let rect = CGRect(x: -p.side / 2, y: -p.side / 2, width: p.side, height: p.side)
                c.opacity = p.alpha
                c.drawLayer { l in
                    l.addFilter(.shadow(color: .black.opacity(0.55), radius: p.side * 0.11, x: 0, y: p.side * 0.07))
                    l.draw(l.resolve(sheet[i0]), in: rect)
                    if mix > 0.001 { l.opacity = mix; l.draw(l.resolve(sheet[i1]), in: rect) }
                }
            } else {
                c.opacity = p.alpha
                let cell = p.cell
                let m = CGAffineTransform(scaleX: cell, y: cell)
                c.drawLayer { l in
                    l.addFilter(.shadow(color: .black.opacity(0.6), radius: cell * 1.5, x: 0, y: cell * 0.9))
                    for (color, path) in IntroImages.sprites[item.spriteIndex] { l.fill(path.applying(m), with: .color(color)) }
                }
            }
        }
    }
}
