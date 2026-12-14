import AppKit
import Metal
import SceneKit
import simd

// The startup animation's 3D pieces: eleven invented objects (coin, gem, potion, sword, key, die, controller, chest, shield,
// crystal, scroll) built from SceneKit geometry with physically based materials, and the soft studio that lights them.
// The Mac app builds them live in a transparent SceneKit view (IntroView.swift); render-intro-3d.swift renders the same
// objects into the rotation sprite sheets in assets/intro, for platforms that can't render them live.
//
// The look, in one place: satin (not mirror) metals, lit by a broad soft studio environment only (a position-independent
// light, so every piece looks the same wherever it flies), with a soft knee on the brightest values (a shader modifier on
// every material) so a face turning to the light never jumps to white. Everything here is invented and copies no game.

enum IntroModels {
    /// The tumble axis's tilt for each object (radians, applied round x and z), chosen so no flat face turns to the light all at
    /// once.
    static let tilts: [String: SCNVector3] = [
        "coin": V(-0.6, 0, 0.3), "gem": V(-0.35, 0, 0.1), "potion": V(-0.2, 0, 0.1), "sword": V(-0.25, 0, 0),
        "key": V(-0.3, 0, 0.05), "die": V(-0.4, 0, 0.12), "controller": V(-0.35, 0, 0), "chest": V(-0.3, 0, 0),
        "shield": V(-0.5, 0, -0.2), "crystal": V(-0.2, 0, 0.1), "scroll": V(-0.3, 0, 0.05),
    ]
    static let builders: [String: () -> SCNNode] = [
        "coin": coin, "gem": gem, "potion": potion, "sword": sword, "key": key, "die": die, "controller": controller,
        "chest": chest, "shield": shield, "crystal": crystal, "scroll": scroll,
    ]
    /// An object is scaled to fit a sphere of this radius; the picture frame of a sheet, and the live scale, are
    /// `frameUnits` across it.
    static let radius = 1.12
    static let frameUnits = 2.55

    /// A soft knee on the brightest values: up to 0.7 as they are, then compressed toward 0.9.
    static let toneModifier = """
    float3 c = _output.color.rgb;
    float3 knee = 0.7 + 0.2 * tanh((c - 0.7) / 0.2);
    _output.color.rgb = select(c, knee, c > 0.7);
    """

    // MARK: Helpers

    static func V(_ x: Double, _ y: Double, _ z: Double) -> SCNVector3 { SCNVector3(x, y, z) }
    static func color(_ hex: UInt32, _ a: Double = 1) -> NSColor {
        NSColor(srgbRed: CGFloat((hex >> 16) & 0xff) / 255, green: CGFloat((hex >> 8) & 0xff) / 255, blue: CGFloat(hex & 0xff) / 255, alpha: CGFloat(a))
    }

    static func pbr(_ hex: UInt32, metal: Double = 0, rough: Double = 0.4, emission: UInt32? = nil, alpha: Double = 1) -> SCNMaterial {
        let m = SCNMaterial()
        m.lightingModel = .physicallyBased
        m.diffuse.contents = color(hex)
        m.metalness.contents = metal
        m.roughness.contents = rough
        if let e = emission { m.emission.contents = color(e) }
        if alpha < 1 { m.transparency = CGFloat(alpha); m.transparencyMode = .dualLayer; m.isDoubleSided = true; m.writesToDepthBuffer = true }
        return m
    }
    static let gold = { pbr(0xf0c764, metal: 1, rough: 0.52) }
    static let goldPolished = { pbr(0xf8d277, metal: 1, rough: 0.44) }
    static let steel = { pbr(0xcfd4de, metal: 1, rough: 0.5) }
    static let silver = { pbr(0xdcdfe7, metal: 1, rough: 0.54) }
    static func enamel(_ hex: UInt32, rough: Double = 0.3) -> SCNMaterial { pbr(hex, metal: 0, rough: max(rough, 0.42)) }

