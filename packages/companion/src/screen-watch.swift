// Run in the logged-in Aqua session. Only distributed lock/unlock notifications
// are edges. Startup, wake, network recovery and explicit reads are snapshots.
import AppKit
import CoreGraphics
import Foundation
import Network

func post(_ kind: String, _ state: String) {
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    print("\(kind) \(state) \(now)")
    fflush(stdout)
}

var sleeping = false
func currentState() -> String {
    guard !sleeping,
          let session = CGSessionCopyCurrentDictionary() as? [String: Any],
          session[kCGSessionOnConsoleKey as String] as? Bool == true,
          session[kCGSessionLoginDoneKey as String] as? Bool == true else { return "unknown" }
    // The screen-lock key is absent in an active, unlocked console session.
    if let locked = session["CGSSessionScreenIsLocked"] {
        guard let flag = locked as? Bool else { return "unknown" }
        return flag ? "locked" : "unlocked"
    }
    return "unlocked"
}

func sample() { post("snapshot", currentState()) }

let distributed = DistributedNotificationCenter.default()
for (name, state) in [("com.apple.screenIsLocked", "locked"),
                      ("com.apple.screenIsUnlocked", "unlocked")] {
    distributed.addObserver(forName: Notification.Name(name), object: nil,
                            queue: .main) { _ in
        // Distributed notifications can have waited through a suspend. An
        // unlock edge alone must never open a currently locked/unknown session.
        if state == "locked" {
            post("edge", "locked")
        } else {
            let current = currentState()
            post(current == "unlocked" ? "edge" : "snapshot", current)
        }
    }
}
let workspace = NSWorkspace.shared.notificationCenter
workspace.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { _ in
    sleeping = true
    sample()
}
workspace.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { _ in
    sleeping = false
    sample()
}
for name in [NSWorkspace.screensDidWakeNotification, NSWorkspace.sessionDidBecomeActiveNotification,
             NSWorkspace.sessionDidResignActiveNotification] {
    workspace.addObserver(forName: name, object: nil, queue: .main) { _ in sample() }
}
let network = NWPathMonitor()
network.pathUpdateHandler = { path in
    if path.status == .satisfied { sample() }
}
network.start(queue: .main)

// Any byte asks for a fresh reading. EOF means our Node parent is gone —
// don't leave a Swift observer running through a service restart.
let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
input.setEventHandler {
    if FileHandle.standardInput.availableData.isEmpty { exit(0) }
    sample()
}
input.resume()
sample()
RunLoop.main.run()
