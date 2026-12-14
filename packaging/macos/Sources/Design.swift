import AppKit
import CoreText
import SwiftUI

// GlassGames' materials, as glassgames.dev has them: a matte graphite ground lit from above, raised graphite panels,
// commands in a well in the mark's sage, and one silver key. The studio's own colours stay in the studio.

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xff) / 255, green: Double((hex >> 8) & 0xff) / 255, blue: Double(hex & 0xff) / 255, opacity: alpha)
    }
}

enum GG {
    static let page = Color(hex: 0x0e0f11)
    static let edge = Color(hex: 0x08080a)
    static let ink = Color(hex: 0xe6e5ea)
    static let ink2 = Color(hex: 0xa3a2ac)
    static let ink3 = Color(hex: 0x74737d)
    /// Commands, and what is done: the mark's sage.
    static let sage = Color(hex: 0xa9c8bc)
    /// What waits on the person.
    static let amber = Color(hex: 0xd9b56c)
    /// The engine and membership's accent: warm gold, as the "Warden" half of GlassWarden's wordmark has it.
    static let gold = Color(hex: 0xf0c15c)
    static let well = Color(hex: 0x0a0a0c)
    /// Ink cut into silver.
    static let engraved = Color(hex: 0x131316)

    static let silver = LinearGradient(stops: [
        .init(color: Color(hex: 0xf8f9fb), location: 0),
        .init(color: Color(hex: 0xe3e5ec), location: 0.44),
        .init(color: Color(hex: 0xc3c7d2), location: 0.56),
        .init(color: Color(hex: 0xd6d9e2), location: 1),
    ], startPoint: .top, endPoint: .bottom)

    /// The wordmark's polish: bright on top, a darker band below the middle, lit again at the foot.
    static let silverText = LinearGradient(stops: [
        .init(color: .white, location: 0),
        .init(color: Color(hex: 0xe2e5ee), location: 0.40),
        .init(color: Color(hex: 0x9da3b3), location: 0.64),
        .init(color: Color(hex: 0xcfd3de), location: 1),
    ], startPoint: .top, endPoint: .bottom)

    static let graphite = LinearGradient(colors: [Color(hex: 0x232428), Color(hex: 0x1b1c1f)], startPoint: .top, endPoint: .bottom)

    static let mono = Font.system(size: 12, weight: .regular, design: .monospaced)

    /// Quantico Bold, for the wordmark only (SIL OFL, in Resources/fonts with its license).
    static func registerFonts() {
        guard let dir = Bundle.main.resourceURL?.appendingPathComponent("fonts") else { return }
        for f in (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] where f.pathExtension == "woff" {
            CTFontManagerRegisterFontsForURL(f as CFURL, .process, nil)
        }
    }

    static var markImage: NSImage? {
        Bundle.main.url(forResource: "mark", withExtension: "png").flatMap(NSImage.init(contentsOf:))
    }
}

/// The ground: graphite, a soft light from above, darker toward the foot.
struct SceneGround: View {
    var body: some View {
        ZStack {
            GG.page
            RadialGradient(colors: [Color.white.opacity(0.085), Color.white.opacity(0)], center: UnitPoint(x: 0.5, y: -0.12), startRadius: 0, endRadius: 520)
            LinearGradient(colors: [Color.clear, GG.edge.opacity(0.85)], startPoint: UnitPoint(x: 0.5, y: 0.55), endPoint: .bottom)
        }
        .ignoresSafeArea()
    }
}

/// A raised graphite panel: lit along its top edge, cut out of the ground by a dark rim. Chosen, the rim turns silver.
struct Raised: ViewModifier {
    var radius: CGFloat = 14
    var chosen = false

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content.background {
            shape
                .fill(LinearGradient(colors: [Color(hex: chosen ? 0x232429 : 0x1c1d21), Color(hex: 0x141518)], startPoint: .top, endPoint: .bottom))
                .overlay {
                    shape.strokeBorder(
                        LinearGradient(colors: chosen
                            ? [Color.white.opacity(0.85), Color(hex: 0xc3c7d2).opacity(0.5), Color.white.opacity(0.35)]
                            : [Color.white.opacity(0.11), Color.white.opacity(0.025), Color.black.opacity(0.3)],
                            startPoint: .top, endPoint: .bottom),
                        lineWidth: chosen ? 1.25 : 1
                    )
                }
                .background { shape.inset(by: -1).fill(GG.edge) }
                .shadow(color: .black.opacity(0.55), radius: 16, y: 12)
                .shadow(color: chosen ? Color(hex: 0xe2e5ee).opacity(0.16) : .clear, radius: 18)
        }
    }
}