    static func node(_ g: SCNGeometry, _ m: SCNMaterial, at p: SCNVector3 = V(0, 0, 0), euler: SCNVector3 = V(0, 0, 0)) -> SCNNode {
        g.materials = [m]
        let n = SCNNode(geometry: g)
        n.position = p
        n.eulerAngles = euler
        return n
    }
    static func group(_ nodes: [SCNNode]) -> SCNNode { let n = SCNNode(); nodes.forEach(n.addChildNode); return n }

    /// A solid of revolution from (radius, y) points, smooth round the axis.
    static func smoothProfile(_ p: [(Double, Double)], _ steps: Int = 6) -> [(Double, Double)] {
        guard p.count > 3 else { return p }
        var out: [(Double, Double)] = []
        for i in 0..<(p.count - 1) {
            let p0 = p[max(0, i - 1)], p1 = p[i], p2 = p[i + 1], p3 = p[min(p.count - 1, i + 2)]
            for k in 0..<steps {
                let t = Double(k) / Double(steps), t2 = t * t, t3 = t2 * t
                func c(_ a: Double, _ b: Double, _ cc: Double, _ d: Double) -> Double { 0.5 * ((2 * b) + (-a + cc) * t + (2 * a - 5 * b + 4 * cc - d) * t2 + (-a + 3 * b - 3 * cc + d) * t3) }
                out.append((max(0, c(p0.0, p1.0, p2.0, p3.0)), c(p0.1, p1.1, p2.1, p3.1)))
            }
        }
        out.append(p[p.count - 1])
        return out
    }

    static func lathe(_ input: [(Double, Double)], segments: Int = 56, flat: Bool = false, smooth: Bool = false) -> SCNGeometry {
        let profile = smooth ? smoothProfile(input) : input
        var verts: [SCNVector3] = [], norms: [SCNVector3] = [], idx: [Int32] = []
        let n = profile.count
        for (j, p) in profile.enumerated() {
            // the profile's normal from its neighbours, rotated out
            let a = profile[max(0, j - 1)], b = profile[min(n - 1, j + 1)]
            var dx = b.0 - a.0, dy = b.1 - a.1
            let l = max(1e-9, hypot(dx, dy)); dx /= l; dy /= l
            for i in 0...segments {
                let th = Double(i) / Double(segments) * 2 * Double.pi
                verts.append(V(p.0 * cos(th), p.1, p.0 * sin(th)))
                norms.append(V(dy * cos(th), -dx, dy * sin(th)))
            }
        }
        for j in 0..<(n - 1) { for i in 0..<segments {
            let a = Int32(j * (segments + 1) + i), b = a + 1, c = a + Int32(segments + 1), d = c + 1
            idx += [a, c, b, b, c, d]
        } }
        if flat { return flatShaded(verts, idx) }
        return SCNGeometry(sources: [SCNGeometrySource(vertices: verts), SCNGeometrySource(normals: norms)], elements: [SCNGeometryElement(indices: idx, primitiveType: .triangles)])
    }

