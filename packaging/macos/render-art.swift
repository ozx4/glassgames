// Draws the Mac app's pictures from the mark (assets/emblem/mark-sage.svg), so none of them is kept as a binary:
//
//   swift packaging/macos/render-art.swift OUT_DIR
//
// writes OUT_DIR/mark.png (the hat, for the welcome tile), hat.png, chevron.png and cursor.png (the startup animation's layers), OUT_DIR/AppIcon.iconset (the hat on a silver tile, as the
// site's hero has it; iconutil makes AppIcon.icns of it) and OUT_DIR/dmg-background.png and @2x (the disk image's window).
import AppKit

let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../..").standardized
let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "dist/mac-art")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
guard let mark = NSImage(contentsOf: root.appendingPathComponent("assets/emblem/mark-sage.svg")) else { fatalError("can't read the mark") }

func color(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: a)
}

func png(_ w: Int, _ h: Int, _ to: URL, _ draw: (CGContext) -> Void) {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    let g = NSGraphicsContext(bitmapImageRep: rep)!
    g.imageInterpolation = .high
    NSGraphicsContext.current = g
    draw(g.cgContext)
    NSGraphicsContext.restoreGraphicsState()
    try! rep.representation(using: .png, properties: [:])!.write(to: to)
}

func drawMark(in r: CGRect) {
    let s = mark.size, k = min(r.width / s.width, r.height / s.height)
    mark.draw(in: CGRect(x: r.midX - s.width * k / 2, y: r.midY - s.height * k / 2, width: s.width * k, height: s.height * k))
}

/// glassgames.dev's silver: bright on top, a darker band below the middle, lit again at the foot.
let silver = NSGradient(colorsAndLocations: (color(0xd6d9e2), 0), (color(0xc3c7d2), 0.44), (color(0xe3e5ec), 0.56), (color(0xf8f9fb), 1))!

// The hat alone.
png(512, 512, out.appendingPathComponent("mark.png")) { _ in drawMark(in: CGRect(x: 0, y: 0, width: 512, height: 512)) }

// The startup animation's layers (Sources/Intro.swift, IntroView.swift): the hat, the prompt's chevron and its cursor, each
// on the mark's own 420 x 640 canvas at 2x so they register when drawn at one rect. They are cut from the mark's own SVG, so
// the paths, the gradients and the sage outline are the artwork's: the hat is the first group, the prompt the second, and
// the cursor is the prompt's last square, clipped (not redrawn) so it keeps the prompt's gradient.
let svgText = try String(contentsOf: root.appendingPathComponent("assets/emblem/mark-sage.svg"), encoding: .utf8)
let promptOpen = "</g><g transform=\"translate(50.70 104.50) scale(1.5)\" fill=\"url(#st)\">"
let hatOpen = "<g transform=\"translate(19 3) scale(0.82)\">"
guard let promptAt = svgText.range(of: promptOpen), let hatAt = svgText.range(of: hatOpen), svgText.contains("</defs>") else { fatalError("the mark's layout changed: re-split it in render-art.swift") }
let head = String(svgText[..<hatAt.lowerBound])                                 // svg, defs, the outer group's opening
let hatGroup = String(svgText[hatAt.lowerBound..<promptAt.lowerBound]) + "</g>"  // the hat, closed
let promptPaths = String(svgText[promptAt.upperBound...]).components(separatedBy: "</g>")[0]  // the prompt's paths
func layerSVG(_ body: String, clip: (x: Double, w: Double)? = nil) -> String {
    guard let c = clip else { return head + body + "</g></svg>" }
    // The clip sits on a plain group around the prompt, in the outer group's units (the prompt's own x is 50.7 + 1.5 x).
    let defs = head.replacingOccurrences(of: "</defs>", with: "<clipPath id=\"pc\"><rect x=\"\(c.x)\" y=\"60\" width=\"\(c.w)\" height=\"70\"/></clipPath></defs>")
    return defs + "<g clip-path=\"url(#pc)\"><g transform=\"translate(50.70 104.50) scale(1.5)\" fill=\"url(#st)\">" + body + "</g></g></g></svg>"
}
func layer(_ name: String, _ svg: String) {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("gg-layer-\(name).svg")
    try! svg.write(to: tmp, atomically: true, encoding: .utf8)
    guard let img = NSImage(contentsOf: tmp) else { fatalError("can't read layer \(name)") }
    png(840, 1280, out.appendingPathComponent("\(name).png")) { _ in img.draw(in: CGRect(x: 0, y: 0, width: 840, height: 1280)) }
    try? FileManager.default.removeItem(at: tmp)
}
layer("hat", layerSVG(hatGroup))
layer("chevron", layerSVG(promptPaths, clip: (30, 30.6)))   // the five squares: the prompt's own x up to 6.6
layer("cursor", layerSVG(promptPaths, clip: (60.6, 40)))   // the underscore, from the prompt's own x 7.8

