// Development-only stand-in for safaridriver: a tiny subset of W3C WebDriver over a WKWebView.
// It exists so the harness pipeline can be exercised before Safari's "Allow remote automation" is
// enabled. Results from it are labelled engine "wkwebview" and are NOT Safari results.
//
//   wkdriver --port 4445
//
// Supported: GET /status, POST /session, DELETE /session/:id, POST .../url, .../execute/sync,
// .../execute/async, .../element (css selector), .../element/:id/click, .../timeouts.
// Media may play without a user gesture (mediaTypesRequiringUserActionForPlayback = []).
import Cocoa
import Network
import WebKit

setvbuf(stdout, nil, _IOLBF, 0)
let port = UInt16(CommandLine.arguments.firstIndex(of: "--port").map { CommandLine.arguments[$0 + 1] } ?? "4445")!

final class Session: NSObject, WKNavigationDelegate {
  let id = UUID().uuidString
  var web: WKWebView!
  var window: NSWindow!
  var loadWaiters: [(Error?) -> Void] = []
  override init() {
    super.init()
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.mediaTypesRequiringUserActionForPlayback = []
    web = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 900), configuration: config)
    web.navigationDelegate = self
    window = NSWindow(contentRect: web.frame, styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
    window.contentView = web
    window.title = "Player harness (WKWebView, dev only)"
    window.orderFrontRegardless()
  }
  func webView(_ w: WKWebView, didFinish n: WKNavigation!) { let ws = loadWaiters; loadWaiters = []; ws.forEach { $0(nil) } }
  func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { let ws = loadWaiters; loadWaiters = []; ws.forEach { $0(e) } }
  func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { let ws = loadWaiters; loadWaiters = []; ws.forEach { $0(e) } }
}

var sessions: [String: Session] = [:]

func reply(_ conn: NWConnection, _ status: Int, _ value: Any) {
  let body = try! JSONSerialization.data(withJSONObject: ["value": value], options: [.fragmentsAllowed])
  var head = "HTTP/1.1 \(status) OK\r\nContent-Type: application/json\r\nContent-Length: \(body.count)\r\nConnection: close\r\n\r\n"
  if status != 200 { head = head.replacingOccurrences(of: " OK", with: " ERR") }
  conn.send(content: head.data(using: .utf8)! + body, completion: .contentProcessed { _ in conn.cancel() })
}
func error(_ conn: NWConnection, _ code: String, _ msg: String) { reply(conn, 500, ["error": code, "message": msg, "stacktrace": ""]) }

func jsonSafe(_ v: Any?) -> Any {
  guard let v = v else { return NSNull() }
  if v is NSNull { return v }
  if JSONSerialization.isValidJSONObject([v]) { return v }
  return String(describing: v)
}

func handle(_ conn: NWConnection, _ method: String, _ path: String, _ body: [String: Any]) {
  let parts = path.split(separator: "/").map(String.init)
  if method == "GET" && path == "/status" { return reply(conn, 200, ["ready": true, "message": "wkdriver"]) }
  if method == "POST" && path == "/session" {
    let s = Session(); sessions[s.id] = s
    return reply(conn, 200, ["sessionId": s.id, "capabilities": ["browserName": "wkwebview", "browserVersion": "dev"]])
  }
  guard parts.count >= 2, parts[0] == "session", let s = sessions[parts[1]] else { return error(conn, "invalid session id", path) }
  let rest = Array(parts.dropFirst(2))
  if method == "DELETE" && rest.isEmpty { s.window.close(); sessions[s.id] = nil; return reply(conn, 200, NSNull()) }
  if rest == ["timeouts"] { return reply(conn, 200, NSNull()) }
  if rest == ["url"] {
    guard let u = body["url"] as? String, let url = URL(string: u) else { return error(conn, "invalid argument", "url") }
    s.loadWaiters.append { e in if let e = e { error(conn, "unknown error", "\(e)") } else { reply(conn, 200, NSNull()) } }
    s.web.load(URLRequest(url: url))
    return
  }
  if rest == ["execute", "sync"] || rest == ["execute", "async"] {
    let script = body["script"] as? String ?? ""
    let args = body["args"] as? [Any] ?? []
    let js: String
    if rest[1] == "sync" { js = "return (function(){\n\(script)\n}).apply(null, __args);" }
    else { js = "return await new Promise((resolve, reject) => { try { (function(){\n\(script)\n}).apply(null, __args.concat([resolve])); } catch (e) { reject(e); } });" }
    s.web.callAsyncJavaScript(js, arguments: ["__args": args], in: nil, in: .page) { r in
      switch r {
      case .success(let v): reply(conn, 200, jsonSafe(v))
      case .failure(let e): error(conn, "javascript error", "\(e)")
      }
    }
    return
  }
  if rest == ["element"] {
    let css = body["value"] as? String ?? ""
    s.web.callAsyncJavaScript("return !!document.querySelector(sel);", arguments: ["sel": css], in: nil, in: .page) { r in
      if case .success(let v) = r, (v as? Bool) == true { reply(conn, 200, ["element-6066-11e4-a52e-4f735466cecf": css]) }
      else { error(conn, "no such element", css) }
    }
    return
  }
  if rest.count == 3 && rest[0] == "element" && rest[2] == "click" {
    s.web.callAsyncJavaScript("const e = document.querySelector(sel); if (!e) throw new Error('gone'); e.click(); return null;", arguments: ["sel": rest[1].removingPercentEncoding ?? rest[1]], in: nil, in: .page) { r in
      if case .failure(let e) = r { error(conn, "element click intercepted", "\(e)") } else { reply(conn, 200, NSNull()) }
    }
    return
  }
  error(conn, "unknown command", method + " " + path)
}

final class Conn {
  let c: NWConnection
  var buf = Data()
  init(_ c: NWConnection) { self.c = c }
  func read() {
    c.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { data, _, done, err in
      if let d = data { self.buf.append(d) }
      if let r = self.buf.range(of: "\r\n\r\n".data(using: .utf8)!) {
        let head = String(data: self.buf.subdata(in: 0..<r.lowerBound), encoding: .utf8) ?? ""
        let lines = head.components(separatedBy: "\r\n")
        let req = lines[0].split(separator: " ")
        var len = 0
        for l in lines.dropFirst() { let kv = l.split(separator: ":", maxSplits: 1); if kv.count == 2 && kv[0].lowercased() == "content-length" { len = Int(kv[1].trimmingCharacters(in: .whitespaces)) ?? 0 } }
        let bodyStart = r.upperBound
        if self.buf.count - bodyStart >= len {
          let bodyData = self.buf.subdata(in: bodyStart..<(bodyStart + len))
          let body = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] ?? [:]
          let method = String(req[0]), path = String(req[1]).split(separator: "?")[0]
          DispatchQueue.main.async { handle(self.c, method, String(path), body) }
          return
        }
      }
      if done || err != nil { self.c.cancel(); return }
      self.read()
    }
  }
}

let listener = try! NWListener(using: .tcp, on: NWEndpoint.Port(rawValue: port)!)
var conns: [Conn] = []
listener.newConnectionHandler = { c in
  let k = Conn(c); conns.append(k); if conns.count > 64 { conns.removeFirst() }
  c.start(queue: .main); k.read()
}
listener.start(queue: .main)
print("{\"wkdriver\":true,\"port\":\(port)}")
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.run()