    /// Triangles with their own face normals (faceted), facing away from the origin.
    static func flatShaded(_ v: [SCNVector3], _ idx: [Int32]) -> SCNGeometry {
        var verts: [SCNVector3] = [], norms: [SCNVector3] = [], out: [Int32] = []
        for t in stride(from: 0, to: idx.count, by: 3) {
            let a = v[Int(idx[t])]; var b = v[Int(idx[t + 1])], c = v[Int(idx[t + 2])]
            func sub(_ p: SCNVector3, _ q: SCNVector3) -> (Double, Double, Double) { (Double(p.x - q.x), Double(p.y - q.y), Double(p.z - q.z)) }
            var (u, w) = (sub(b, a), sub(c, a))
            var nx = u.1 * w.2 - u.2 * w.1, ny = u.2 * w.0 - u.0 * w.2, nz = u.0 * w.1 - u.1 * w.0
            let cx = Double(a.x + b.x + c.x) / 3, cy = Double(a.y + b.y + c.y) / 3 - 0.0, cz = Double(a.z + b.z + c.z) / 3
            if nx * cx + ny * cy + nz * cz < 0 { swap(&b, &c); (u, w) = (sub(b, a), sub(c, a)); nx = u.1 * w.2 - u.2 * w.1; ny = u.2 * w.0 - u.0 * w.2; nz = u.0 * w.1 - u.1 * w.0 }
            let l = max(1e-9, sqrt(nx * nx + ny * ny + nz * nz))
            let nv = V(nx / l, ny / l, nz / l)
            let base = Int32(verts.count)
            verts += [a, b, c]; norms += [nv, nv, nv]; out += [base, base + 1, base + 2]
        }
        return SCNGeometry(sources: [SCNGeometrySource(vertices: verts), SCNGeometrySource(normals: norms)], elements: [SCNGeometryElement(indices: out, primitiveType: .triangles)])
    }

    static func extrude(_ path: NSBezierPath, depth: Double, chamfer: Double = 0.03) -> SCNGeometry {
        path.flatness = 0.01
        let s = SCNShape(path: path, extrusionDepth: CGFloat(depth))
        s.chamferRadius = CGFloat(chamfer)
        return s
    }

    // MARK: The objects (each about 2 units across, upright, facing +z)

    static func coin() -> SCNNode {
        let face = SCNMatrix4MakeRotation(.pi / 2, 1, 0, 0)
        let body = node(SCNCylinder(radius: 0.96, height: 0.16), gold())
        let rim = node(SCNTorus(ringRadius: 0.96, pipeRadius: 0.1), goldPolished())
        let ring = node(SCNTorus(ringRadius: 0.68, pipeRadius: 0.03), goldPolished())
        var parts = [body, rim, ring]
        for side in [1.0, -1.0] {
            let r = node(SCNTorus(ringRadius: 0.68, pipeRadius: 0.03), goldPolished(), at: V(0, side * 0.085, 0)); parts.append(r)
            let t = SCNText(string: "G", extrusionDepth: 0.06)
            t.font = NSFont(name: "AvenirNext-Heavy", size: 1) ?? NSFont.systemFont(ofSize: 1, weight: .heavy)
            t.flatness = 0.02; t.chamferRadius = 0.01
            t.materials = [goldPolished()]
            let tn = SCNNode(geometry: t)
            let (lo, hi) = tn.boundingBox
            let k = 0.78 / Double(hi.y - lo.y)
            tn.scale = V(k, k, k)
            tn.position = V(-Double(lo.x + hi.x) / 2 * k, -Double(lo.y + hi.y) / 2 * k, 0)   // centred in its own frame
            let holder = SCNNode(); holder.addChildNode(tn)
            holder.position = V(0, side * 0.09, 0)
            holder.eulerAngles = side > 0 ? V(-.pi / 2, 0, 0) : V(.pi / 2, .pi, 0)
            parts.append(holder)
        }
        let g = group(parts)
        g.transform = SCNMatrix4Mult(SCNMatrix4MakeRotation(.pi / 2, 1, 0, 0), SCNMatrix4Identity)
        _ = face
        return g
    }

