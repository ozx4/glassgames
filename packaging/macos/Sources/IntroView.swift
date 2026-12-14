import AppKit
import QuartzCore
import SceneKit
import SwiftUI

// The startup animation, drawn: the app's own icon (the silver tile with the hat over the prompt, the Welcome step's
// MarkTile) fades in on the dark ground, catches a sweep of light, is tapped, and game pieces drift out from behind it;
// then the icon lands on Welcome's tile (or dissolves, over Manage) as the app fades up behind it. The timing and the
// physics are Intro.swift's (checked by check-intro.sh); this file only draws a frame for a time and runs the clock.
//
// One TimelineView and one Canvas draw the glow, the ring, the shadows and the four pixel pieces; the tile is the real
// MarkTile view; the eleven 3D objects are built live (IntroModels.swift) in one transparent SceneKit view between them, and
// turned every display frame (60 or 120 Hz) from the same clock, so their rotation is as smooth as their drift. The app
// underneath is faded and settled by `IntroDestination`, on the same clock. Nothing else in the app animates like this.

/// The animation's one clock, shared by everything that draws it: the SwiftUI frames (the icon, the pixel pieces, the app's
/// fade) and SceneKit's render thread (the 3D pieces) each ask it for the time at their own frame, so they never drift apart.
/// It runs with real time, holds while the first look at setup isn't done, and goes on from there (IntroClock).
final class IntroTimeBase: @unchecked Sendable {
    private let lock = NSLock()
    private var started: Double?
    private var clock = IntroClock()
    private var ready = false
    private var hold = IntroBeats.standard.holdAt
    /// A fixed time, for pictures (GG_INTRO_T, GG_INTRO_FRAMES): the clock doesn't run.
    var forced: Double?

    func begin() { lock.lock(); if started == nil { started = ProcessInfo.processInfo.systemUptime }; lock.unlock() }

    /// The time and how long the picture has been held, now. `ready` and `reduced`, when given, are remembered for callers
    /// (SceneKit's thread) that don't know them.
    func sample(ready r: Bool? = nil, reduced: Bool? = nil) -> (t: Double, idle: Double) {
        if let f = forced { return (f, 0) }
        lock.lock(); defer { lock.unlock() }
        if let r { ready = r }
        if let reduced { hold = reduced ? IntroReducedBeats.standard.holdAt : IntroBeats.standard.holdAt }
        let e = max(0, ProcessInfo.processInfo.systemUptime - (started ?? ProcessInfo.processInfo.systemUptime))
        let t = clock.time(elapsed: e, ready: ready, hold: hold)
        return (t, clock.idle)
    }
}

/// Frame times of a real launch, for GG_INTRO_PERF=1: the interval between SwiftUI's frames and between SceneKit's, from the
/// first frame to the last, printed to stderr when the animation ends.
final class IntroPerf: @unchecked Sendable {
    static let enabled = ProcessInfo.processInfo.environment["GG_INTRO_PERF"] == "1"
    private let lock = NSLock()
    private var first: [String: Double] = [:]
    private var last: [String: Double] = [:]
    private var intervals: [String: [(at: Double, dt: Double)]] = [:]
    /// The refresh rate of the screen the window is on, set when the animation starts.
    var hz = 60.0
    var screen = "?"
    /// How long the animation waited at the start for SceneKit to warm up and the app to be built.
    var startup = 0.0

    /// Forget the frames so far: the numbers are for the animation itself, from its first frame.
    func reset() { lock.lock(); first = [:]; last = [:]; intervals = [:]; lock.unlock() }

    func tick(_ what: String) {
        let now = CACurrentMediaTime()
        lock.lock(); defer { lock.unlock() }
        if first[what] == nil { first[what] = now }
        if let l = last[what] { intervals[what, default: []].append((now - first[what]!, now - l)) }
        last[what] = now
    }

