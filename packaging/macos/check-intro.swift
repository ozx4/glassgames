// The startup animation's timing and physics (Sources/Intro.swift), checked with nothing drawn:
//
//   packaging/macos/check-intro.sh
//
// Intro.swift has no UI, so it compiles alone with this file: no ggd, no window, no folder touched.
import CoreGraphics
import Foundation
import ImageIO

var failures = 0
func check(_ ok: Bool, _ what: String) {
    print("\(ok ? "ok  " : "FAIL") \(what)")
    if !ok { failures += 1 }
}
func f(_ x: Double, _ d: Int = 2) -> String { String(format: "%.\(d)f", x) }

/// Lighting change between each frame and the one `step` on, over the object's interior (so a moving edge doesn't count):
/// the largest change in mean brightness, and the largest 99th-percentile change of 12-pixel tile averages.
func lightingSteps(_ px: [UInt8], width: Int, cols: Int, size: Int, frames: Int, step: Int) -> (Double, Double) {
    func lum(_ frame: Int) -> ([Double], [Double]) {   // brightness over the graphite ground, and alpha
        var l = [Double](repeating: 0, count: size * size), a = [Double](repeating: 0, count: size * size)
        for y in 0..<size { for x in 0..<size {
            let k = (((frame / cols) * size + y) * width + (frame % cols) * size + x) * 4
            let al = Double(px[k + 3]) / 255
            l[y * size + x] = 0.2126 * Double(px[k]) + 0.7152 * Double(px[k + 1]) + 0.0722 * Double(px[k + 2]) + (1 - al) * 15
            a[y * size + x] = al
        } }
        return (l, a)
    }
    func blur(_ v: [Double]) -> [Double] {
        var out = v
        for y in 2..<(size - 2) { for x in 2..<(size - 2) {
            var t = 0.0
            for dy in -2...2 { for dx in -2...2 { t += v[(y + dy) * size + x + dx] } }
            out[y * size + x] = t / 25
        } }
        return out
    }
    var worstMean = 0.0, worstP99 = 0.0
    let all = (0..<frames).map { lum($0) }
    // Tile averages: small details (a pip, an emboss) moving a few pixels average out; a highlight or a shading change over
    // part of a face does not. 16-pixel tiles, or 8, then 4, for thin objects (a sword, a key) that have no room for a big one.
    for tile in [16, 8, 4] {
        let tiles = size / tile
        func tileMeans(_ f: Int) -> ([Double], [Bool]) {
            var m = [Double](repeating: 0, count: tiles * tiles), solid = [Bool](repeating: true, count: tiles * tiles)
            for ty in 0..<tiles { for tx in 0..<tiles {
                var t = 0.0
                for y in 0..<tile { for x in 0..<tile {
                    let q = (ty * tile + y) * size + tx * tile + x
                    t += all[f].0[q]
                    if all[f].1[q] < 0.5 { solid[ty * tiles + tx] = false }
                } }
                m[ty * tiles + tx] = t / Double(tile * tile)
            } }
            return (m, solid)
        }
        let means = (0..<frames).map(tileMeans)
        var any = false
        for i in 0..<frames {
            let j = (i + step) % frames
            var deltas = [Double](), sumA = 0.0, sumB = 0.0
            for q in 0..<(tiles * tiles) where means[i].1[q] && means[j].1[q] {
                deltas.append(abs(means[i].0[q] - means[j].0[q])); sumA += means[i].0[q]; sumB += means[j].0[q]
            }
            guard deltas.count >= 4 else { continue }
            any = true
            deltas.sort()
            worstP99 = max(worstP99, deltas[Int(Double(deltas.count - 1) * 0.99)])
            worstMean = max(worstMean, abs(sumA - sumB) / Double(deltas.count))
        }
        if any { break }
    }
    return (worstMean, worstP99)
}