    static func gem() -> SCNNode {
        func ring(_ r: Double, _ y: Double, _ off: Double) -> [SCNVector3] { (0..<8).map { i in let a = (Double(i) + off) / 8 * 2 * Double.pi; return V(r * cos(a), y, r * sin(a)) } }
        let table = ring(0.5, 0.55, 0), girdleTop = ring(1.0, 0.12, 0.5), girdleBot = ring(1.0, 0.0, 0.5)
        let apex = V(0, -1.0, 0), top = V(0, 0.55, 0)
        var v: [SCNVector3] = [], idx: [Int32] = []
        func tri(_ a: SCNVector3, _ b: SCNVector3, _ c: SCNVector3) { let i = Int32(v.count); v += [a, b, c]; idx += [i, i + 1, i + 2] }
        for i in 0..<8 {
            let j = (i + 1) % 8
            tri(top, table[j], table[i])
            tri(table[i], table[j], girdleTop[i]); tri(table[j], girdleTop[j], girdleTop[i])
            tri(girdleTop[i], girdleTop[j], girdleBot[i]); tri(girdleTop[j], girdleBot[j], girdleBot[i])
            tri(girdleBot[i], girdleBot[j], apex)
        }
        let m = pbr(0x72c6aa, metal: 0.45, rough: 0.16, emission: 0x12342a, alpha: 0.96)
        m.specular.contents = NSColor.white
        return group([node(flatShaded(v, idx), m)])
    }

    static func potion() -> SCNNode {
        let glassM = pbr(0xdfe9ee, metal: 0, rough: 0.12)
        glassM.lightingModel = .physicallyBased
        glassM.diffuse.contents = color(0xdfe9ee, 0.16)
        glassM.transparent.contents = color(0xffffff, 0.16)
        glassM.transparencyMode = .aOne
        glassM.blendMode = .alpha
        glassM.isDoubleSided = true
        glassM.writesToDepthBuffer = false
        let flask: [(Double, Double)] = [(0, -1.0), (0.4, -0.98), (0.72, -0.84), (0.92, -0.5), (0.95, -0.12), (0.8, 0.22), (0.5, 0.5), (0.3, 0.7), (0.27, 1.0), (0.34, 1.06)]
        let liquid: [(Double, Double)] = [(0, -0.94), (0.37, -0.92), (0.67, -0.79), (0.86, -0.5), (0.89, -0.2), (0, -0.2)]
        let cork = node(SCNCylinder(radius: 0.3, height: 0.36), gold(), at: V(0, 1.2, 0))
        let band = node(SCNTorus(ringRadius: 0.32, pipeRadius: 0.05), goldPolished(), at: V(0, 1.06, 0))
        let liquidN = node(lathe(liquid, smooth: true), pbr(0xe5708f, metal: 0, rough: 0.1, emission: 0x6d1f3a)); liquidN.renderingOrder = 1
        let glassN = node(lathe(flask, smooth: true), glassM); glassN.renderingOrder = 5
        return group([liquidN, glassN, cork, band])
    }

    static func sword() -> SCNNode {
        let p = NSBezierPath()
        p.move(to: NSPoint(x: -0.13, y: 0)); p.line(to: NSPoint(x: 0.13, y: 0)); p.line(to: NSPoint(x: 0.13, y: 1.45))
        p.line(to: NSPoint(x: 0, y: 1.85)); p.line(to: NSPoint(x: -0.13, y: 1.45)); p.close()
        let blade = node(extrude(p, depth: 0.07, chamfer: 0.02), steel())
        let fuller = node(SCNBox(width: 0.05, height: 1.3, length: 0.085, chamferRadius: 0.01), pbr(0x9aa1b0, metal: 1, rough: 0.45), at: V(0, 0.75, 0))
        let guardN = node(SCNBox(width: 0.95, height: 0.14, length: 0.2, chamferRadius: 0.05), gold(), at: V(0, -0.05, 0))
        let grip = node(SCNCylinder(radius: 0.075, height: 0.55), pbr(0x2b2d33, metal: 0, rough: 0.55), at: V(0, -0.37, 0))
        let pommel = node(SCNSphere(radius: 0.15), goldPolished(), at: V(0, -0.7, 0))
        let g = group([blade, fuller, guardN, grip, pommel])
        g.eulerAngles = V(0, 0, 0.62)
        return g
    }

