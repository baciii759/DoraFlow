import Cocoa

guard CommandLine.arguments.count >= 2 else {
    fputs("Usage: make-icon <output-iconset-dir>\n", stderr)
    exit(1)
}

let outputDir = CommandLine.arguments[1]
let fm = FileManager.default
try fm.createDirectory(atPath: outputDir, withIntermediateDirectories: true)

func color(_ hex: UInt32, alpha: CGFloat = 1.0) -> NSColor {
    let r = CGFloat((hex >> 16) & 0xFF) / 255.0
    let g = CGFloat((hex >> 8) & 0xFF) / 255.0
    let b = CGFloat(hex & 0xFF) / 255.0
    return NSColor(srgbRed: r, green: g, blue: b, alpha: alpha)
}

func renderIcon(size: Int) -> Data? {
    guard let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: size,
        pixelsHigh: size,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    ) else { return nil }

    NSGraphicsContext.saveGraphicsState()
    guard let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
    NSGraphicsContext.current = ctx
    let cg = ctx.cgContext
    let s = CGFloat(size)

    // macOS icon safe inset (~10% padding on each side, 80% tile)
    let inset = s * 0.098
    let tileRect = CGRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = tileRect.width * 0.225

    // Soft drop shadow
    cg.saveGState()
    cg.setShadow(offset: CGSize(width: 0, height: -s * 0.018), blur: s * 0.045, color: color(0x004A80, alpha: 0.28).cgColor)
    let tilePath = CGPath(roundedRect: tileRect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    cg.addPath(tilePath)
    cg.setFillColor(color(0x0096E6).cgColor)
    cg.fillPath()
    cg.restoreGState()

    // Clip to squircle tile & draw Doraemon sky-blue Liquid Glass gradient
    cg.saveGState()
    cg.addPath(tilePath)
    cg.clip()

    let colors = [
        color(0x4CC6FF).cgColor,
        color(0x0096E6).cgColor,
        color(0x006EC4).cgColor,
    ] as CFArray
    if let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0.0, 0.52, 1.0]) {
        cg.drawLinearGradient(
            grad,
            start: CGPoint(x: tileRect.midX, y: tileRect.maxY),
            end: CGPoint(x: tileRect.midX, y: tileRect.minY),
            options: []
        )
    }

    // Subtle Liquid Glass top specular glow
    let glossRect = CGRect(
        x: tileRect.minX - tileRect.width * 0.1,
        y: tileRect.midY + tileRect.height * 0.04,
        width: tileRect.width * 1.2,
        height: tileRect.height * 0.65
    )
    let glossColors = [
        color(0xFFFFFF, alpha: 0.36).cgColor,
        color(0xFFFFFF, alpha: 0.02).cgColor,
    ] as CFArray
    if let gloss = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: glossColors, locations: [0.0, 1.0]) {
        cg.saveGState()
        cg.addEllipse(in: glossRect)
        cg.clip()
        cg.drawLinearGradient(
            gloss,
            start: CGPoint(x: tileRect.midX, y: tileRect.maxY),
            end: CGPoint(x: tileRect.midX, y: tileRect.midY),
            options: []
        )
        cg.restoreGState()
    }

    // Inner glass rim highlight
    let innerRect = tileRect.insetBy(dx: max(1.0, s * 0.008), dy: max(1.0, s * 0.008))
    let innerPath = CGPath(roundedRect: innerRect, cornerWidth: radius * 0.96, cornerHeight: radius * 0.96, transform: nil)
    cg.addPath(innerPath)
    cg.setStrokeColor(color(0xFFFFFF, alpha: 0.42).cgColor)
    cg.setLineWidth(max(1.0, s * 0.012))
    cg.strokePath()

    // Exact 16x16 DoraEval Pixel Golden Bell centered inside tile
    let bellArea = tileRect.width * 0.72
    let unit = bellArea / 16.0
    let originX = tileRect.midX - bellArea / 2.0
    let originY = tileRect.midY - bellArea / 2.0

    // Crisp pixel rendering
    cg.setShouldAntialias(false)
    let rects: [(Int, Int, Int, Int, UInt32)] = [
        (5, 2, 6, 1, 0x1D2B53),
        (3, 3, 10, 8, 0x1D2B53),
        (4, 3, 8, 7, 0xFFD400),
        (5, 4, 2, 2, 0xFFFDF7),
        (4, 7, 8, 1, 0xD97706),
        (7, 8, 2, 2, 0x1D2B53),
        (5, 11, 6, 2, 0x1D2B53),
        (6, 11, 4, 1, 0xFFD400),
    ]

    // Subtle shadow under bell
    cg.saveGState()
    cg.setShadow(offset: CGSize(width: 0, height: -s * 0.015), blur: s * 0.03, color: color(0x002B52, alpha: 0.25).cgColor)
    for (x, y, w, h, hex) in rects {
        let px = originX + CGFloat(x) * unit
        // SVG y goes top-down; CoreGraphics y goes bottom-up
        let py = originY + CGFloat(16 - y - h) * unit
        cg.setFillColor(color(hex).cgColor)
        cg.fill(CGRect(x: px, y: py, width: CGFloat(w) * unit, height: CGFloat(h) * unit))
    }
    cg.restoreGState()

    cg.restoreGState()
    NSGraphicsContext.restoreGraphicsState()

    return rep.representation(using: .png, properties: [:])
}

let specs: [(String, Int)] = [
    ("icon_16x16.png", 16),
    ("icon_16x16@2x.png", 32),
    ("icon_32x32.png", 32),
    ("icon_32x32@2x.png", 64),
    ("icon_128x128.png", 128),
    ("icon_128x128@2x.png", 256),
    ("icon_256x256.png", 256),
    ("icon_256x256@2x.png", 512),
    ("icon_512x512.png", 512),
    ("icon_512x512@2x.png", 1024),
]

for (filename, px) in specs {
    guard let data = renderIcon(size: px) else {
        fputs("Failed to render \(filename)\n", stderr)
        exit(1)
    }
    let target = (outputDir as NSString).appendingPathComponent(filename)
    try data.write(to: URL(fileURLWithPath: target))
}
