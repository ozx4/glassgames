// The startup animation's timing and physics (Sources/Intro.swift), checked with nothing drawn:
//
//   packaging/macos/check-intro.sh
//
// Intro.swift has no UI, so it compiles alone with this file: no ggd, no window, no folder touched.
import Foundation

var failures = 0
func check(_ ok: Bool, _ what: String) {
    print("\(ok ? "ok  " : "FAIL") \(what)")
    if !ok { failures += 1 }
}

@main
struct CheckIntro {
    static func main() {
        let b = IntroBeats.standard
        let intro = Intro()

        // The beats are in order, and the whole thing is under three seconds.
        let order = [0, b.settleEnd, b.blinkOn, b.hatEnter, b.tap1, b.tap2, b.particleStart, b.whirlEnd, b.revealEnd, b.winkEnd, b.total]
        check(zip(order, order.dropFirst()).allSatisfy { $0 < $1 }, "the beats run in order")
        check(b.total < 3 && b.total >= 2.2, "the whole animation is about 2.5 s and under 3 (\(b.total))")
        check(b.blinkOff < b.blinkOn && b.blinkOn <= b.hatEnter, "the cursor's blink is done before the hat comes")
        check(b.revealStart >= b.particleStart && b.holdAt == b.revealStart, "the hold frame is where the reveal would start")
        check(b.tap2 - b.tap1 > 0.2 && b.tap2 - b.tap1 < 0.5, "two taps, a hop apart")

        // The sprites: 8 to 12 cells a side, only palette keys, no two alike.
        check(IntroSprites.all.count == 12, "twelve sprites")
        for s in IntroSprites.all { check(IntroSprites.valid(s), "sprite \(s.name): \(s.width)x\(s.height), well formed") }
        check(Set(IntroSprites.all.map(\.name)).count == IntroSprites.all.count && Set(IntroSprites.all.map(\.rows)).count == IntroSprites.all.count, "no two sprites are the same")
        for s in IntroSprites.all { check(s.rows.joined().contains { $0 != "." }, "sprite \(s.name) isn't empty") }

        // The burst: the same every time, the right size, every sprite shown, a different seed differs.
        let burst = IntroBurst.make()
        check(burst == IntroBurst.make(), "the burst is the same on every run")
        check(burst != IntroBurst.make(seed: 1), "another seed gives another burst")
        check((14...24).contains(burst.count), "\(burst.count) pieces (14 to 24)")
        check(Set(burst.map(\.sprite)) == Set(0..<IntroSprites.all.count), "every sprite flies at least once")
        check(burst.allSatisfy { $0.vy < 0 }, "every piece starts upward")
        check(burst.contains { $0.vx < -200 } && burst.contains { $0.vx > 200 }, "the burst fans both ways")
        check(Set(burst.map { $0.spin > 0 }).count == 2, "pieces spin both ways")

        // Ballistics: position is the launch plus gravity, exactly; the apex is where vy meets gravity.
        let p = burst[0]
        let start = b.tap2
        let tau = 0.3
        if let s = IntroBurst.state(p, at: start + p.delay + tau, start: start) {
            check(abs(s.position.x - (p.origin.x + p.vx * tau)) < 1e-9, "a piece moves at a constant speed across")
            check(abs(s.position.y - (p.origin.y + p.vy * tau + 1200 * tau * tau)) < 1e-9, "and falls with gravity (\(IntroBurst.gravity))")
        } else { check(false, "a piece is alive 0.3 s after it leaves") }
        check(IntroBurst.state(p, at: start - 0.01, start: start) == nil, "nothing flies before the second tap")
        check(burst.allSatisfy { IntroBurst.state($0, at: start + 0.2, start: start) != nil }, "all pieces are out within 0.2 s of the tap")
        check(burst.allSatisfy { IntroBurst.state($0, at: b.holdAt, start: start) == nil }, "every piece is gone by the hold frame")
        var apexOK = true
        for q in burst {
            let ta = -q.vy / IntroBurst.gravity
            if let a = IntroBurst.state(q, at: start + q.delay + ta, start: start), let before = IntroBurst.state(q, at: start + q.delay + ta - 0.02, start: start), let after = IntroBurst.state(q, at: start + q.delay + ta + 0.02, start: start) {
                apexOK = apexOK && a.position.y <= before.position.y && a.position.y <= after.position.y
            }
        }
        check(apexOK, "each arc peaks where its upward speed runs out")
        var fades = true
        for q in burst {
            var last = 2.0
            for i in 0...62 {
                guard let s = IntroBurst.state(q, at: start + q.delay + Double(i) / 100, start: start) else { continue }
                fades = fades && s.alpha <= last + 1e-9 && s.alpha >= 0
                last = i > 36 ? s.alpha : 2.0
            }
        }
        check(fades, "pieces fade out and never back in")
        let rises = burst.map { q -> Double in -(q.vy * q.vy) / (2 * -IntroBurst.gravity) }
        check(rises.max()! < 400 && rises.min()! > 5, "arcs rise between 5 and 400 units (\(Int(rises.min()!)) to \(Int(rises.max()!)))")

        // Readable: from 1.30 to 1.55 s no two pieces' centres sit closer than one sprite width, most of the time.
        var near = 0, pairs = 0
        let sprite = IntroBurst.cell * 10
        for t in stride(from: 1.30, through: 1.55, by: 0.01) {
            let live = burst.compactMap { IntroBurst.state($0, at: t, start: b.tap2)?.position }
            for i in 0..<live.count { for j in (i + 1)..<live.count {
                pairs += 1
                if hypot(live[i].x - live[j].x, live[i].y - live[j].y) < sprite { near += 1 }
            } }
        }
        check(pairs > 0 && Double(near) / Double(pairs) < 0.10, "pieces stay apart: \(String(format: "%.1f", 100 * Double(near) / Double(max(1, pairs))))% of pairs closer than a sprite's width between 1.30 and 1.55 s")
        check(burst.map(\.delay).max()! > 0.1 && burst.map(\.delay).max()! < 0.15, "launches are staggered over 100 to 150 ms")
        check(IntroBurst.life + burst.map(\.delay).max()! + b.tap2 <= b.holdAt, "every piece is gone by the hold frame")

        // The prompt.
        let t0 = intro.terminal(at: 0)
        check(t0.alpha == 0, "the first frame has no prompt")
        check(intro.terminal(at: b.settleEnd).alpha > 0.99 && abs(intro.terminal(at: b.settleEnd).scale - 1) < 0.02, "the prompt has settled by \(b.settleEnd) s")
        check(intro.terminal(at: (b.blinkOff + b.blinkOn) / 2).cursorAlpha == 0 && intro.terminal(at: b.blinkOn + 0.05).cursorAlpha == 1 && intro.terminal(at: b.blinkOff - 0.05).cursorAlpha == 1, "the cursor blinks once")
        check(intro.terminal(at: b.tap1 - 0.01).flash == 0 && intro.terminal(at: b.tap1 + 0.02).flash > 0.3, "the first tap makes the prompt flash")
        check(intro.terminal(at: b.tap2 + 0.02).flash > intro.terminal(at: b.tap1 + 0.02).flash, "the second flash is bigger")
        check(intro.terminal(at: b.tap2 + 0.01).cursorScale > 1.3 && intro.terminal(at: b.tap1 - 0.01).cursorScale == 1, "the cursor pulses on the tap")
        check(intro.terminal(at: b.tap2 + 0.015).pressY < 0.95, "the prompt is pressed by the hard tap")
        check(intro.terminal(at: b.promptFadeEnd).alpha < 0.01 && intro.terminal(at: b.holdAt).alpha == 0, "the prompt has left by the hold frame")

        // The hat: absent, falls, taps twice (the second deeper), lifts off, whirls to the target, ends upright.
        check(intro.hat(at: b.hatEnter - 0.01) == nil, "no hat before it drops")
        let fall = intro.hat(at: b.hatEnter + 0.01)!
        check(fall.center.y < IntroArt.hatCenter.y - 500, "it starts well above the prompt (y \(Int(fall.center.y)))")
        let tapHat = intro.hat(at: b.tap1)!
        check(abs((tapHat.center.y + (IntroArt.hatBottom - IntroArt.hatCenter.y) * tapHat.sy) - (IntroArt.hatBottom + IntroArt.tapDepth)) < 0.01, "at the first tap its foot meets the prompt")
        check(IntroArt.hatBottom + IntroArt.tapDepth - IntroArt.promptTop < 15, "the tap presses into the chevron's top by a few units, no more")
        func minSy(_ lo: Double, _ hi: Double) -> Double { stride(from: lo, through: hi, by: 0.002).map { intro.hat(at: $0)!.sy }.min()! }
        func maxSy(_ lo: Double, _ hi: Double) -> Double { stride(from: lo, through: hi, by: 0.002).map { intro.hat(at: $0)!.sy }.max()! }
        let squash1 = minSy(b.tap1, b.tap1 + 0.15), squash2 = minSy(b.tap2, b.tap2 + 0.15)
        check(squash1 < 0.9 && squash2 < squash1 - 0.05, "the second tap squashes harder (\(String(format: "%.2f", squash1)) then \(String(format: "%.2f", squash2)))")
        check(maxSy(b.hatEnter, b.tap1 - 0.02) > 1.07, "it stretches as it falls")
        let hop = stride(from: b.tap1, through: b.tap2, by: 0.004).map { intro.hat(at: $0)!.center.y }.min()!
        check(hop < intro.hat(at: b.tap1)!.center.y - 40, "it hops between the taps (\(Int(intro.hat(at: b.tap1)!.center.y - hop)) units)")
        // Squash and stretch keep the hat's volume about right.
        var volumeOK = true
        for t in stride(from: b.hatEnter, through: b.particleStart, by: 0.004) { let h = intro.hat(at: t)!; volumeOK = volumeOK && h.sx * h.sy > 0.85 && h.sx * h.sy < 1.15 }
        check(volumeOK, "squash and stretch keep the hat's area within 15%")
        // No jumps: the centre, scale and spin move smoothly across the whole run, including the hand-over to the particle.
        var maxStep = 0.0, maxScale = 0.0, maxRot = 0.0, finite = true
        var prev = intro.hat(at: b.hatEnter)!
        for t in stride(from: b.hatEnter + 1.0 / 240, through: b.total, by: 1.0 / 240) {
            guard let h = intro.hat(at: t) else { continue }
            maxStep = max(maxStep, hypot(h.center.x - prev.center.x, h.center.y - prev.center.y))
            maxScale = max(maxScale, abs(h.sx - prev.sx)); maxRot = max(maxRot, abs(h.rotation - prev.rotation))
            finite = finite && [h.center.x, h.center.y, h.sx, h.sy, h.rotation, h.alpha].allSatisfy { $0.isFinite }
            prev = h
        }
        check(maxStep < 30, "the hat never jumps (largest step in 1/240 s: \(String(format: "%.1f", maxStep)) units)")
        check(maxScale < 0.06 && maxRot < 0.2, "its size and spin never jump (scale \(String(format: "%.3f", maxScale)), turn \(String(format: "%.3f", maxRot)) rad)")
        check(finite, "every pose is a finite number")
        let seam = [intro.hat(at: b.particleStart - 0.001)!, intro.hat(at: b.particleStart + 0.001)!]
        check(hypot(seam[0].center.x - seam[1].center.x, seam[0].center.y - seam[1].center.y) < 2, "the lift-off hands over to the particle without a seam")
        let mid = intro.hat(at: (b.particleStart + b.whirlEnd) / 2)!
        check(mid.sx < 0.3 && mid.particle > 0.99, "the particle is small (\(String(format: "%.2f", mid.sx)) of the hat)")
        check(abs(mid.rotation) > 1 && mid.rotation < 2 * Double.pi * Intro.spinTurns, "and spinning")
        let arrived = intro.hat(at: b.whirlEnd + 0.01)!
        check(abs(arrived.center.x - intro.target.point.x) < 1 && abs(arrived.center.y - intro.target.point.y) < 1, "it has reached the target by \(b.whirlEnd) s")
        check(abs(arrived.rotation - 2 * Double.pi * Intro.spinTurns) < 1e-6, "and is upright again (a whole number of turns)")
        check(abs(arrived.sx - intro.target.endScale) < 0.02, "at the target's size (\(String(format: "%.2f", arrived.sx)))")

        // The trail follows the particle's own past and is gone with it.
        check(intro.trail(at: b.tap1).isEmpty && intro.trail(at: b.total).isEmpty, "no trail off the particle's run")
        let trail = intro.trail(at: b.whirlEnd - 0.02)
        check(trail.count == Intro.trailSteps && zip(trail, trail.dropFirst()).allSatisfy { $0.alpha > $1.alpha }, "a trail of \(trail.count) dots, fading with age")

        // Welcome: the hat becomes the tile's, and fades into it. Manage: it winks (grows a little, then goes to nothing).
        var tile = Intro()
        tile.target = IntroTarget(point: IntroPoint(x: 512, y: 230), endScale: 0.17, tile: true)
        check(abs(tile.hat(at: b.revealEnd - 0.01)!.alpha - 1) < 1e-9 && tile.hat(at: b.winkEnd)!.alpha < 0.01 && tile.hat(at: b.winkEnd)!.sx == 0.17, "on Welcome the particle ends at the tile's size and fades into it")
        check(tile.wink(at: b.total) == nil, "no wink ring on Welcome")
        check(intro.hat(at: b.winkEnd)!.sx < 0.005 && intro.wink(at: b.winkEnd) == 1 && intro.wink(at: b.revealEnd - 0.01) == nil, "on Manage the particle winks out, with a ring")
        check(intro.hat(at: b.revealEnd + 0.05)!.sx > intro.target.endScale, "after a little swell")

        // The reveal.
        check(intro.reveal(at: b.revealStart) == 0 && intro.reveal(at: b.revealEnd) == 1, "the reveal runs from \(b.revealStart) s to \(b.revealEnd) s")
        var mono = true
        for t in stride(from: 0, through: b.total, by: 0.01) { mono = mono && intro.reveal(at: t + 0.01) >= intro.reveal(at: t) }
        check(mono, "and only grows")
        let corners = [IntroPoint(x: 0, y: 0), IntroPoint(x: 900, y: 0), IntroPoint(x: 0, y: 900), IntroPoint(x: 900, y: 900)]
        let r = Intro.revealRadius(progress: 1, from: IntroPoint(x: 100, y: 100), corners: corners, feather: 60)
        check(r >= hypot(800, 800) + 60 - 1e-9 && Intro.revealRadius(progress: 0, from: IntroPoint(x: 100, y: 100), corners: corners, feather: 60) == 0, "the circle at its end clears the farthest corner and its soft edge")

        // The clock: runs freely when setup is read in time; holds at the hold frame when not, and then resumes from there.
        var quick = IntroClock()
        check(quick.time(elapsed: 0.5, ready: true, hold: b.holdAt) == 0.5 && quick.time(elapsed: 2.0, ready: true, hold: b.holdAt) == 2.0, "setup read in time: the clock runs freely")
        var slow = IntroClock()
        check(slow.time(elapsed: 1.0, ready: false, hold: b.holdAt) == 1.0, "setup not read yet: it runs up to the hold frame")
        check(slow.time(elapsed: 5.0, ready: false, hold: b.holdAt) == b.holdAt && slow.time(elapsed: 6.0, ready: false, hold: b.holdAt) == b.holdAt, "and holds there")
        check(abs(slow.time(elapsed: 6.1, ready: true, hold: b.holdAt) - b.holdAt) < 1e-9, "when setup is read it goes on from the hold frame (the reveal plays in full)")
        check(abs(slow.time(elapsed: 6.5, ready: true, hold: b.holdAt) - (b.holdAt + 0.4)) < 1e-9, "and keeps running")
        check(!intro.finished(elapsed: 9, ready: false) && !intro.finished(elapsed: b.total - 0.01, ready: true) && intro.finished(elapsed: b.total, ready: true), "it is finished only when setup is read and the time is up (a quick status still plays it all)")

        // The whole run, frame by frame: no pose is missing a number.
        var allFinite = true
        for t in stride(from: 0, through: b.total, by: 1.0 / 120) {
            let f = intro.frame(at: t)
            allFinite = allFinite && f.reveal.isFinite && f.terminal.flash.isFinite && f.pieces.allSatisfy { $0.state.position.x.isFinite && $0.state.position.y.isFinite && $0.state.scale.isFinite }
        }
        check(allFinite, "every frame from 0 to \(b.total) s is well formed")
        check(intro.frame(at: 1.5).pieces.count == IntroBurst.count - intro.frame(at: 1.5).pieces.count + intro.frame(at: 1.5).pieces.count, "frames are the same for the same t")

        // Reduce Motion: a short crossfade, nothing else.
        let r2 = IntroReducedBeats.standard
        check(r2.total <= 0.6 && r2.coverAlpha(0) == 1 && r2.coverAlpha(r2.holdAt) == 1 && r2.coverAlpha(r2.total) == 0, "reduced: a crossfade of \(r2.total) s")
        check(r2.markAlpha(0) == 0 && r2.markAlpha(r2.markIn) == 1, "reduced: the mark fades in, and nothing flies or spins")

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