    static func key() -> SCNNode {
        let bow = node(SCNTorus(ringRadius: 0.44, pipeRadius: 0.14), gold(), at: V(0, 0.75, 0), euler: V(.pi / 2, 0, 0))
        let shaft = node(SCNCylinder(radius: 0.1, height: 1.5), gold(), at: V(0, -0.05, 0))
        let collar = node(SCNTorus(ringRadius: 0.12, pipeRadius: 0.05), goldPolished(), at: V(0, 0.32, 0))
        let t1 = node(SCNBox(width: 0.38, height: 0.17, length: 0.14, chamferRadius: 0.03), gold(), at: V(0.22, -0.62, 0))
        let t2 = node(SCNBox(width: 0.28, height: 0.15, length: 0.14, chamferRadius: 0.03), gold(), at: V(0.17, -0.34, 0))
        let g = group([bow, shaft, collar, t1, t2])
        g.eulerAngles = V(0, 0, -0.5)
        return g
    }

    static func die() -> SCNNode {
        let body = node(SCNBox(width: 1.5, height: 1.5, length: 1.5, chamferRadius: 0.24), enamel(0xeef0f4, rough: 0.26))
        let ink = { pbr(0x2b2d33, metal: 0, rough: 0.3) }
        func pips(_ n: Int) -> [(Double, Double)] {
            let a = 0.36
            switch n {
            case 1: return [(0, 0)]
            case 2: return [(-a, -a), (a, a)]
            case 3: return [(-a, -a), (0, 0), (a, a)]
            case 4: return [(-a, -a), (a, -a), (-a, a), (a, a)]
            case 5: return [(-a, -a), (a, -a), (0, 0), (-a, a), (a, a)]
            default: return [(-a, -a), (a, -a), (-a, 0), (a, 0), (-a, a), (a, a)]
            }
        }
        var parts = [body]
        let faces: [(Int, SCNVector3, (Double, Double) -> SCNVector3)] = [
            (1, V(0, 0, 0), { V($0, $1, 0.73) }), (6, V(0, 0, 0), { V($0, $1, -0.73) }),
            (3, V(0, 0, 0), { V(0.73, $1, $0) }), (4, V(0, 0, 0), { V(-0.73, $1, $0) }),
            (2, V(0, 0, 0), { V($0, 0.73, $1) }), (5, V(0, 0, 0), { V($0, -0.73, $1) }),
        ]
        for (n, _, place) in faces { for (x, y) in pips(n) { parts.append(node(SCNSphere(radius: 0.105), ink(), at: place(x, y))) } }
        let g = group(parts)
        return g
    }

    static func controller() -> SCNNode {
        let white = { enamel(0xcfd3dd, rough: 0.34) }
        let dark = { enamel(0x2b2d33, rough: 0.4) }
        let body = node(SCNBox(width: 2.2, height: 0.9, length: 0.7, chamferRadius: 0.3), white())
        let gl = node(SCNCapsule(capRadius: 0.34, height: 1.0), white(), at: V(-0.9, -0.5, 0), euler: V(0, 0, 0.3))
        let gr = node(SCNCapsule(capRadius: 0.34, height: 1.0), white(), at: V(0.9, -0.5, 0), euler: V(0, 0, -0.3))
        let dpadA = node(SCNBox(width: 0.44, height: 0.14, length: 0.12, chamferRadius: 0.03), dark(), at: V(-0.68, 0.14, 0.36))
        let dpadB = node(SCNBox(width: 0.14, height: 0.44, length: 0.12, chamferRadius: 0.03), dark(), at: V(-0.68, 0.14, 0.36))
        func button(_ hex: UInt32, _ x: Double, _ y: Double) -> SCNNode { node(SCNCylinder(radius: 0.095, height: 0.07), enamel(hex, rough: 0.2), at: V(x, y, 0.37), euler: V(.pi / 2, 0, 0)) }
        let btns = [button(0xa9c8bc, 0.52, 0.28), button(0xe58aa0, 0.8, 0.12), button(0xf0c15c, 0.52, -0.04), button(0xdcece5, 0.24, 0.12)]
        let stickL = node(SCNCylinder(radius: 0.17, height: 0.1), silver(), at: V(-0.28, -0.14, 0.37), euler: V(.pi / 2, 0, 0))
        let stickR = node(SCNCylinder(radius: 0.17, height: 0.1), silver(), at: V(0.2, -0.14, 0.37), euler: V(.pi / 2, 0, 0))
        let g = group([body, gl, gr, dpadA, dpadB, stickL, stickR] + btns)
        g.eulerAngles = V(0.15, 0, 0)
        return g
    }