    func report() {
        lock.lock(); defer { lock.unlock() }
        for (what, raw) in intervals.sorted(by: { $0.key < $1.key }) {
            let v = raw.map(\.dt).sorted()
            guard !v.isEmpty else { continue }
            // SceneKit draws at the display's rate; SwiftUI's TimelineView commits at 60 Hz even on a 120 Hz display
            let nominal = 1 / (what == "swiftui" ? min(hz, 60) : hz)
            func q(_ p: Double) -> Double { v[Int(Double(v.count - 1) * p)] * 1000 }
            // a frame is dropped when the gap is well over the display's: each extra refresh it missed counts
            let late = raw.filter { $0.dt > nominal * 1.5 }
            let dropped = late.reduce(0) { $0 + Int(($1.dt / nominal).rounded()) - 1 }
            // a stall is a gap of more than 25 ms: a refresh missed even on a 60 Hz display
            let stalls = raw.filter { $0.dt > 0.025 }.count
            var line = String(format: "intro perf %@: %d frames over %.2f s, display %@, %.0f Hz, expected interval %.2f ms, median %.2f ms, p95 %.2f, p99 %.2f, max %.2f, dropped %d (of the display's own frames), stalls over 25 ms %d\n",
                              what, v.count + 1, raw.last!.at, screen, hz, nominal * 1000, q(0.5), q(0.95), q(0.99), v.last! * 1000, dropped, stalls)
            for l in late.prefix(6) { line += String(format: "  late frame at %.2f s: %.1f ms\n", l.at, l.dt * 1000) }
            if late.count > 6 { line += "  ... and \(late.count - 6) more late frames\n" }
            if what == intervals.keys.sorted().first { line = String(format: "intro perf: waited %.2f s before the first frame for SceneKit and the app\n", startup) + line }
            FileHandle.standardError.write(Data(line.utf8))
        }
    }
}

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
    /// The Welcome tile's centre in the window, once Welcome has laid it out.
    var tileCenter: CGPoint?
    @ObservationIgnored let base = IntroTimeBase()
    @ObservationIgnored let perf = IntroPerf()
    @ObservationIgnored private var scene: IntroLive3D?
    @ObservationIgnored private var started = false
    @ObservationIgnored private var monitor: Any?

    var forced: Double? { base.forced }

    init() {
        if Snapshot.active {
            let t = Double(Env.process["GG_INTRO_T"] ?? "")
            base.forced = t
            playing = t != nil || Env.process["GG_INTRO_FRAMES"] != nil
        } else {
            playing = !Self.played
        }
    }

    /// For the frame sequence: draw this moment next.
    func show(_ t: Double) { base.forced = t }

    /// The live 3D scene (built once, the first time it is wanted: before the animation's first frame).
    func live() -> IntroLive3D {
        if let s = scene { return s }
        let s = IntroLive3D(base: base, perf: IntroPerf.enabled ? perf : nil)
        scene = s
        return s
    }

    /// Whether the first look at setup is done (the app under the animation exists), as the overlay last saw it.
    var readyNow = false

    /// Starts the animation, and waits for its end. The clock starts only when SceneKit is warm (it has drawn the scene a few
    /// times, with the pieces parked out of sight behind the icon) and the app under it is built, so none of that work
    /// lands in a frame of the animation; if they take longer than 2.5 s it starts anyway (and holds at the transition for the
    /// app, as ever). It ends when the time is up with the app ready.
    func run(reduced: Bool) async {
        guard playing, forced == nil, !Snapshot.active else { return }
        let armed = ProcessInfo.processInfo.systemUptime
        while playing && !started {
            if (readyNow && (reduced || live().warm)) || ProcessInfo.processInfo.systemUptime - armed > 2.5 {
                perf.startup = ProcessInfo.processInfo.systemUptime - armed
                perf.reset()
                begin()
            }
            try? await Task.sleep(nanoseconds: 16_000_000)
        }
        let total = reduced ? IntroReducedBeats.standard.total : IntroBeats.standard.total
        while playing && !Task.isCancelled {
            if readyNow && base.sample(ready: true, reduced: reduced).t >= total { finish(); return }
            try? await Task.sleep(nanoseconds: 40_000_000)
        }
    }

    func begin() {
        guard playing, !started else { return }
        started = true
        base.begin()
        Self.played = true
        let screen = NSApp.windows.first(where: { $0.isVisible })?.screen ?? NSScreen.main
        perf.hz = Double(screen?.maximumFramesPerSecond ?? 60)
        perf.screen = screen?.localizedName ?? "?"
        guard !Snapshot.active else { return }
        // Any click or key skips to the end. The click or key is used up (a command key still reaches the menu).
        monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]) { [weak self] event in
            MainActor.assumeIsolated { self?.finish() }
            return event.type == .keyDown && event.modifierFlags.contains(.command) ? event : nil
        }
    }

    func finish() {
        guard playing else { return }
        playing = false
        if let m = monitor { NSEvent.removeMonitor(m); monitor = nil }
        if IntroPerf.enabled { perf.report() }
        scene = nil
    }

    /// The time to draw now, and how long the picture has been held.
    func sample(ready: Bool, reduced: Bool) -> (t: Double, idle: Double) {
        base.sample(ready: ready, reduced: reduced)
    }

    /// Whether to draw the Reduce Motion crossfade: the system's setting (a snapshot can ask for it).
    static func reduced(system: Bool) -> Bool { system || (Snapshot.active && Env.process["GG_INTRO_REDUCED"] == "1") }
}

