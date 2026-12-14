// Draws what the Windows installer shows, from the mark (assets/emblem/mark-sage.svg) and LICENSE, so none of it is
// kept as a binary:
//
//   swift packaging/windows/render-art.swift OUT_DIR
//
// OUT_DIR/dialog.bmp (493 × 312, the first and last pages: a graphite panel with the mark on the left, light silver
// where Windows writes the text), banner.bmp (493 × 58, the top of the other pages), splash.bmp (440 × 264, GlassGames
// Setup's splash), glassgames.ico (16 to 256) and License.rtf (the Apache-2.0 text, for the license page).
import AppKit

let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../..").standardized
let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "dist/win-art")
try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
guard let mark = NSImage(contentsOf: root.appendingPathComponent("assets/emblem/mark-sage.svg")) else { fatalError("can't read the mark") }

func color(_ hex: UInt32, _ a: CGFloat = 1) -> NSColor {
    NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: a)
}

func bitmap(_ w: Int, _ h: Int, _ draw: () -> Void) -> NSBitmapImageRep {
    let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    let g = NSGraphicsContext(bitmapImageRep: rep)!
    g.imageInterpolation = .high
    NSGraphicsContext.current = g
    draw()
    NSGraphicsContext.restoreGraphicsState()
    return rep
}

/// A 24-bit BMP, bottom-up, as the installer's dialogs want it (no alpha).
func writeBMP(_ rep: NSBitmapImageRep, _ to: URL) {
    let w = rep.pixelsWide, h = rep.pixelsHigh, row = (w * 3 + 3) & ~3
    var d = Data()
    func u16(_ v: Int) { d.append(contentsOf: [UInt8(v & 0xff), UInt8(v >> 8 & 0xff)]) }
    func u32(_ v: Int) { d.append(contentsOf: [UInt8(v & 0xff), UInt8(v >> 8 & 0xff), UInt8(v >> 16 & 0xff), UInt8(v >> 24 & 0xff)]) }
    d.append(contentsOf: Array("BM".utf8)); u32(54 + row * h); u32(0); u32(54)
    u32(40); u32(w); u32(h); u16(1); u16(24); u32(0); u32(row * h); u32(2835); u32(2835); u32(0); u32(0)
    for y in stride(from: h - 1, through: 0, by: -1) {
        var line = [UInt8](repeating: 0, count: row)
        for x in 0..<w {
            let c = rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
            line[x * 3] = UInt8((c.blueComponent * 255).rounded())
            line[x * 3 + 1] = UInt8((c.greenComponent * 255).rounded())
            line[x * 3 + 2] = UInt8((c.redComponent * 255).rounded())
        }
        d.append(contentsOf: line)
    }
    try! d.write(to: to)
}

func drawMark(in r: CGRect) {
    let s = mark.size, k = min(r.width / s.width, r.height / s.height)
    mark.draw(in: CGRect(x: r.midX - s.width * k / 2, y: r.midY - s.height * k / 2, width: s.width * k, height: s.height * k))
}

/// glassgames.dev's silver, bottom to top for NSGradient's 90°.
let silver = NSGradient(colorsAndLocations: (color(0xd6d9e2), 0), (color(0xc3c7d2), 0.44), (color(0xe3e5ec), 0.56), (color(0xf8f9fb), 1))!

/// The mark on a small silver tile, as the site's hero has it.
func tile(_ r: CGRect) {
    let radius = r.width * 0.235
    let shape = NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius)
    NSGraphicsContext.saveGraphicsState()
    let shadow = NSShadow(); shadow.shadowColor = color(0, 0.55); shadow.shadowBlurRadius = r.width * 0.12; shadow.shadowOffset = NSSize(width: 0, height: -r.width * 0.06)
    shadow.set(); color(0x9da3b3).setFill(); shape.fill()
    NSGraphicsContext.restoreGraphicsState()
    silver.draw(in: shape, angle: 90)
    color(0x000000, 0.6).setStroke(); shape.lineWidth = 1; shape.stroke()
    drawMark(in: r.insetBy(dx: r.width * 0.16, dy: r.width * 0.13))
}

/// Faint horizontal grain, brushed metal.
func grain(_ r: CGRect, light: Bool) {
    var seed: UInt64 = 11
    var y = r.minY
    while y < r.maxY {
        seed = seed &* 6364136223846793005 &+ 1442695040888963407
        let a = CGFloat(seed >> 40 & 0xff) / 255 * (light ? 0.05 : 0.035)
        (seed & 1 == 0 ? color(0xffffff, a) : color(0x000000, a * 0.7)).setFill()
        CGRect(x: r.minX, y: y, width: r.width, height: 1).fill()
        y += 1
    }
}