    static func chest() -> SCNNode {
        let wood = { enamel(0x56786d, rough: 0.42) }
        let body = node(SCNBox(width: 1.9, height: 0.95, length: 1.25, chamferRadius: 0.07), wood(), at: V(0, -0.3, 0))
        let lid = NSBezierPath()
        lid.move(to: NSPoint(x: -0.625, y: 0)); lid.appendArc(withCenter: .zero, radius: 0.625, startAngle: 180, endAngle: 0, clockwise: true); lid.close()
        let lidN = node(extrude(lid, depth: 1.9, chamfer: 0.04), wood(), at: V(0, 0.17, 0), euler: V(0, .pi / 2, 0))
        let band = NSBezierPath()
        band.move(to: NSPoint(x: -0.67, y: 0)); band.appendArc(withCenter: .zero, radius: 0.67, startAngle: 180, endAngle: 0, clockwise: true); band.close()
        var parts = [body, lidN]
        for x in [-0.6, 0.6] {
            parts.append(node(SCNBox(width: 0.16, height: 0.99, length: 1.29, chamferRadius: 0.03), gold(), at: V(x, -0.3, 0)))
            parts.append(node(extrude(band, depth: 0.16, chamfer: 0.03), gold(), at: V(x, 0.17, 0), euler: V(0, .pi / 2, 0)))
        }
        parts.append(node(SCNBox(width: 0.36, height: 0.34, length: 0.1, chamferRadius: 0.04), goldPolished(), at: V(0, 0.06, 0.66)))
        parts.append(node(SCNBox(width: 0.07, height: 0.15, length: 0.04, chamferRadius: 0.01), pbr(0x2b2d33, rough: 0.5), at: V(0, 0.04, 0.72)))
        let g = group(parts)
        g.eulerAngles = V(0.12, 0, 0)
        return g
    }

    static func shield() -> SCNNode {
        func outline(_ s: Double) -> NSBezierPath {
            let p = NSBezierPath()
            p.move(to: NSPoint(x: -0.8 * s, y: 0.95 * s)); p.line(to: NSPoint(x: 0.8 * s, y: 0.95 * s)); p.line(to: NSPoint(x: 0.8 * s, y: 0.1 * s))
            p.curve(to: NSPoint(x: 0, y: -1.1 * s), controlPoint1: NSPoint(x: 0.8 * s, y: -0.55 * s), controlPoint2: NSPoint(x: 0.35 * s, y: -0.9 * s))
            p.curve(to: NSPoint(x: -0.8 * s, y: 0.1 * s), controlPoint1: NSPoint(x: -0.35 * s, y: -0.9 * s), controlPoint2: NSPoint(x: -0.8 * s, y: -0.55 * s))
            p.close(); return p
        }
        let rim = node(extrude(outline(1.0), depth: 0.12, chamfer: 0.05), gold())
        let face = node(extrude(outline(0.84), depth: 0.12, chamfer: 0.04), enamel(0x6f9487, rough: 0.3), at: V(0, 0, 0.05))
        let barV = node(SCNBox(width: 0.2, height: 1.7, length: 0.06, chamferRadius: 0.02), silver(), at: V(0, -0.02, 0.17))
        let barH = node(SCNBox(width: 1.1, height: 0.2, length: 0.06, chamferRadius: 0.02), silver(), at: V(0, 0.42, 0.17))
        let boss = node(SCNSphere(radius: 0.17), goldPolished(), at: V(0, 0.42, 0.2))
        return group([rim, face, barV, barH, boss])
    }

