// Prints the display state as one JSON line (read only: never wakes a display or touches settings).
// {"displays":[{"id":1,"asleep":true,"main":true}],"anyAwake":false}
import CoreGraphics
import Foundation
var n: UInt32 = 0
CGGetOnlineDisplayList(0, nil, &n)
var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
CGGetOnlineDisplayList(n, &ids, &n)
var out: [[String: Any]] = []
for d in ids { out.append(["id": Int(d), "asleep": CGDisplayIsAsleep(d) != 0, "main": CGDisplayIsMain(d) != 0]) }
let anyAwake = out.contains { ($0["asleep"] as? Bool) == false }
let data = try! JSONSerialization.data(withJSONObject: ["displays": out, "anyAwake": anyAwake])
print(String(data: data, encoding: .utf8)!)
