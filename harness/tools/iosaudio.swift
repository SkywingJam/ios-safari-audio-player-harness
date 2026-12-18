// Probe / recorder for an iPhone's audio output over USB (the path QuickTime uses for "New Audio
// Recording" with an iPhone as source): CoreMediaIO exposes a USB-connected, trusted iOS device as an
// AVCaptureDevice once kCMIOHardwarePropertyAllowScreenCaptureDevices is set.
//
//   iosaudio list
//   iosaudio record --out rec.wav --meta rec.json [--device-id ID] [--max-seconds 600]   (stdin "stop" ends)
//
// While captured, iOS routes its audio to the Mac (the phone itself goes quiet), so this also keeps
// test tones off the phone's speaker/AirPods. Timestamps: sample buffers carry host-clock times,
// converted to mach_continuous_time ns like tools/recorder.swift. There are no loopback markers on
// this path; the analyzer reports alignment without a loop measurement.
import AVFoundation
import CoreMediaIO
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)
func out(_ o: Any) { print(String(data: try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]), encoding: .utf8)!) }

var prop = CMIOObjectPropertyAddress(mSelector: CMIOObjectPropertySelector(kCMIOHardwarePropertyAllowScreenCaptureDevices),
                                     mScope: CMIOObjectPropertyScope(kCMIOObjectPropertyScopeGlobal),
                                     mElement: CMIOObjectPropertyElement(kCMIOObjectPropertyElementMain))
var allow: UInt32 = 1
let st = CMIOObjectSetPropertyData(CMIOObjectID(kCMIOObjectSystemObject), &prop, 0, nil, UInt32(MemoryLayout<UInt32>.size), &allow)

func devices() -> [AVCaptureDevice] {
  let types: [AVCaptureDevice.DeviceType] = [.external, .microphone, .continuityCamera, .deskViewCamera]
  return AVCaptureDevice.DiscoverySession(deviceTypes: types, mediaType: nil, position: .unspecified).devices
}

let args = Array(CommandLine.arguments.dropFirst())
let cmd = args.first ?? "list"
func opt(_ n: String) -> String? { if let i = args.firstIndex(of: n), i + 1 < args.count { return args[i + 1] }; return nil }

if cmd == "request" {
  // Ask for camera access (iOS screen/audio capture devices are camera-class on macOS).
  let sem = DispatchSemaphore(value: 0)
  var granted = false
  AVCaptureDevice.requestAccess(for: .video) { ok in granted = ok; sem.signal() }
  _ = sem.wait(timeout: .now() + 120)
  out(["cameraAccessGranted": granted, "cameraAuth": AVCaptureDevice.authorizationStatus(for: .video).rawValue])
  exit(granted ? 0 : 1)
}

if cmd == "list" {
  // Devices can take a moment to appear after enabling screen-capture devices.
  var found: [AVCaptureDevice] = []
  // CoreMediaIO publishes iOS devices from the main run loop: keep it running while waiting.
  for _ in 0..<40 { found = devices(); if found.contains(where: { $0.hasMediaType(.muxed) }) { break }; RunLoop.main.run(until: Date().addingTimeInterval(0.25)) }
  out(["allowScreenCaptureStatus": st,
       "cameraAuth": AVCaptureDevice.authorizationStatus(for: .video).rawValue,
       "micAuth": AVCaptureDevice.authorizationStatus(for: .audio).rawValue,
       "devices": found.map { ["name": $0.localizedName, "id": $0.uniqueID, "model": $0.modelID, "muxed": $0.hasMediaType(.muxed), "audio": $0.hasMediaType(.audio), "video": $0.hasMediaType(.video)] }])
  exit(0)
}

guard cmd == "record", let outPath = opt("--out"), let metaPath = opt("--meta") else { FileHandle.standardError.write("usage: iosaudio list | record --out f.wav --meta f.json\n".data(using: .utf8)!); exit(2) }
var dev: AVCaptureDevice? = nil
for _ in 0..<160 { dev = devices().first { opt("--device-id") == nil ? $0.hasMediaType(.muxed) : $0.uniqueID == opt("--device-id") }; if dev != nil { break }; RunLoop.main.run(until: Date().addingTimeInterval(0.25)) }
guard let device = dev else { out(["error": "no iOS screen-capture device found (connect by USB, unlock, tap Trust)"]); exit(3) }