func registerQuantico() -> NSFont? {
    let f = root.appendingPathComponent("packaging/macos/Resources/fonts/Quantico-Bold.woff")
    CTFontManagerRegisterFontsForURL(f as CFURL, .process, nil)
    return NSFont(name: "Quantico-Bold", size: 15)
}

// The first and last pages: graphite with the mark and the wordmark on the left; light silver where Windows writes.
let dialog = bitmap(493, 312) {
    let panel = CGRect(x: 0, y: 0, width: 164, height: 312)
    NSGradient(colors: [color(0x0b0c0e), color(0x16171a), color(0x1d1e22)])!.draw(in: panel, angle: 90)
    NSGradient(colors: [color(0xffffff, 0.09), color(0xffffff, 0)])!.draw(fromCenter: NSPoint(x: 82, y: 360), radius: 0, toCenter: NSPoint(x: 82, y: 360), radius: 230, options: [])
    grain(panel, light: false)
    tile(CGRect(x: 42, y: 152, width: 80, height: 80))
    if let q = registerQuantico() {
        let para = NSMutableParagraphStyle(); para.alignment = .center
        let word = NSAttributedString(string: "GLASSGAMES", attributes: [.font: q, .kern: 1.6, .foregroundColor: color(0xe2e5ee), .paragraphStyle: para])
        word.draw(in: CGRect(x: 0, y: 112, width: 164, height: 22))
        let line = NSAttributedString(string: "Build. Model. Play.", attributes: [.font: NSFont.systemFont(ofSize: 10, weight: .medium), .foregroundColor: color(0xa3a2ac), .paragraphStyle: para])
        line.draw(in: CGRect(x: 0, y: 94, width: 164, height: 14))
    }
    // The edge between the panel and the page, lit on its right.
    color(0x000000, 0.8).setFill(); CGRect(x: 163, y: 0, width: 1, height: 312).fill()
    let page = CGRect(x: 164, y: 0, width: 329, height: 312)
    NSGradient(colors: [color(0xeceef2), color(0xf8f9fb)])!.draw(in: page, angle: 90)
    grain(page, light: true)
}
writeBMP(dialog, out.appendingPathComponent("dialog.bmp"))

// The top of the other pages: light silver, the mark at the right.
let banner = bitmap(493, 58) {
    let all = CGRect(x: 0, y: 0, width: 493, height: 58)
    NSGradient(colors: [color(0xe3e5ec), color(0xf8f9fb)])!.draw(in: all, angle: 90)
    grain(all, light: true)
    tile(CGRect(x: 441, y: 9, width: 40, height: 40))
    color(0x000000, 0.18).setFill(); CGRect(x: 0, y: 0, width: 493, height: 1).fill()
}
writeBMP(banner, out.appendingPathComponent("banner.bmp"))

// The setup's splash (GlassGames Setup, setup.wxs), shown alone on the desktop while it starts: the graphite panel of
// the first page, wider, with the tile, the wordmark and the line under it.
let splash = bitmap(440, 264) {
    let all = CGRect(x: 0, y: 0, width: 440, height: 264)
    NSGradient(colors: [color(0x0b0c0e), color(0x16171a), color(0x1d1e22)])!.draw(in: all, angle: 90)
    NSGradient(colors: [color(0xffffff, 0.1), color(0xffffff, 0)])!.draw(fromCenter: NSPoint(x: 220, y: 330), radius: 0, toCenter: NSPoint(x: 220, y: 330), radius: 260, options: [])
    grain(all, light: false)
    tile(CGRect(x: 180, y: 128, width: 80, height: 80))
    if let q = registerQuantico() {
        let para = NSMutableParagraphStyle(); para.alignment = .center
        let word = NSAttributedString(string: "GLASSGAMES", attributes: [.font: q.withSize(19), .kern: 2, .foregroundColor: color(0xe2e5ee), .paragraphStyle: para])
        word.draw(in: CGRect(x: 0, y: 84, width: 440, height: 26))
        let line = NSAttributedString(string: "Build. Model. Play.", attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .medium), .foregroundColor: color(0xa3a2ac), .paragraphStyle: para])
        line.draw(in: CGRect(x: 0, y: 64, width: 440, height: 16))
    }
    // Its edge: dark outside, a lit line along the top, so it reads as one piece on any desktop.
    color(0x000000).setFill()
    for r in [CGRect(x: 0, y: 0, width: 440, height: 1), CGRect(x: 0, y: 263, width: 440, height: 1), CGRect(x: 0, y: 0, width: 1, height: 264), CGRect(x: 439, y: 0, width: 1, height: 264)] { r.fill() }
    color(0xffffff, 0.14).setFill(); CGRect(x: 1, y: 262, width: 438, height: 1).fill()
}
writeBMP(splash, out.appendingPathComponent("splash.bmp"))