/// A well cut into the panel: where commands and typed answers go.
struct Well: ViewModifier {
    var radius: CGFloat = 10

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        content.background {
            shape
                .fill(GG.well.shadow(.inner(color: .black.opacity(0.8), radius: 5, x: 0, y: 3)))
                .overlay { shape.strokeBorder(LinearGradient(colors: [Color.black.opacity(0.5), Color.white.opacity(0.06)], startPoint: .top, endPoint: .bottom), lineWidth: 1) }
        }
    }
}

extension View {
    func raised(radius: CGFloat = 14, chosen: Bool = false) -> some View { modifier(Raised(radius: radius, chosen: chosen)) }
    func well(radius: CGFloat = 10) -> some View { modifier(Well(radius: radius)) }
}

/// The one key that matters on each step: a slab of polished silver, lit from above, rimmed; it goes down when pressed.
struct SilverKey: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
        configuration.label
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(GG.engraved)
            .padding(.horizontal, 20)
            .frame(minHeight: 34)
            .background {
                ZStack {
                    shape.fill(GG.silver)
                    shape.fill(RadialGradient(colors: [Color.white.opacity(0.9), Color.white.opacity(0)], center: UnitPoint(x: 0.3, y: -0.7), startRadius: 0, endRadius: 80))
                    shape.strokeBorder(LinearGradient(colors: [Color.white, Color.white.opacity(0), Color.black.opacity(0.14)], startPoint: .top, endPoint: .bottom), lineWidth: 1)
                }
                .background { shape.inset(by: -1).fill(Color.black.opacity(0.75)) }
                .shadow(color: .black.opacity(0.5), radius: 1.5, y: configuration.isPressed ? 0.5 : 2)
                .shadow(color: .black.opacity(configuration.isPressed ? 0.3 : 0.6), radius: 12, y: configuration.isPressed ? 4 : 9)
                .shadow(color: Color(hex: 0xe2e5ee).opacity(enabled ? 0.18 : 0), radius: 16)
            }
            .brightness(configuration.isPressed ? -0.05 : 0)
            .offset(y: configuration.isPressed ? 1 : 0)
            .opacity(enabled ? 1 : 0.4)
            .contentShape(shape)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// Every other key: a graphite cap with a lit top edge.
struct GraphiteKey: ButtonStyle {
    var compact = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        let shape = RoundedRectangle(cornerRadius: compact ? 7 : 10, style: .continuous)
        configuration.label
            .font(.system(size: compact ? 12 : 13.5, weight: .medium))
            .foregroundStyle(GG.ink)
            .padding(.horizontal, compact ? 11 : 18)
            .frame(minHeight: compact ? 26 : 34)
            .background {
                shape.fill(GG.graphite)
                    .overlay { shape.strokeBorder(Color.white.opacity(configuration.isPressed ? 0.02 : 0.08), lineWidth: 1) }
                    .background { shape.inset(by: -1).fill(GG.edge) }
                    .shadow(color: .black.opacity(0.4), radius: 2, y: configuration.isPressed ? 0 : 2)
            }
            .brightness(configuration.isPressed ? -0.04 : 0)
            .offset(y: configuration.isPressed ? 1 : 0)
            .opacity(enabled ? 1 : 0.4)
            .contentShape(shape)
    }
}

/// A plain text key, for "Skip" and the like.
struct QuietKey: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(configuration.isPressed ? GG.ink : GG.ink2)
            .contentShape(Rectangle())
    }
}

