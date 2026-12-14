// Renders the startup animation's 3D pieces into rotation sprite sheets, for platforms that can't render them live (the Mac
// app builds the same objects at runtime, see Sources/IntroModels.swift and IntroView.swift):
//
//   packaging/macos/render-intro-3d.sh [OUT_DIR] [only,these,names]
//
// OUT_DIR defaults to assets/intro: one NAME.png per object (FRAMES frames of a full tumble, COLS across, each FRAME px
// square, transparent) and sheets.json with the counts. The objects, materials and studio are IntroModels', rendered
// offscreen with Metal.
import AppKit
import Metal
import SceneKit

let frames = 96, cols = 12, frameSize = 144, renderScale = 2

@main
struct RenderIntro3D {
    @MainActor static func main() throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../..").standardized
        let out = URL(fileURLWithPath: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : root.appendingPathComponent("assets/intro").path)
        let only: Set<String> = CommandLine.arguments.count > 2 ? Set(CommandLine.arguments[2].split(separator: ",").map(String.init)) : []
        try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let renderer = SCNRenderer(device: MTLCreateSystemDefaultDevice()!, options: nil)
        let px = frameSize * renderScale
        var names: [String] = []
        for name in IntroBurst.models where only.isEmpty || only.contains(name) {
            let (scene, camera) = IntroModels.studio()
            let rig = IntroModels.rig(name)
            scene.rootNode.addChildNode(rig.holder)
            renderer.scene = scene; renderer.pointOfView = camera
            let rows = (frames + cols - 1) / cols
            let sheet = CGContext(data: nil, width: cols * frameSize, height: rows * frameSize, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            sheet.interpolationQuality = .high
            for i in 0..<frames {
                rig.spin.eulerAngles.y = CGFloat(Double(i) / Double(frames) * 2 * Double.pi)
                let img = IntroModels.matteSnapshot(renderer, scene, width: px, height: px)
                sheet.draw(img, in: CGRect(x: (i % cols) * frameSize, y: (rows - 1 - i / cols) * frameSize, width: frameSize, height: frameSize))
            }
            let file = out.appendingPathComponent("\(name).png")
            try NSBitmapImageRep(cgImage: sheet.makeImage()!).representation(using: .png, properties: [:])!.write(to: file)
            // Smaller, still lossless (a palette would band and shimmer): ImageMagick, if it is here, recompresses the sheet.
            if let magick = ["/opt/homebrew/bin/magick", "/usr/local/bin/magick"].first(where: { FileManager.default.isExecutableFile(atPath: $0) }) {
                let p = Process(); p.executableURL = URL(fileURLWithPath: magick)
                p.arguments = [file.path, "-define", "png:compression-level=9", "-define", "png:compression-strategy=1", "-strip", file.path]
                try? p.run(); p.waitUntilExit()
            }
            names.append(name)
            print("rendered \(name)")
        }
        if only.isEmpty {
            let meta: [String: Any] = ["frames": frames, "cols": cols, "frame": frameSize, "items": names,
                "note": "Rotation sheets of the startup animation's 3D pieces, one full tumble about a tilted vertical axis, frame i at angle i/frames of a turn, row by row. The Mac app renders the same objects live and does not bundle these. A port without a 3D API can draw them: pick the frame from the piece's tumble angle and blend adjacent frames (96 frames is dense enough that a nearest-frame pick steps at half the display rate and looks laggy), or render live with its own 3D API from the geometry in packaging/macos/Sources/IntroModels.swift."]
            try JSONSerialization.data(withJSONObject: meta, options: [.prettyPrinted, .sortedKeys]).write(to: out.appendingPathComponent("sheets.json"))
        }
    }
}