/// The eleven 3D pieces, alive: one SceneKit scene with a node for each 3D piece of the burst, in points (an orthographic
/// camera, one unit a point, the window's centre at the origin). Each frame, from the clock's time, it places, turns,
/// scales and fades every node from the same `Intro.frame` the Canvas draws the pixel pieces from. SceneKit's own render
/// thread calls `renderer(_:updateAtTime:)` every display frame, so rotation is as continuous as the display (60 or 120 Hz).
final class IntroLive3D: NSObject, SCNSceneRendererDelegate, @unchecked Sendable {
    private let base: IntroTimeBase
    private let perf: IntroPerf?
    let scene: SCNScene
    private let camera: SCNNode
    private var rigs: [Int: (holder: SCNNode, spin: SCNNode)] = [:]
    private let intro = Intro()
    private let lock = NSLock()
    private var size = CGSize(width: 620, height: 700)
    private var offscreen: SCNRenderer?
    private var rendered = 0

    init(base: IntroTimeBase, perf: IntroPerf?) {
        self.base = base
        self.perf = perf
        let (scene, camera) = IntroModels.studio(orthographic: 350)
        self.scene = scene
        self.camera = camera
        super.init()
        for (i, p) in intro.pieces.enumerated() where IntroBurst.catalog[p.sprite].model {
            let rig = IntroModels.rig(IntroBurst.catalog[p.sprite].name)
            rig.holder.isHidden = false
            scene.rootNode.addChildNode(rig.holder)
            rigs[i] = rig
        }
        // Parked behind the icon from the start, a hair's breadth and nearly clear: they are drawn (so their geometry and
        // shaders are ready) long before the burst, and no hitch comes at the tap.
        apply(t: 0, idle: 0)
    }

    func setSize(_ s: CGSize) { lock.lock(); size = s; lock.unlock() }

    func apply(t: Double, idle: Double) {
        lock.lock(); let size = self.size; lock.unlock()
        camera.camera?.orthographicScale = Double(size.height) / 2
        let frame = intro.frame(at: t, idle: idle, reach: Intro.reach(width: Double(size.width), height: Double(size.height)))
        var live = Set<Int>()
        for p in frame.pieces where IntroBurst.catalog[p.sprite].model && p.alpha > 0.002 {
            guard let rig = rigs[p.id] else { continue }
            live.insert(p.id)
            rig.holder.isHidden = false
            rig.holder.position = SCNVector3(p.position.x, -p.position.y, 0)
            let k = p.side / IntroModels.frameUnits
            rig.holder.scale = SCNVector3(k, k, k)
            rig.holder.eulerAngles.z = CGFloat(-p.rotation)
            rig.spin.eulerAngles.y = CGFloat(p.spin)
            rig.holder.opacity = CGFloat(p.alpha)
        }
        for (i, rig) in rigs where !live.contains(i) {
            if t < intro.beats.burst + intro.pieces[i].delay {
                rig.holder.isHidden = false
                rig.holder.position = SCNVector3(0, 0, 0)
                rig.holder.scale = SCNVector3(0.01, 0.01, 0.01)
                rig.holder.opacity = 0.02
            } else {
                rig.holder.isHidden = true
            }
        }
    }

    func makeView() -> SCNView {
        let v = IntroSCNView(frame: .zero, options: [SCNView.Option.preferredRenderingAPI.rawValue: SCNRenderingAPI.metal.rawValue])
        v.live = self
        v.scene = scene
        v.pointOfView = camera
        v.backgroundColor = .clear
        v.wantsLayer = true
        v.layer?.isOpaque = false
        v.antialiasingMode = .multisampling4X
        v.preferredFramesPerSecond = 60
        v.rendersContinuously = true
        v.isPlaying = true
        v.delegate = self
        v.prepare([scene], completionHandler: nil)
        return v
    }

    // SCNSceneRendererDelegate, on SceneKit's render thread, once a display frame.
    func renderer(_ renderer: SCNSceneRenderer, updateAtTime time: TimeInterval) {
        let s = base.sample()
        apply(t: s.t, idle: s.idle)
    }

    /// SceneKit has drawn the scene a few times: its pipelines are built and the pieces' geometry is on the GPU.
    var warm: Bool { lock.lock(); defer { lock.unlock() }; return rendered >= 8 }

    func renderer(_ renderer: SCNSceneRenderer, didRenderScene scene: SCNScene, atTime time: TimeInterval) {
        lock.lock(); rendered += 1; lock.unlock()
        perf?.tick("scenekit")
    }

