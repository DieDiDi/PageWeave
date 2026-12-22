// Run from the PageWeave project root. All coordinates use a 1024-point design grid.
import AppKit
let image = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 1024, pixelsHigh: 1024,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
    colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: image)
func ink(_ hex: Int) -> NSColor {
    NSColor(srgbRed: CGFloat(hex >> 16)/255, green: CGFloat((hex >> 8) & 255)/255, blue: CGFloat(hex & 255)/255, alpha: 1)
}
func tile(_ rect: NSRect, radius: CGFloat, top: Int, bottom: Int) {
    let shape = NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius)
    let shadow = NSShadow()
    shadow.shadowOffset = .init(width: 0, height: -13)
    shadow.shadowBlurRadius = 25
    shadow.shadowColor = ink(0x06183C).withAlphaComponent(0.32)
    NSGraphicsContext.saveGraphicsState()
    shadow.set()
    ink(bottom).setFill()
    shape.fill()
    NSGraphicsContext.restoreGraphicsState()
    NSGradient(starting: ink(bottom), ending: ink(top))!.draw(in: shape, angle: 70)
    NSColor.white.withAlphaComponent(0.22).setStroke()
    shape.lineWidth = 3
    shape.stroke()
}
func line(_ color: Int, _ width: CGFloat, _ points: [(CGFloat, CGFloat)]) {
    let path = NSBezierPath()
    path.lineJoinStyle = .round
    path.lineCapStyle = .round
    path.lineWidth = width
    for (i,p) in points.enumerated() {
        let pt = NSPoint(x:p.0, y:p.1)
        if i == 0 { path.move(to: pt) } else { path.line(to: pt) }
    }
    ink(color).setStroke()
    path.stroke()
}
tile(NSRect(x:100,y:100,width:824,height:824), radius:185, top:0x277594, bottom:0x0D184B)
NSGraphicsContext.saveGraphicsState()
let transform = NSAffineTransform()
transform.translateX(by:512,yBy:512)
transform.rotate(byDegrees: -12)
transform.concat()
tile(NSRect(x:-208,y:-285,width:480,height:574),radius:67,top:0x68FFE0,bottom:0x13B5CE)
NSGraphicsContext.restoreGraphicsState()
tile(NSRect(x:242,y:237,width:484,height:568),radius:66,top:0xFFFFFF,bottom:0xD3EEFF)
line(0x1A365F,36,[(394,632),(313,550),(394,468)])
line(0x1A365F,36,[(574,632),(655,550),(574,468)])
line(0x07989D,36,[(521,676),(447,424)])
line(0x85B3CA,24,[(337,338),(578,338)])
try image.representation(using:.png,properties:[:])!.write(to: URL(fileURLWithPath:"Resources/AppIcon.png"))