/// Silver struck into a rounded tile, the step's symbol engraved in it.
struct MetalTile: View {
    var symbol: String
    var size: CGFloat = 58

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.26, style: .continuous)
        ZStack {
            shape.fill(GG.silver)
            shape.fill(RadialGradient(colors: [Color.white.opacity(0.95), Color.white.opacity(0)], center: UnitPoint(x: 0.3, y: -0.5), startRadius: 0, endRadius: size))
            shape.strokeBorder(LinearGradient(colors: [Color.white, Color.white.opacity(0), Color.black.opacity(0.18)], startPoint: .top, endPoint: .bottom), lineWidth: 1)
            Image(systemName: symbol)
                .font(.system(size: size * 0.4, weight: .semibold))
                .foregroundStyle(LinearGradient(colors: [Color(hex: 0x24262b), Color(hex: 0x4b4f58)], startPoint: .top, endPoint: .bottom))
                .shadow(color: .white.opacity(0.75), radius: 0, x: 0, y: 1)
        }
        .frame(width: size, height: size)
        .background { shape.inset(by: -1).fill(Color.black.opacity(0.7)) }
        .shadow(color: .black.opacity(0.65), radius: 16, y: 11)
        .accessibilityHidden(true)
    }
}

/// The hat and its prompt on a silver tile, as the site's hero has it.
struct MarkTile: View {
    var size: CGFloat = 104

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: size * 0.235, style: .continuous)
        ZStack {
            shape.fill(GG.silver)
            shape.fill(RadialGradient(colors: [Color.white.opacity(0.9), Color.white.opacity(0)], center: UnitPoint(x: 0.3, y: -0.6), startRadius: 0, endRadius: size * 1.1))
            shape.strokeBorder(LinearGradient(colors: [Color.white, Color.white.opacity(0), Color.black.opacity(0.15)], startPoint: .top, endPoint: .bottom), lineWidth: 1)
            if let img = GG.markImage {
                Image(nsImage: img).resizable().interpolation(.high).aspectRatio(contentMode: .fit).frame(width: size * 0.7, height: size * 0.7)
            }
        }
        .frame(width: size, height: size)
        .background { shape.inset(by: -1).fill(Color.black.opacity(0.7)) }
        .shadow(color: .black.opacity(0.8), radius: 26, y: 18)
        .accessibilityHidden(true)
    }
}

struct Wordmark: View {
    var size: CGFloat = 44

    var body: some View {
        Text("GLASSGAMES")
            .font(.custom("Quantico-Bold", size: size))
            .kerning(size * 0.06)
            .foregroundStyle(GG.silverText)
            .shadow(color: .black.opacity(0.6), radius: 0, y: -1)
            .shadow(color: .black.opacity(0.5), radius: 12, y: 8)
            .accessibilityLabel("GlassGames")
    }
}

/// Where the person is: a silver bar for this step, graphite pips for the rest.
struct StepPips: View {
    var count: Int
    var at: Int

    var body: some View {
        HStack(spacing: 6) {
            ForEach(0..<count, id: \.self) { i in
                Capsule()
                    .fill(i == at ? AnyShapeStyle(GG.silver) : AnyShapeStyle(i < at ? GG.ink3 : Color(hex: 0x2e2f35)))
                    .frame(width: i == at ? 22 : 7, height: 7)
                    .overlay { Capsule().strokeBorder(Color.black.opacity(0.6), lineWidth: 0.5) }
            }
        }
        .animation(.smooth(duration: 0.3), value: at)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Step \(at + 1) of \(count)")
    }
}

/// A step's state, as a mark: done in sage, waiting on you in amber, not yet as an empty ring, left out as a dash.
struct StatusMark: View {
    var status: String
    var busy = false

    var body: some View {
        Group {
            if busy {
                ProgressView().controlSize(.small).tint(GG.ink2)
            } else {
                switch status {
                case "done": Image(systemName: "checkmark.circle.fill").foregroundStyle(GG.sage)
                case "blocked": Image(systemName: "exclamationmark.circle.fill").foregroundStyle(GG.amber)
                case "skipped": Image(systemName: "minus.circle").foregroundStyle(GG.ink3)
                default: Image(systemName: "circle").foregroundStyle(GG.ink3)
                }
            }
        }
        .font(.system(size: 16, weight: .medium))
        .frame(width: 20, height: 20)
        .accessibilityLabel(busy ? "running" : status)
    }
}

/// A command as it is typed, in a well, with a key that copies it.
struct CommandWell: View {
    var text: String
    @State private var copied = false

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Text(text)
                .font(GG.mono)
                .foregroundStyle(GG.sage)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(copied ? "Copied" : "Copy") {
                NSPasteboard.general.clearContents()
                NSPasteboard.general.setString(text, forType: .string)
                copied = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.6) { copied = false }
            }
            .buttonStyle(GraphiteKey(compact: true))
        }
        .padding(12)
        .well()
    }
}