    static func crystal() -> SCNNode {
        func prism(_ r: Double, _ h: Double) -> SCNGeometry { lathe([(0, -h / 2), (r, -h / 2 + 0.05), (r, h / 2 - r * 1.1), (0, h / 2)], segments: 6, flat: true) }
        let m = { pbr(0xd9587f, metal: 0.25, rough: 0.2, emission: 0x2f0c1a, alpha: 0.95) }
        let a = node(prism(0.42, 2.0), m(), at: V(0, 0.1, 0), euler: V(0, 0.3, 0.05))
        let b = node(prism(0.3, 1.35), m(), at: V(-0.55, -0.3, 0.1), euler: V(0.1, 0.9, 0.5))
        let c = node(prism(0.26, 1.1), m(), at: V(0.52, -0.42, -0.05), euler: V(-0.1, 0.2, -0.55))
        return group([a, b, c])
    }

    static func scroll() -> SCNNode {
        let paper = { enamel(0xf0e3c0, rough: 0.55) }
        let roll = node(SCNCylinder(radius: 0.34, height: 1.6), paper(), euler: V(0, 0, .pi / 2))
        let end1 = node(SCNCylinder(radius: 0.4, height: 0.12), gold(), at: V(0.82, 0, 0), euler: V(0, 0, .pi / 2))
        let end2 = node(SCNCylinder(radius: 0.4, height: 0.12), gold(), at: V(-0.82, 0, 0), euler: V(0, 0, .pi / 2))
        let ribbon = node(SCNCylinder(radius: 0.365, height: 0.24), enamel(0x6f9487, rough: 0.35), euler: V(0, 0, .pi / 2))
        let hole1 = node(SCNCylinder(radius: 0.15, height: 0.02), enamel(0x8a7a52, rough: 0.7), at: V(0.89, 0, 0), euler: V(0, 0, .pi / 2))
        let hole2 = node(SCNCylinder(radius: 0.15, height: 0.02), enamel(0x8a7a52, rough: 0.7), at: V(-0.89, 0, 0), euler: V(0, 0, .pi / 2))
        let g = group([roll, end1, end2, ribbon, hole1, hole2])
        g.eulerAngles = V(0, 0, 0.5)
        return g
    }


    /// An object ready to place: scaled to `radius`, centred, wrapped so that `spin` turns it about a vertical axis tilted by
    /// `tilts[name]`. Returns the node to place (`holder`) and the node to turn (`spin`).
    static func rig(_ name: String) -> (holder: SCNNode, spin: SCNNode) {
        let obj = builders[name]!()
        let (c, r) = obj.boundingSphere
        let s = radius / Double(r)
        obj.scale = V(s, s, s)
        obj.position = V(-Double(c.x) * s, -Double(c.y) * s, -Double(c.z) * s)
        let spin = SCNNode(); spin.addChildNode(obj)
        let pitch = SCNNode(); pitch.eulerAngles = tilts[name] ?? V(0, 0, 0); pitch.addChildNode(spin)
        let holder = SCNNode(); holder.addChildNode(pitch)
        applyTone(holder)
        return (holder, spin)
    }

    private static func applyTone(_ n: SCNNode) {
        if let g = n.geometry { for m in g.materials { m.shaderModifiers = [.fragment: toneModifier] } }
        n.childNodes.forEach(applyTone)
    }