    /// The pieces at one moment as a picture with alpha, for the frame sequence (a view's Metal layer isn't captured by the
    /// snapshot, and an offscreen SCNRenderer at an exact time is deterministic anyway).
    func picture(t: Double, size: CGSize, scale: Int = 2) -> CGImage {
        self.setSize(size)
        apply(t: t, idle: 0)
        if offscreen == nil { offscreen = SCNRenderer(device: MTLCreateSystemDefaultDevice()!, options: nil) }
        offscreen!.scene = scene
        offscreen!.pointOfView = camera
        return IntroModels.matteSnapshot(offscreen!, scene, width: Int(size.width) * scale, height: Int(size.height) * scale)
    }
}

final class IntroSCNView: SCNView {
    weak var live: IntroLive3D?
    /// Draw at the rate of the display the window is on (60, or 120 on ProMotion), not faster.
    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if let hz = window?.screen?.maximumFramesPerSecond { preferredFramesPerSecond = hz }
    }
    override func layout() { super.layout(); live?.setSize(bounds.size) }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
}

struct IntroSceneView: NSViewRepresentable {
    var live: IntroLive3D
    func makeNSView(context: Context) -> SCNView { live.makeView() }
    func updateNSView(_ view: SCNView, context: Context) {
        live.setSize(view.bounds.size)
        // the display's own rate (60, or 120 on ProMotion), not faster
        if let hz = view.window?.screen?.maximumFramesPerSecond, view.preferredFramesPerSecond != hz { view.preferredFramesPerSecond = hz }
    }
}

private enum IntroImages {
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
        // The same modifiers always (full opacity and scale once the animation is over), so the app's identity never changes.
        TimelineView(.animation(paused: !player.playing)) { _ in
            let d: IntroDestinationPose = {
                guard player.playing else { return IntroDestinationPose(alpha: 1, scale: 1) }
                let t = player.sample(ready: ready, reduced: reduced).t
                return reduced ? IntroDestinationPose(alpha: IntroReducedBeats.standard.destinationAlpha(t), scale: 1) : Intro().destination(at: t)
            }()
            // While it plays the app is never fully clear (0.4%, invisible on the dark ground): SwiftUI keeps it drawn behind
            // the animation, so its first frame doesn't cost a hitch when the transition begins.
            content.opacity(player.playing ? max(d.alpha, 0.004) : 1).scaleEffect(d.scale)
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
        TimelineView(.animation(paused: !player.playing)) { _ in
            let s = player.sample(ready: ready, reduced: reduced)
            let _ = { if IntroPerf.enabled { player.perf.tick("swiftui") } }()
            IntroCanvas(player: player, t: s.t, idle: s.idle, welcome: welcome, tile: player.tileCenter, reduced: reduced)
        }
        .contentShape(Rectangle())
        .accessibilityHidden(true)
        .onChange(of: ready, initial: true) { _, r in player.readyNow = r }
        .task { await player.run(reduced: reduced) }
    }
}

private struct IntroCanvas: View {
    var player: IntroPlayer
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
                    if Snapshot.active {
                        // a picture of the 3D scene at this exact time (a snapshot can't capture the live Metal view)
                        Image(decorative: player.live().picture(t: t, size: size), scale: 2).resizable().frame(width: size.width, height: size.height)
                    } else {
                        IntroSceneView(live: player.live()).allowsHitTesting(false)
                    }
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

        // The pieces' shadows and halos, and the pixel pieces (crisp squares a few points each, with a soft dark shadow). The
        // eleven 3D objects are SceneKit's, drawn above this layer and below the icon; only their shadow is here.
        for p in f.pieces where p.alpha > 0.002 {
            let pos = CGPoint(x: center.x + p.position.x, y: center.y + p.position.y)
            let item = IntroBurst.catalog[p.sprite]
            let halo = (item.model ? p.side * 0.55 : p.cell * 6.5)
            ctx.fill(Path(ellipseIn: CGRect(x: pos.x - halo, y: pos.y - halo, width: halo * 2, height: halo * 2)),
                     with: .radialGradient(Gradient(colors: [sage.opacity(0.16 * p.alpha), sage.opacity(0)]), center: pos, startRadius: 0, endRadius: halo))
            if item.model {
                let r = p.side * 0.42
                let sc = CGPoint(x: pos.x, y: pos.y + p.side * 0.1)
                ctx.fill(Path(ellipseIn: CGRect(x: sc.x - r, y: sc.y - r, width: r * 2, height: r * 2)),
                         with: .radialGradient(Gradient(colors: [Color.black.opacity(0.5 * p.alpha), Color.black.opacity(0)]), center: sc, startRadius: r * 0.2, endRadius: r))
                continue
            }
            var c = ctx
            c.translateBy(x: pos.x, y: pos.y)
            c.rotate(by: .radians(p.rotation))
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