// The icon: the mark on a silver tile, in the sizes Windows asks for (16 to 256, with the in-between ones the shell uses at
// other scales: 20, 24, 40). 256 is a PNG entry; the smaller ones are classic 32-bit DIB entries, which every Windows
// reader takes (resource compilers, the installer's ARP, the title bar). The app and both installers use this one file.
func dib(_ rep: NSBitmapImageRep) -> Data {
    let px = rep.pixelsWide
    var d = Data()
    func u16(_ v: Int) { d.append(contentsOf: [UInt8(v & 0xff), UInt8(v >> 8 & 0xff)]) }
    func u32(_ v: Int) { d.append(contentsOf: [UInt8(v & 0xff), UInt8(v >> 8 & 0xff), UInt8(v >> 16 & 0xff), UInt8(v >> 24 & 0xff)]) }
    let maskRow = ((px + 31) / 32) * 4
    u32(40); u32(px); u32(px * 2); u16(1); u16(32); u32(0); u32(px * px * 4 + maskRow * px); u32(0); u32(0); u32(0); u32(0)
    for y in stride(from: px - 1, through: 0, by: -1) {
        for x in 0..<px {
            let c = rep.colorAt(x: x, y: y)!.usingColorSpace(.sRGB)!
            let a = c.alphaComponent
            d.append(contentsOf: [UInt8((c.blueComponent * 255).rounded()), UInt8((c.greenComponent * 255).rounded()), UInt8((c.redComponent * 255).rounded()), UInt8((a * 255).rounded())])
        }
    }
    d.append(Data(count: maskRow * px))
    return d
}
var images: [(Int, Data)] = []
for px in [16, 20, 24, 32, 40, 48, 64, 128, 256] {
    let rep = bitmap(px, px) {
        let inset = CGFloat(px) * 0.06
        tile(CGRect(x: inset, y: inset * 1.4, width: CGFloat(px) - inset * 2, height: CGFloat(px) - inset * 2))
    }
    images.append((px, px >= 256 ? rep.representation(using: .png, properties: [:])! : dib(rep)))
}
var ico = Data([0, 0, 1, 0, UInt8(images.count), 0])
var offset = 6 + 16 * images.count
for (px, image) in images {
    let n = px >= 256 ? 0 : UInt8(px)
    ico.append(contentsOf: [n, n, 0, 0, 1, 0, 32, 0])
    ico.append(contentsOf: withUnsafeBytes(of: UInt32(image.count).littleEndian, Array.init))
    ico.append(contentsOf: withUnsafeBytes(of: UInt32(offset).littleEndian, Array.init))
    offset += image.count
}
for (_, image) in images { ico.append(image) }
try ico.write(to: out.appendingPathComponent("glassgames.ico"))

// The license page: LICENSE as RTF, one paragraph per blank-line-separated block.
let license = try String(contentsOf: root.appendingPathComponent("LICENSE"), encoding: .utf8).replacingOccurrences(of: "\r\n", with: "\n")
let esc = { (s: String) in s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "{", with: "\\{").replacingOccurrences(of: "}", with: "\\}") }
// A paragraph ends at a blank line (spaces allowed on it).
let blocks = license.split(separator: "\n", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
    .split(separator: "", omittingEmptySubsequences: true)
let paragraphs = blocks.map { $0.joined(separator: " ") }
let rtf = "{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0\\fswiss Segoe UI;}}\\f0\\fs17\n" + paragraphs.map { esc($0) + "\\par\\par\n" }.joined() + "}\n"
try rtf.write(to: out.appendingPathComponent("License.rtf"), atomically: true, encoding: .ascii)
print("wrote \(out.path): dialog.bmp, banner.bmp, splash.bmp, glassgames.ico, License.rtf")