    /// The studio: a soft environment for every reflection and every shade, and nothing else (no lamp whose glint could
    /// flash as a piece turns). Broad boxes: a key at the upper left (as on the silver icon), a fill on the right, a faint
    /// sage kicker, over a mid-grey gradient.
    static let environment: NSImage = {
        let w = 512, h = 256
        let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: w, pixelsHigh: h, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        NSGradient(colors: [color(0x4a4e58), color(0x6b7282), color(0x444852)])!.draw(in: NSRect(x: 0, y: 0, width: w, height: h), angle: 90)
        func box(_ cx: Double, _ cy: Double, _ bw: Double, _ bh: Double, _ a: Double, _ tint: UInt32 = 0xffffff) {
            let r = NSRect(x: cx - bw / 2, y: cy - bh / 2, width: bw, height: bh)
            NSGradient(colors: [color(tint, a), color(tint, 0)])!.draw(in: NSBezierPath(ovalIn: r), relativeCenterPosition: .zero)
        }
        box(150, 185, 380, 230, 0.75)
        box(390, 150, 320, 170, 0.4)
        box(256, 235, 260, 40, 0.5)
        box(450, 120, 90, 70, 0.35, 0xa9c8bc)
        NSGraphicsContext.restoreGraphicsState()
        let img = NSImage(size: NSSize(width: w, height: h)); img.addRepresentation(rep); return img
    }()

    /// A scene lit by the studio, with a camera, to put pieces in.
    static func studio(orthographic scale: Double? = nil) -> (scene: SCNScene, camera: SCNNode) {
        let scene = SCNScene()
        scene.lightingEnvironment.contents = environment
        scene.lightingEnvironment.intensity = 2.0
        let cam = SCNCamera(); cam.zNear = 1; cam.zFar = 600
        if let s = scale { cam.usesOrthographicProjection = true; cam.orthographicScale = s } else { cam.fieldOfView = 26 }
        let cn = SCNNode(); cn.camera = cam; cn.position = V(0, 0, scale == nil ? 5.6 : 200)
        scene.rootNode.addChildNode(cn)
        return (scene, cn)
    }

    // MARK: Offscreen pictures with alpha (for the sheets, and for pictures of the animation)

    static func pixels(_ img: NSImage, _ w: Int, _ h: Int) -> [UInt8] {
        var data = [UInt8](repeating: 0, count: w * h * 4)
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        var r = CGRect(x: 0, y: 0, width: img.size.width, height: img.size.height)
        ctx.draw(img.cgImage(forProposedRect: &r, context: nil, hints: nil)!, in: CGRect(x: 0, y: 0, width: w, height: h))
        return data
    }

    /// The scene as a picture with a real alpha channel, whatever the renderer does with its background: it is rendered on
    /// black and on white, and the difference is the coverage.
    static func matteSnapshot(_ renderer: SCNRenderer, _ scene: SCNScene, width: Int, height: Int) -> CGImage {
        scene.background.contents = NSColor.black
        let b = pixels(renderer.snapshot(atTime: 0, with: CGSize(width: width, height: height), antialiasingMode: .multisampling4X), width, height)
        scene.background.contents = NSColor.white
        let w = pixels(renderer.snapshot(atTime: 0, with: CGSize(width: width, height: height), antialiasingMode: .multisampling4X), width, height)
        var o = [UInt8](repeating: 0, count: width * height * 4)
        for i in 0..<(width * height) {
            let k = i * 4
            let d = (Double(w[k]) - Double(b[k]) + Double(w[k + 1]) - Double(b[k + 1]) + Double(w[k + 2]) - Double(b[k + 2])) / 3
            let a = min(1, max(0, 1 - d / 255))
            if a < 0.004 { continue }
            // the black render already carries colour x alpha: premultiplied
            o[k] = b[k]; o[k + 1] = b[k + 1]; o[k + 2] = b[k + 2]; o[k + 3] = UInt8(a * 255)
        }
        let cs = CGColorSpace(name: CGColorSpace.sRGB)!
        return CGContext(data: &o, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!.makeImage()!
    }
}
