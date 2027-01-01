import CoreGraphics
import Foundation
// mouse move X Y | mouse click X Y : native HID events, as a physical mouse.
let a = CommandLine.arguments
let p = CGPoint(x: Double(a[2])!, y: Double(a[3])!)
func send(_ t: CGEventType) {
  CGEvent(mouseEventSource: nil, mouseType: t, mouseCursorPosition: p, mouseButton: .left)!.post(tap: .cghidEventTap)
  usleep(60000)
}
send(.mouseMoved)
if a[1] == "click" { usleep(150000); send(.leftMouseDown); send(.leftMouseUp) }