// The icon: the hat on a silver tile in the Mac's icon grid (an 824-point body on a 1024 canvas).
func icon(_ px: Int) -> (CGContext) -> Void {
    { cg in
        let k = CGFloat(px) / 1024
        cg.scaleBy(x: k, y: k)
        let body = CGRect(x: 100, y: 100, width: 824, height: 824)
        let shape = NSBezierPath(roundedRect: body, xRadius: 185, yRadius: 185)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = color(0x000000, 0.45)
        shadow.shadowBlurRadius = 28
        shadow.shadowOffset = NSSize(width: 0, height: -14)
        shadow.set()
        color(0x9da3b3).setFill()
        shape.fill()
        NSGraphicsContext.restoreGraphicsState()
        silver.draw(in: shape, angle: 90)
        NSGraphicsContext.saveGraphicsState()
        shape.addClip()
        let lit = NSGradient(colors: [color(0xffffff, 0.85), color(0xffffff, 0)])!
        lit.draw(fromCenter: NSPoint(x: 340, y: 1180), radius: 0, toCenter: NSPoint(x: 340, y: 1180), radius: 760, options: [])
        NSGraphicsContext.restoreGraphicsState()
        let rim = NSBezierPath(roundedRect: body.insetBy(dx: 3, dy: 3), xRadius: 182, yRadius: 182)
        rim.lineWidth = 6
        color(0xffffff, 0.9).setStroke()
        NSGraphicsContext.saveGraphicsState()
        NSBezierPath(rect: CGRect(x: 0, y: 512, width: 1024, height: 512)).addClip()
        rim.stroke()
        NSGraphicsContext.restoreGraphicsState()
        drawMark(in: body.insetBy(dx: 130, dy: 110))
    }
}
let set = out.appendingPathComponent("AppIcon.iconset")
try FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
for pt in [16, 32, 128, 256, 512] {
    png(pt, pt, set.appendingPathComponent("icon_\(pt)x\(pt).png"), icon(pt))
    png(pt * 2, pt * 2, set.appendingPathComponent("icon_\(pt)x\(pt)@2x.png"), icon(pt * 2))
}

// The disk image's window (640 × 400 points): brushed silver, lit from above, with an engraved arrow from the app to
// Applications and one line under it. Light, so Finder's dark icon labels read on it.
func background(_ scale: Int) -> (CGContext) -> Void {
    { cg in
        let k = CGFloat(scale)
        cg.scaleBy(x: k, y: k)
        let all = CGRect(x: 0, y: 0, width: 640, height: 400)
        NSGradient(colors: [color(0xc9ccd4), color(0xe9ebf0), color(0xf6f7f9)])!.draw(in: all, angle: 90)
        NSGradient(colors: [color(0xffffff, 0.7), color(0xffffff, 0)])!.draw(fromCenter: NSPoint(x: 320, y: 470), radius: 0, toCenter: NSPoint(x: 320, y: 470), radius: 420, options: [])
        // Brushing: faint horizontal grain.
        var seed: UInt64 = 7
        for y in stride(from: 0.0, to: 400.0, by: 1.0 / k) {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            let a = CGFloat(seed >> 40 & 0xff) / 255 * 0.05
            (seed & 1 == 0 ? color(0xffffff, a) : color(0x000000, a * 0.6)).setFill()
            CGRect(x: 0, y: y, width: 640, height: 1 / k).fill()
        }
        // The arrow, engraved: a dark cut with a lit lower lip. Icons sit at (175, 205) and (465, 205) from the top.
        let y: CGFloat = 400 - 205
        func arrow(_ dy: CGFloat, _ c: NSColor) {
            let p = NSBezierPath()
            p.move(to: NSPoint(x: 262, y: y + dy)); p.line(to: NSPoint(x: 372, y: y + dy))
            p.move(to: NSPoint(x: 356, y: y + 12 + dy)); p.line(to: NSPoint(x: 374, y: y + dy)); p.line(to: NSPoint(x: 356, y: y - 12 + dy))
            p.lineWidth = 3.5; p.lineCapStyle = .round; p.lineJoinStyle = .round
            c.setStroke(); p.stroke()
        }
        arrow(-1, color(0xffffff, 0.9))
        arrow(0, color(0x6b707c))
        let text = "Drag GlassGames to Applications, then open it." as NSString
        let para = NSMutableParagraphStyle(); para.alignment = .center
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .medium), .foregroundColor: color(0x4a4e58), .paragraphStyle: para]
        let lip: [NSAttributedString.Key: Any] = attrs.merging([.foregroundColor: color(0xffffff, 0.85)]) { $1 }
        text.draw(in: CGRect(x: 0, y: 59, width: 640, height: 20), withAttributes: lip)
        text.draw(in: CGRect(x: 0, y: 60, width: 640, height: 20), withAttributes: attrs)
    }
}
png(640, 400, out.appendingPathComponent("dmg-background.png"), background(1))
png(1280, 800, out.appendingPathComponent("dmg-background@2x.png"), background(2))
print("wrote \(out.path): mark.png, AppIcon.iconset, dmg-background.png (+@2x)")