/// The sheets: counts agree with sheets.json, every frame has transparent edges and something in the middle, nothing is
/// clipped, the loop closes (the last frame leads to the first as smoothly as any other) and the brightness doesn't flicker.
func checkSheets(_ dir: URL) {
    guard let data = try? Data(contentsOf: dir.appendingPathComponent("sheets.json")), let meta = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let frames = meta["frames"] as? Int, let cols = meta["cols"] as? Int, let size = meta["frame"] as? Int, let items = meta["items"] as? [String] else {
        check(false, "sheets.json is readable"); return
    }
    check(items == IntroBurst.models, "sheets.json lists the burst's 3D objects, in order")
    check(frames >= 72 && frames <= 128 && size >= 128 && size <= 192, "\(frames) frames of \(size) px: a tumble of 72 to 128 frames, 128 to 192 px each (2x for about 70 points)")
    var total = 0
    let rows = (frames + cols - 1) / cols
    for name in items {
        let url = dir.appendingPathComponent("\(name).png")
        total += (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil), let img = CGImageSourceCreateImageAtIndex(src, 0, nil) else { check(false, "\(name).png exists and decodes"); continue }
        check(img.width == cols * size && img.height == rows * size, "\(name): the sheet is \(img.width)x\(img.height), \(cols) by \(rows) frames of \(size)")
        var px = [UInt8](repeating: 0, count: img.width * img.height * 4)
        let ctx = CGContext(data: &px, width: img.width, height: img.height, bitsPerComponent: 8, bytesPerRow: img.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
        func at(_ frame: Int, _ x: Int, _ y: Int) -> Int { let fx = (frame % cols) * size + x, fy = (frame / cols) * size + y; return (fy * img.width + fx) * 4 }
        var edgesClear = true, filled = true, clipped = false
        var lum = [Double](), covers = [Double]()
        for i in 0..<frames {
            var cover = 0, sum = 0.0
            for y in 0..<size { for x in 0..<size {
                let k = at(i, x, y), a = Int(px[k + 3])
                if a > 8 { cover += 1; sum += Double(px[k]) + Double(px[k + 1]) + Double(px[k + 2]) }
                if (x < 2 || y < 2 || x >= size - 2 || y >= size - 2) && a > 2 { edgesClear = false }
                if (x < 4 || y < 4 || x >= size - 4 || y >= size - 4) && a > 40 { clipped = true }
            } }
            let c = Double(cover) / Double(size * size)
            covers.append(c); lum.append(cover > 0 ? sum / Double(cover) / 3 : 0)
            if c < 0.03 || c > 0.75 { filled = false }
        }
        check(edgesClear && !clipped, "\(name): every frame has transparent edges and nothing is clipped")
        check(filled, "\(name): every frame holds an object (covering \(Int(covers.min()! * 100))% to \(Int(covers.max()! * 100))% of the frame)")
        // What the eye sees at the burst's real speed: the sheet frame changes at most `k` frames in 1/60 s at the fastest
        // tumble, so compare each frame with the one `k` on (wrapping). Two numbers per step, over the object's own pixels:
        // the change in its mean brightness, and the 99th-percentile change of 12-pixel tile averages (a glint that pops in or out
        // shows here; a highlight sliding a few pixels, or a pip moving, does not).
        let perStep = IntroBurst.fastestTumble * Double(frames) / 60
        let k = max(1, Int(perStep.rounded(.up)))
        let (pop, popLocal) = lightingSteps(px, width: img.width, cols: cols, size: size, frames: frames, step: k)
        // When the frame switches the picture changes by `pop`; at the drawn tumble speed it switches every 1/perStep render
        // frames, so the average change per 1/60 s is `pop` times the frames advanced in that time.
        let mean = pop * min(1, perStep), p99 = popLocal * min(1, perStep)
        check(pop < 9 && popLocal < 25, "\(name): the picture never jumps at a frame switch (mean brightness \(f(pop, 1)), local \(f(popLocal, 1)) of 255; limits 9 and 25)")
        check(mean < 5.0, "\(name): the mean brightness changes at most \(f(mean, 1)) of 255 per 1/60 s at the fastest tumble (limit 5)")
        check(p99 < 12.0, "\(name): no glint pops: the 99th-percentile local change is \(f(p99, 1)) of 255 per 1/60 s (limit 12)")
        var diffs = [Double]()
        for i in 0..<frames {
            let j = (i + 1) % frames
            var d = 0.0
            for y in stride(from: 0, to: size, by: 2) { for x in stride(from: 0, to: size, by: 2) {
                let a = at(i, x, y), b = at(j, x, y)
                d += abs(Double(px[a]) - Double(px[b])) + abs(Double(px[a + 1]) - Double(px[b + 1])) + abs(Double(px[a + 2]) - Double(px[b + 2])) + abs(Double(px[a + 3]) - Double(px[b + 3]))
            } }
            diffs.append(d / Double(size * size / 4) / 4)
        }
        let sorted = diffs.sorted(), median = sorted[sorted.count / 2]
        check(diffs.last! <= 2.2 * max(median, 1) + 3, "\(name): the loop closes (last to first \(f(diffs.last!, 1)); typical step \(f(median, 1)))")
    }
    check(total < 10_000_000, "the sheets are \(f(Double(total) / 1_000_000, 2)) MB in all (under 10)")
}

@main
struct CheckIntro {
    static func main() {
        let b = IntroBeats.standard
        var intro = Intro()
        let welcome = IntroTarget(dx: 0, dy: -190, size: 112, tile: true)

        // The beats are in order; the whole thing is five seconds.
        let order = [0, b.iconIn, b.sweepStart, b.tap, b.burst, b.transition, b.destEnd, b.transitionEnd, b.total]
        check(zip(order, order.dropFirst()).allSatisfy { $0 < $1 }, "the beats run in order")
        check(abs(b.total - 5.0) < 0.01, "five seconds in all (\(b.total))")
        check(b.sweepEnd <= b.tap + 0.15 && b.iconInEnd <= b.sweepEnd, "the icon is in before its sweep ends, and the sweep is over by the tap")
        check(b.stagger >= 0.15 && b.stagger <= 0.25, "pieces leave over \(Int(b.stagger * 1000)) ms (150 to 250)")
        check(b.holdAt == b.transition, "the hold frame is just before the transition")

        // The sprites: one family, 8 to 12 cells a side, only palette keys, none empty, none alike.
        check(IntroSprites.all.count == 4, "four pixel sprites (the 2D half: heart, star, note, block)")
        for s in IntroSprites.all { check(IntroSprites.valid(s), "sprite \(s.name): \(s.width)x\(s.height), well formed") }
        check(Set(IntroSprites.all.map(\.name)).count == 4 && Set(IntroSprites.all.map(\.rows)).count == 4, "no two sprites are the same")
        check(IntroSprites.all.allSatisfy { $0.rows.joined().contains { $0 != "." } }, "no sprite is empty")
        let used = Set(IntroSprites.all.flatMap { Array($0.rows.joined()) }.filter { $0 != "." })
        check(used.isSubset(of: Set(IntroSprites.palette.keys)) && IntroSprites.palette.count == 12, "one palette: sage, silver, gold and rose with a shade and a light each (\(IntroSprites.palette.count) colours)")
        check(IntroSprites.all.allSatisfy { Set($0.rows.joined().filter { $0 != "." }).count <= 7 }, "no sprite uses more than seven colours")

        // The burst: the same every time, 16 to 20 pieces, every sprite shown, round the whole circle.
        let burst = IntroBurst.make()
        check(burst == IntroBurst.make(), "the burst is the same on every run")
        check(burst != IntroBurst.make(seed: 1), "another seed gives another burst")
        check((16...20).contains(burst.count), "\(burst.count) pieces (16 to 20)")
        check(Set(burst.map(\.sprite)) == Set(0..<IntroBurst.catalog.count), "every item flies at least once, pixel and 3D")
        let threeD = burst.filter { IntroBurst.catalog[$0.sprite].model }.count
        check((12...14).contains(threeD) && (3...5).contains(burst.count - threeD), "\(threeD) of the \(burst.count) pieces are 3D and \(burst.count - threeD) are pixel art (12 to 14, and 3 to 5)")
        check(IntroBurst.models.count == 11 && Set(IntroBurst.models).count == 11, "eleven 3D objects")
        check(zip(burst, burst.dropFirst() + [burst[0]]).allSatisfy { $0.sprite != $1.sprite && (IntroBurst.catalog[$0.sprite].model || IntroBurst.catalog[$1.sprite].model) }, "neighbours differ, and no two pixel pieces sit together")
        let turns = burst.map { ($0.angle.truncatingRemainder(dividingBy: 2 * .pi) + 2 * .pi).truncatingRemainder(dividingBy: 2 * .pi) }.sorted()
        let gaps = zip(turns, turns.dropFirst() + [turns[0] + 2 * .pi]).map { $1 - $0 }
        check(gaps.max()! < 2 * 2 * .pi / Double(burst.count), "they spread evenly round all 360 degrees (largest gap \(f(gaps.max()! * 180 / .pi, 0)) degrees)")
        check(burst.contains { sin($0.angle) < -0.7 } && burst.contains { sin($0.angle) > 0.7 } && burst.contains { cos($0.angle) < -0.7 } && burst.contains { cos($0.angle) > 0.7 }, "up, down, left and right all have pieces")
        let delays = burst.map(\.delay)
        check(delays.max()! >= 0.15 && delays.max()! <= 0.25 && delays.min()! < 0.03, "launches are staggered over \(Int(delays.max()! * 1000)) ms")
        check(burst.allSatisfy { p in
            let item = IntroBurst.catalog[p.sprite]
            let side = item.model ? IntroBurst.modelSide * p.size : IntroBurst.cell * p.size * Double(max(IntroSprites.all[item.spriteIndex].width, IntroSprites.all[item.spriteIndex].height))
            return side >= 44 && side <= 90
        }, "pieces are 44 to 90 points across (3D frames \(Int(IntroBurst.modelSide * 0.92)) to \(Int(IntroBurst.modelSide * 1.2)), with the object about 85% of it)")
        let start = b.burst
        // Drag, not gravity: the speed only falls, the distance only grows, and the direction never changes.
        var drag = true, outward = true
        for p in burst {
            var lastD = -1.0, lastSpeed = Double.infinity
            for i in 0...200 {
                let t = start + p.delay + Double(i) * 0.012
                guard let s = IntroBurst.state(p, at: t, start: start), let n = IntroBurst.state(p, at: t + 0.012, start: start) else { continue }
                let d = hypot(s.position.x, s.position.y), speed = hypot(n.position.x - s.position.x, n.position.y - s.position.y) / 0.012
                drag = drag && speed <= lastSpeed + 1e-6
                outward = outward && d >= lastD
                lastSpeed = speed; lastD = d
            }
        }
        check(drag, "each piece only slows down: a fast launch and smooth deceleration, no arcs")
        check(outward, "and only moves outward")
        let fastest = burst.map { $0.distance / IntroBurst.drag }.min()!
        check(fastest > 450, "the launch is fast (slowest piece leaves at \(Int(fastest)) points a second)")
        // Visible: full opacity for at least 1.2 s, then a fade; none behind the icon once the burst has settled.
        var full = true, fades = true, clear = true
        for p in burst {
            var last = 2.0
            for i in 0...300 {
                let tau = Double(i) * 0.01
                guard let s = IntroBurst.state(p, at: start + p.delay + tau, start: start) else { continue }
                if tau >= 0.15 && tau <= 1.2 { full = full && s.alpha > 0.999 }
                if tau > 1.2 { fades = fades && s.alpha <= last + 1e-9; last = s.alpha }
                if tau > 0.8 { clear = clear && hypot(s.position.x, s.position.y) > Intro.iconSize / 2 + 26 }
            }
        }
        check(full, "every piece stays fully opaque for at least 1.2 s")
        check(fades, "then only fades")
        check(clear, "after the first 0.8 s none is hidden behind the icon")
        check(burst.allSatisfy { IntroBurst.state($0, at: start + $0.delay + IntroBurst.life + 0.01, start: start) == nil }, "each is gone at its life's end")
        check(burst.allSatisfy { IntroBurst.state($0, at: b.transitionEnd, start: start) == nil }, "the last drifts out before the transition is over")
        var near = 0, pairs = 0
        let width = 50.0
        for t in stride(from: 2.4, through: b.transition, by: 0.05) {
            let live = burst.compactMap { IntroBurst.state($0, at: t, start: start)?.position }
            for i in 0..<live.count { for j in (i + 1)..<live.count {
                pairs += 1
                if hypot(live[i].x - live[j].x, live[i].y - live[j].y) < width * 0.9 { near += 1 }
            } }
        }
        check(pairs > 0 && near == 0, "once settled (2.4 s to the transition) no two pieces touch (\(near) of \(pairs) pairs closer than 90% of a sprite)")
        // The 3D pieces tumble continuously: the sheet position moves by a fraction of a frame at 1/240 s, never a jump.
        var maxFrame = 0.0, wraps = 0
        for p in burst where IntroBurst.catalog[p.sprite].model {
            var last: Double?
            for i in 0...600 {
                guard let s = IntroBurst.state(p, at: start + p.delay + Double(i) / 240, start: start) else { continue }
                if let l = last { var d = abs(s.turn - l); if d > 0.5 { d = 1 - d; wraps += 1 }; maxFrame = max(maxFrame, d * 96) }
                last = s.turn
            }
        }
        check(maxFrame < 0.2, "a 3D piece's frame (of 96) never steps more than \(f(maxFrame, 3)) of a sheet frame in 1/240 s (nearest frame, no blending of two different highlights)")
        check(wraps > 0 && burst.contains { $0.tumbleRate > 0 } && burst.contains { $0.tumbleRate < 0 }, "they tumble round both ways, past the loop's end and back to its start")
        check(burst.allSatisfy { abs($0.tumbleRate) >= 0.15 && abs($0.tumbleRate) <= 0.32 }, "slow enough that a highlight can't sweep an object in a few frames, fast enough to read as a tumble (0.15 to 0.32 turns a second, \(Int(IntroBurst.fastestTumble * 96 / 60 * 100) / 100) of a frame per 1/60 s at most)")

        // A narrower window pulls them in, a wide one lets them out.
        check(Intro.reach(width: 620, height: 700) < Intro.reach(width: 936, height: 900) && Intro.reach(width: 620, height: 700) >= 0.6, "a narrow window gets a closer burst")
        // Held: they float, gently and smoothly.
        let p0 = burst[0], held0 = IntroBurst.state(p0, at: b.holdAt, start: start)!, held1 = IntroBurst.state(p0, at: b.holdAt, start: start, idle: 0.01)!, held2 = IntroBurst.state(p0, at: b.holdAt, start: start, idle: 1.5)!
        check(hypot(held0.position.x - held1.position.x, held0.position.y - held1.position.y) < 0.2, "held pieces start to float with no jump")
        check(hypot(held0.position.x - held2.position.x, held0.position.y - held2.position.y) < 6, "and float by a few points only")

        // The icon.
        check(intro.icon(at: 0).alpha == 0 && intro.icon(at: b.iconIn).alpha == 0, "the first frames are the dark ground alone")
        check(intro.icon(at: b.iconInEnd).alpha > 0.999, "the icon is fully in by \(b.iconInEnd) s")
        let inA = stride(from: b.iconIn, through: b.iconInEnd, by: 0.01).map { intro.icon(at: $0).alpha }
        check(zip(inA, inA.dropFirst()).allSatisfy { $0 <= $1 }, "it fades in, monotonically")
        check(inA[inA.count / 2] > 0.8, "with an ease-out: most of the way in by the middle of its fade (\(f(inA[inA.count / 2])))")
        check(abs(intro.icon(at: b.iconIn).size / Intro.iconSize - 0.96) < 0.01 && abs(intro.icon(at: b.tap - 0.01).size - Intro.iconSize) < 0.5, "it settles from 0.96 to full size")
        check(intro.icon(at: b.sweepStart - 0.01).sweep == nil && intro.icon(at: (b.sweepStart + b.sweepEnd) / 2).sweep != nil && intro.icon(at: b.sweepEnd + 0.01).sweep == nil, "one sweep of light, between \(b.sweepStart) s and \(b.sweepEnd) s")
        let sw = stride(from: b.sweepStart + 0.01, to: b.sweepEnd, by: 0.01).compactMap { intro.icon(at: $0).sweep }
        check(zip(sw, sw.dropFirst()).allSatisfy { $0 < $1 } && sw.first! < 0.05 && sw.last! > 0.95, "the sweep crosses the tile once, left to right")
        let press = intro.icon(at: b.tap + b.tapDown).size / Intro.iconSize
        check(abs(press - 0.93) < 0.005, "the tap presses to 0.93 (\(f(press, 3))) in \(Int(b.tapDown * 1000)) ms")
        let after = stride(from: b.tap + b.tapDown, through: b.tap + 1.2, by: 0.004).map { intro.icon(at: $0).size / Intro.iconSize }
        check(after.max()! > 1.003 && after.max()! < 1.02, "it springs back with one small overshoot (\(f(after.max()!, 4)))")
        check(abs(intro.icon(at: b.tap + 1.2).size - Intro.iconSize) < 0.1, "and settles")
        var crossings = 0
        for (x, y) in zip(after, after.dropFirst()) where (x - 1) * (y - 1) < 0 && abs(x - 1) > 0.0004 && abs(y - 1) > 0.0004 { crossings += 1 }
        check(crossings <= 3, "with no wobble beyond it (\(crossings) crossings)")
        check(intro.icon(at: b.tap).ring == nil && intro.icon(at: b.tap + b.tapDown + 0.3).ring != nil && intro.icon(at: b.tap + 1.2).ring == nil, "a ring of light goes out at the tap and ends")
        let rings = stride(from: b.tap + b.tapDown + 0.01, to: b.tap + 1.0, by: 0.01).compactMap { intro.icon(at: $0).ring }
        check(zip(rings, rings.dropFirst()).allSatisfy { $0.radius < $1.radius && $0.alpha > $1.alpha } && rings.first!.radius > Intro.iconSize / 2, "it expands from the tile's edge and fades")
        check(intro.icon(at: b.tap + b.tapDown + 0.05).glow > intro.icon(at: b.tap - 0.1).glow, "the light behind the tile brightens on the tap")

        // Welcome: the icon lands exactly on the tile (same place, same size), continuously.
        intro.target = welcome
        let end = intro.icon(at: b.transitionEnd)
        check(abs(end.size - 112) < 1e-9 && abs(end.dx - welcome.dx) < 1e-9 && abs(end.dy - welcome.dy) < 1e-9 && end.alpha > 0.999, "on Welcome it ends on the tile: same position, same size, fully opaque")
        check(abs(intro.icon(at: b.transition).size - Intro.iconSize) < 0.5 && intro.icon(at: b.transition).dx == 0, "and leaves from the middle at \(b.transition) s")
        let mv = stride(from: b.transition, through: b.transitionEnd, by: 0.01).map { intro.icon(at: $0).dy }
        check(zip(mv, mv.dropFirst()).allSatisfy { $0 >= $1 }, "its move is monotone")
        // Manage: a small swell, then gone.
        let manage = Intro()
        check(manage.icon(at: b.transitionEnd).alpha < 0.001 && manage.icon(at: b.transition + 0.4).size > Intro.iconSize, "over Manage it swells a little and dissolves")
        let dis = stride(from: b.transition, through: b.transitionEnd, by: 0.005).map { manage.icon(at: $0).alpha }
        check(zip(dis, dis.dropFirst()).allSatisfy { $0 >= $1 }, "its dissolve is monotone")

        // The app behind it.
        check(manage.destination(at: b.transition) == IntroDestinationPose(alpha: 0, scale: 1.02), "the app is dark and a touch larger before the transition")
        check(manage.destination(at: b.destEnd).alpha > 0.999 && abs(manage.destination(at: b.destEnd).scale - 1) < 1e-9, "and fully there, at 1.0, by \(b.destEnd) s")
        let dst = stride(from: b.transition, through: b.destEnd, by: 0.005).map { manage.destination(at: $0) }
        check(zip(dst, dst.dropFirst()).allSatisfy { $0.alpha <= $1.alpha && $0.scale >= $1.scale }, "it fades up and settles, monotonically")
        check(manage.destination(at: 0).alpha == 0 && manage.destination(at: b.total).alpha == 1 && manage.destination(at: b.total).scale == 1, "dark through the burst, whole at the end")

        // Smooth: nothing jumps, anywhere in the run, at 1/240 s.
        var maxSize = 0.0, maxMove = 0.0, maxAlpha = 0.0, maxPiece = 0.0, maxPieceAlpha = 0.0, maxDest = 0.0
        var prev = intro.frame(at: 0)
        for t in stride(from: 1.0 / 240, through: b.total, by: 1.0 / 240) {
            let cur = intro.frame(at: t)
            maxSize = max(maxSize, abs(cur.icon.size - prev.icon.size))
            maxMove = max(maxMove, hypot(cur.icon.dx - prev.icon.dx, cur.icon.dy - prev.icon.dy))
            maxAlpha = max(maxAlpha, abs(cur.icon.alpha - prev.icon.alpha))
            maxDest = max(maxDest, abs(cur.destination.alpha - prev.destination.alpha) + abs(cur.destination.scale - prev.destination.scale))
            for p in intro.pieces {
                if let c = IntroBurst.state(p, at: t, start: b.burst), let q = IntroBurst.state(p, at: t - 1.0 / 240, start: b.burst) {
                    maxPiece = max(maxPiece, hypot(c.position.x - q.position.x, c.position.y - q.position.y)); maxPieceAlpha = max(maxPieceAlpha, abs(c.alpha - q.alpha))
                }
            }
            prev = cur
        }
        check(maxSize < 1.0, "the icon's size never jumps (largest step in 1/240 s: \(f(maxSize)) points)")
        check(maxMove < 2.5, "nor its position (\(f(maxMove)) points)")
        check(maxAlpha < 0.02 && maxDest < 0.02 && maxPieceAlpha < 0.05, "nor any fade (icon \(f(maxAlpha, 3)), app \(f(maxDest, 3)), pieces \(f(maxPieceAlpha, 3)))")
        check(maxPiece < 4.5, "no piece ever steps more than \(f(maxPiece)) points in 1/240 s (about \(Int(maxPiece * 60)) points a second at the start: fast, smooth)")

        // The clock: runs freely in time; holds at the transition when setup isn't read, and then goes on from there.
        var quick = IntroClock()
        check(quick.time(elapsed: 0.5, ready: true, hold: b.holdAt) == 0.5 && quick.time(elapsed: 4.0, ready: true, hold: b.holdAt) == 4.0 && quick.idle == 0, "setup read in time: the clock runs freely")
        var slow = IntroClock()
        check(slow.time(elapsed: 1.0, ready: false, hold: b.holdAt) == 1.0 && slow.time(elapsed: 3.0, ready: false, hold: b.holdAt) == 3.0, "setup not read yet: it runs up to the hold frame")
        check(slow.time(elapsed: 5.0, ready: false, hold: b.holdAt) == b.holdAt && abs(slow.idle - 1.6) < 1e-9, "and holds there (the pieces keep floating: held for \(f(slow.idle)) s)")
        check(slow.time(elapsed: 6.0, ready: false, hold: b.holdAt) == b.holdAt && abs(slow.idle - 2.6) < 1e-9, "for as long as it takes")
        check(abs(slow.time(elapsed: 6.1, ready: true, hold: b.holdAt) - b.holdAt) < 1e-9, "when setup is read it goes on from the hold frame")
        check(abs(slow.time(elapsed: 6.6, ready: true, hold: b.holdAt) - (b.holdAt + 0.5)) < 1e-9 && slow.idle > 2.6, "and keeps running, the float continuing so nothing snaps back")
        check(!intro.finished(elapsed: 9, ready: false) && !intro.finished(elapsed: b.total - 0.01, ready: true) && intro.finished(elapsed: b.total, ready: true), "it is finished only when setup is read and the time is up (a quick status still plays it all)")

        // The whole run: every number is a number.
        var finite = true
        for t in stride(from: 0, through: b.total, by: 1.0 / 120) {
            let fr = intro.frame(at: t, idle: 0.3, reach: 0.8)
            finite = finite && [fr.icon.size, fr.icon.dx, fr.icon.dy, fr.icon.alpha, fr.icon.glow, fr.destination.alpha, fr.destination.scale].allSatisfy { $0.isFinite }
                && fr.pieces.allSatisfy { [$0.position.x, $0.position.y, $0.rotation, $0.cell, $0.alpha].allSatisfy { $0.isFinite } }
        }
        check(finite, "every frame from 0 to \(b.total) s is well formed")

        // Reduce Motion: a plain crossfade of about 0.6 s.
        let r = IntroReducedBeats.standard
        check(abs(r.total - 0.6) < 0.01 && r.destinationAlpha(0) == 0 && r.destinationAlpha(r.total) == 1 && r.iconAlpha(r.holdAt) > 0.99 && r.iconAlpha(r.total) == 0, "reduced: the icon fades in, the app fades up through it, \(r.total) s")

        // The 3D sheets: committed assets (assets/intro), so builds don't render and another platform can use them.
        if let dir = ProcessInfo.processInfo.environment["GG_INTRO_ASSETS"] {
            checkSheets(URL(fileURLWithPath: dir))
        } else {
            check(false, "GG_INTRO_ASSETS names assets/intro (check-intro.sh sets it)")
        }

        print(failures == 0 ? "all passed" : "\(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }
}