final class Sink: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
  var fh: FileHandle
  var frames = 0, rate = 0.0, channels = 0
  var stamps: [[String: Any]] = []
  var gaps: [[String: Any]] = []
  let offset = Int64(mach_continuous_time()) - Int64(mach_absolute_time())
  var tb = mach_timebase_info_data_t()
  init(_ path: String) { FileManager.default.createFile(atPath: path, contents: nil); fh = FileHandle(forWritingAtPath: path)!; super.init(); mach_timebase_info(&tb); fh.write(Data(count: 44)) }
  func captureOutput(_ o: AVCaptureOutput, didOutput sb: CMSampleBuffer, from c: AVCaptureConnection) {
    guard let fd = CMSampleBufferGetFormatDescription(sb), let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fd)?.pointee else { return }
    rate = asbd.mSampleRate; channels = Int(asbd.mChannelsPerFrame)
    let n = CMSampleBufferGetNumSamples(sb)
    // Convert to interleaved float32.
    var abl = AudioBufferList(); var block: CMBlockBuffer?
    let ch = channels
    var floats = [Float](repeating: 0, count: n * ch)
    let fmt = AVAudioFormat(streamDescription: [asbd])!
    if let pcm = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(n)) {
      pcm.frameLength = AVAudioFrameCount(n)
      CMSampleBufferCopyPCMDataIntoAudioBufferList(sb, at: 0, frameCount: Int32(n), into: pcm.mutableAudioBufferList)
      let conv = AVAudioConverter(from: fmt, to: AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: AVAudioChannelCount(ch), interleaved: true)!)
      let dst = AVAudioPCMBuffer(pcmFormat: conv!.outputFormat, frameCapacity: AVAudioFrameCount(n))!
      try? conv!.convert(to: dst, from: pcm)
      let p = dst.floatChannelData![0]
      for i in 0..<(n * ch) { floats[i] = p[i] }
    }
    _ = abl; _ = block
    let pts = CMSampleBufferGetPresentationTimeStamp(sb)
    let hostTicks = CMClockConvertHostTimeToSystemUnits(pts)
    let ns = (UInt64(Int64(hostTicks) + offset)) &* UInt64(tb.numer) / UInt64(tb.denom)
    // Keep frame index proportional to host time across capture gaps (device re-enumeration):
    // fill a gap of more than 10 ms with silence, so the analyzer's linear clock fit still holds.
    if let s0 = stamps.first, let f0 = s0["frame"] as? Int, let h0 = s0["hostNs"] as? UInt64, ns > h0 {
      let expected = f0 + Int(Double(ns - h0) / 1e9 * rate)
      let gap = expected - frames
      if gap > Int(rate * 0.01) {
        let z = [Float](repeating: 0, count: gap * ch)
        z.withUnsafeBytes { fh.write(Data($0)) }
        gaps.append(["atFrame": frames, "frames": gap])
        frames += gap
      }
    }
    if stamps.isEmpty || frames - (stamps.last!["frame"] as! Int) >= 4800 { stamps.append(["frame": frames, "hostNs": ns]) }
    floats.withUnsafeBytes { fh.write(Data($0)) }
    frames += n
  }
}
let sink = Sink(outPath)
let session = AVCaptureSession()
do { session.addInput(try AVCaptureDeviceInput(device: device)) } catch { out(["error": "cannot open device: \(error)"]); exit(4) }
let ao = AVCaptureAudioDataOutput()
ao.setSampleBufferDelegate(sink, queue: DispatchQueue(label: "audio"))
session.addOutput(ao)
for (name, n) in [("runtimeError", AVCaptureSession.runtimeErrorNotification), ("interrupted", AVCaptureSession.wasInterruptedNotification), ("interruptionEnded", AVCaptureSession.interruptionEndedNotification), ("stopped", AVCaptureSession.didStopRunningNotification)] {
  NotificationCenter.default.addObserver(forName: n, object: session, queue: nil) { note in
    FileHandle.standardError.write("{\"session\":\"\(name)\",\"frames\":\(sink.frames),\"info\":\"\(String(describing: note.userInfo ?? [:]).replacingOccurrences(of: "\"", with: "'"))\"}\n".data(using: .utf8)!)
  }
}
var needReconnect = false, reconnects = 0
NotificationCenter.default.addObserver(forName: AVCaptureDevice.wasDisconnectedNotification, object: nil, queue: nil) { note in
  FileHandle.standardError.write("{\"device\":\"disconnected\",\"frames\":\(sink.frames)}\n".data(using: .utf8)!)
  needReconnect = true
}
// The iPhone re-enumerates on USB (sometimes more than once) after screen capture is enabled:
// re-attach to the reappearing device instead of giving up.
func reconnect() {
  needReconnect = false
  session.beginConfiguration()
  for i in session.inputs { session.removeInput(i) }
  session.commitConfiguration()
  for _ in 0..<160 {
    if let d = devices().first(where: { $0.hasMediaType(.muxed) }), let input = try? AVCaptureDeviceInput(device: d), session.canAddInput(input) {
      session.beginConfiguration(); session.addInput(input); session.commitConfiguration()
      if !session.isRunning { session.startRunning() }
      reconnects += 1
      FileHandle.standardError.write("{\"device\":\"reconnected\",\"frames\":\(sink.frames)}\n".data(using: .utf8)!)
      return
    }
    RunLoop.main.run(until: Date().addingTimeInterval(0.25))
  }
  FileHandle.standardError.write("{\"device\":\"lost\"}\n".data(using: .utf8)!)
}
session.startRunning()
let startNs = (mach_continuous_time()) &* UInt64(sink.tb.numer) / UInt64(sink.tb.denom)
out(["recording": true, "device": device.localizedName, "startNs": startNs])
var stop = false
DispatchQueue.global().async { while let l = readLine() { if l.trimmingCharacters(in: .whitespaces) == "stop" { break } }; stop = true }
let maxS = Double(opt("--max-seconds") ?? "600")!
let t0 = Date()
var lastLog = Date()
while !stop && Date().timeIntervalSince(t0) < maxS {
  RunLoop.main.run(until: Date().addingTimeInterval(0.1))
  if needReconnect { reconnect() }
  if Date().timeIntervalSince(lastLog) > 2 { lastLog = Date(); FileHandle.standardError.write("{\"frames\":\(sink.frames),\"running\":\(session.isRunning)}\n".data(using: .utf8)!) }
}
session.stopRunning()
Thread.sleep(forTimeInterval: 0.2)
// WAV header (float32 interleaved)
func le32(_ v: UInt32) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }
func le16(_ v: UInt16) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }
let ch = max(1, sink.channels), bytes = UInt32(sink.frames * ch * 4)
var h = Data("RIFF".utf8) + le32(36 + bytes) + Data("WAVE".utf8) + Data("fmt ".utf8) + le32(16) + le16(3) + le16(UInt16(ch)) + le32(UInt32(sink.rate))
h += le32(UInt32(sink.rate) * UInt32(ch) * 4) + le16(UInt16(ch * 4)) + le16(32) + Data("data".utf8) + le32(bytes)
sink.fh.seek(toFileOffset: 0); sink.fh.write(h); sink.fh.closeFile()
let meta: [String: Any] = ["device": device.localizedName, "sampleRate": sink.rate, "channels": ch, "frames": sink.frames, "startNs": startNs, "stamps": sink.stamps, "gaps": sink.gaps, "reconnects": reconnects, "markers": [], "clock": "mach_continuous_time ns (sample buffer PTS)"]
FileManager.default.createFile(atPath: metaPath, contents: try! JSONSerialization.data(withJSONObject: meta, options: [.prettyPrinted, .sortedKeys]))
out(["done": true, "frames": sink.frames])
