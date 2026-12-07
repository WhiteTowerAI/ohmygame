import CoreGraphics
let want = CommandLine.arguments[1]
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as! [[String: Any]]
for w in list where (w["kCGWindowOwnerName"] as? String ?? "") == want && (w["kCGWindowLayer"] as? Int) == 0 { print(w["kCGWindowNumber"]!) }
