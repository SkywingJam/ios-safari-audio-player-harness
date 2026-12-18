// Player harness: loopback recorder and output routing.
//
//   recorder devices
//   recorder route   --device "BlackHole 2ch" --state FILE   # default output -> device, device volume -> 1.0
//   recorder restore --state FILE                            # undo `route` (idempotent)
//   recorder record  --device "BlackHole 2ch" --out rec.wav --meta rec.json [--max-seconds 600]
//
// `record` opens one HAL IOProc on the loopback device. Input frames are written to a float32 WAV.
// The same IOProc writes calibration markers (seeded noise bursts, -30 dBFS) into the device output,
// so the analyzer can measure the loop offset between "presented at host time H" and "captured at
// host time H + L" instead of assuming it is zero. Markers are written at start, at stop, and when a
// line "mark" arrives on stdin. A line "stop" (or EOF) ends the recording.
//
// Host times are reported in nanoseconds of mach_continuous_time, the clock behind Node's
// process.hrtime.bigint() on macOS, so command timestamps from the runner share the same clock.
import CoreAudio
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func fail(_ msg: String, _ code: Int32 = 2) -> Never {
  FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
  exit(code)
}

var timebase = mach_timebase_info_data_t()
mach_timebase_info(&timebase)
// Core Audio stamps use mach_absolute_time (stops during sleep); Node's hrtime uses
// mach_continuous_time. Report everything on the continuous clock: add the (constant while awake)
// difference between the two, measured at start.
// Read absolute, continuous, absolute: the offset is continuous minus the midpoint. Reading
// continuous first and then absolute (as before) could give -1 tick on a machine that has never
// slept (offset 0), which wrapped around in UInt64 (a reported offset of ~6.1e18 ns).
let continuousOffsetTicks: UInt64 = {
  let a1 = mach_absolute_time(), c = mach_continuous_time(), a2 = mach_absolute_time()
  let mid = a1 / 2 + a2 / 2
  return c > mid ? c - mid : 0
}()
func ticksToNs(_ t: UInt64) -> UInt64 { (t &+ continuousOffsetTicks) &* UInt64(timebase.numer) / UInt64(timebase.denom) }
func nowNs() -> UInt64 { ticksToNs(mach_absolute_time()) }

// MARK: - Core Audio helpers

func addr(_ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
          _ el: AudioObjectPropertyElement = kAudioObjectPropertyElementMain) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(mSelector: sel, mScope: scope, mElement: el)
}

func allDevices() -> [AudioDeviceID] {
  var a = addr(kAudioHardwarePropertyDevices)
  var size: UInt32 = 0
  AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size)
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &ids)
  return ids
}

func stringProp(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector) -> String {
  var a = addr(sel)
  var cf: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, &cf) == noErr, let s = cf?.takeRetainedValue() else { return "" }
  return s as String
}

func u32Prop(_ id: AudioObjectID, _ sel: AudioObjectPropertySelector, _ scope: AudioObjectPropertyScope) -> UInt32? {
  var a = addr(sel, scope)
  guard AudioObjectHasProperty(id, &a) else { return nil }
  var v: UInt32 = 0
  var size = UInt32(4)
  return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr ? v : nil
}

func channels(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Int {
  var a = addr(kAudioDevicePropertyStreamConfiguration, scope)
  var size: UInt32 = 0
  guard AudioObjectGetPropertyDataSize(id, &a, 0, nil, &size) == noErr, size > 0 else { return 0 }
  let raw = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: 16)
  defer { raw.deallocate() }
  guard AudioObjectGetPropertyData(id, &a, 0, nil, &size, raw) == noErr else { return 0 }
  let list = UnsafeMutableAudioBufferListPointer(raw.assumingMemoryBound(to: AudioBufferList.self))
  return list.reduce(0) { $0 + Int($1.mNumberChannels) }
}

func sampleRate(_ id: AudioDeviceID) -> Double {
  var a = addr(kAudioDevicePropertyNominalSampleRate)
  var v: Float64 = 0
  var size = UInt32(8)
  AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v)
  return v
}

func defaultOutput() -> AudioDeviceID {
  var a = addr(kAudioHardwarePropertyDefaultOutputDevice)
  var id: AudioDeviceID = 0
  var size = UInt32(4)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &size, &id)
  return id
}

func setDefaultOutput(_ id: AudioDeviceID) -> OSStatus {
  var a = addr(kAudioHardwarePropertyDefaultOutputDevice)
  var v = id
  return AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, 4, &v)
}

func volume(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> Float32? {
  var a = addr(kAudioDevicePropertyVolumeScalar, scope)
  guard AudioObjectHasProperty(id, &a) else { return nil }
  var v: Float32 = 0
  var size = UInt32(4)
  return AudioObjectGetPropertyData(id, &a, 0, nil, &size, &v) == noErr ? v : nil
}

func setVolume(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope, _ v: Float32) {
  var a = addr(kAudioDevicePropertyVolumeScalar, scope)
  guard AudioObjectHasProperty(id, &a) else { return }
  var x = v
  AudioObjectSetPropertyData(id, &a, 0, nil, 4, &x)
}

func mute(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope) -> UInt32? { u32Prop(id, kAudioDevicePropertyMute, scope) }
func setMute(_ id: AudioDeviceID, _ scope: AudioObjectPropertyScope, _ v: UInt32) {
  var a = addr(kAudioDevicePropertyMute, scope)
  guard AudioObjectHasProperty(id, &a) else { return }
  var x = v
  AudioObjectSetPropertyData(id, &a, 0, nil, 4, &x)
}

func device(named name: String) -> AudioDeviceID {
  guard let d = allDevices().first(where: { stringProp($0, kAudioObjectPropertyName) == name || stringProp($0, kAudioDevicePropertyDeviceUID) == name }) else {
    fail("audio device not found: \(name)")
  }
  return d
}

func device(uid: String) -> AudioDeviceID? {
  allDevices().first(where: { stringProp($0, kAudioDevicePropertyDeviceUID) == uid })
}

// MARK: - Arguments

var args = Array(CommandLine.arguments.dropFirst())
guard let command = args.first else { fail("usage: recorder devices|route|restore|record ...") }
args.removeFirst()
func opt(_ name: String, _ def: String? = nil) -> String? {
  if let i = args.firstIndex(of: name), i + 1 < args.count { return args[i + 1] }
  return def
}

func jsonOut(_ obj: Any) {
  let data = try! JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
  print(String(data: data, encoding: .utf8)!)
}

// MARK: - devices / route / restore

if command == "devices" {
  let def = defaultOutput()
  var list: [[String: Any]] = []
  for d in allDevices() {
    var e: [String: Any] = ["name": stringProp(d, kAudioObjectPropertyName), "uid": stringProp(d, kAudioDevicePropertyDeviceUID),
                            "inputs": channels(d, kAudioObjectPropertyScopeInput), "outputs": channels(d, kAudioObjectPropertyScopeOutput),
                            "sampleRate": sampleRate(d), "defaultOutput": d == def]
    if let v = volume(d, kAudioObjectPropertyScopeInput) { e["inputVolume"] = v }
    if let v = volume(d, kAudioObjectPropertyScopeOutput) { e["outputVolume"] = v }
    list.append(e)
  }
  jsonOut(["devices": list, "nowNs": nowNs()])
  exit(0)
}

if command == "route" {
  guard let state = opt("--state") else { fail("--state required") }
  let target = device(named: opt("--device", "BlackHole 2ch")!)
  let fm = FileManager.default
  if !fm.fileExists(atPath: state) {
    let prev = defaultOutput()
    var s: [String: Any] = ["previousDefaultOutputUID": stringProp(prev, kAudioDevicePropertyDeviceUID),
                            "previousDefaultOutputName": stringProp(prev, kAudioObjectPropertyName),
                            "targetUID": stringProp(target, kAudioDevicePropertyDeviceUID), "savedAtNs": nowNs()]
    if let v = volume(target, kAudioObjectPropertyScopeInput) { s["targetInputVolume"] = v }
    if let v = volume(target, kAudioObjectPropertyScopeOutput) { s["targetOutputVolume"] = v }
    if let v = mute(target, kAudioObjectPropertyScopeInput) { s["targetInputMute"] = v }
    if let v = mute(target, kAudioObjectPropertyScopeOutput) { s["targetOutputMute"] = v }
    let data = try! JSONSerialization.data(withJSONObject: s, options: [.prettyPrinted, .sortedKeys])
    fm.createFile(atPath: state, contents: data)
  }
  // Unity gain through the loopback, so recorded levels equal what the page rendered.
  setVolume(target, kAudioObjectPropertyScopeInput, 1.0)
  setVolume(target, kAudioObjectPropertyScopeOutput, 1.0)
  setMute(target, kAudioObjectPropertyScopeInput, 0)
  setMute(target, kAudioObjectPropertyScopeOutput, 0)
  let st = setDefaultOutput(target)
  if st != noErr { fail("could not set default output: \(st)") }
  jsonOut(["routed": stringProp(target, kAudioObjectPropertyName), "defaultOutput": stringProp(defaultOutput(), kAudioObjectPropertyName),
           "inputVolume": volume(target, kAudioObjectPropertyScopeInput) ?? -1, "outputVolume": volume(target, kAudioObjectPropertyScopeOutput) ?? -1])
  exit(0)
}

if command == "restore" {
  guard let state = opt("--state") else { fail("--state required") }
  guard let data = FileManager.default.contents(atPath: state),
        let s = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { jsonOut(["restored": false, "reason": "no state file"]); exit(0) }
  if let uid = s["targetUID"] as? String, let t = device(uid: uid) {
    if let v = s["targetInputVolume"] as? Double { setVolume(t, kAudioObjectPropertyScopeInput, Float32(v)) }
    if let v = s["targetOutputVolume"] as? Double { setVolume(t, kAudioObjectPropertyScopeOutput, Float32(v)) }
    if let v = s["targetInputMute"] as? Int { setMute(t, kAudioObjectPropertyScopeInput, UInt32(v)) }
    if let v = s["targetOutputMute"] as? Int { setMute(t, kAudioObjectPropertyScopeOutput, UInt32(v)) }
  }
  var ok = false
  if let uid = s["previousDefaultOutputUID"] as? String, let p = device(uid: uid) { ok = setDefaultOutput(p) == noErr }
  try? FileManager.default.removeItem(atPath: state)
  jsonOut(["restored": ok, "defaultOutput": stringProp(defaultOutput(), kAudioObjectPropertyName)])
  exit(ok ? 0 : 3)
}

guard command == "record" else { fail("unknown command \(command)") }

// MARK: - record

guard let outPath = opt("--out"), let metaPath = opt("--meta") else { fail("--out and --meta required") }
let dev = device(named: opt("--device", "BlackHole 2ch")!)
let maxSeconds = Double(opt("--max-seconds", "900")!)!
let rate = sampleRate(dev)
let inCh = channels(dev, kAudioObjectPropertyScopeInput)
let outCh = channels(dev, kAudioObjectPropertyScopeOutput)
guard inCh >= 1 else { fail("device has no input channels") }

// Marker: 20 ms of seeded uniform noise with a Hann window, peak 0.03 (about -30 dBFS).
let markerLen = Int(rate * 0.02)
var marker = [Float](repeating: 0, count: markerLen)
var seed: UInt32 = 0x5EED1234
for i in 0..<markerLen {
  seed = seed &* 1664525 &+ 1013904223
  let u = Float(seed >> 8) / Float(1 << 24) * 2 - 1
  marker[i] = 0.03 * u * Float(0.5 - 0.5 * cos(2 * Double.pi * Double(i) / Double(markerLen - 1)))
}

// Shared state between the IOProc and the main thread.
final class Shared {
  var lock = os_unfair_lock()
  var ring: UnsafeMutablePointer<Float>
  let ringFrames: Int
  let ch: Int
  var written = 0          // frames written into ring (total)
  var flushed = 0          // frames flushed to disk (total)
  var stamps: [(frame: Int, sampleTime: Double, hostNs: UInt64)] = []
  var pendingMarkers: [Double] = []      // requested output sample times (device clock); <0 = "as soon as possible"
  var activeMarker: (start: Double, ready: Bool)? = nil
  var markers: [[String: Any]] = []
  var lastOutSampleTime: Double = -1
  var overruns = 0
  init(ch: Int, seconds: Int, rate: Double) {
    self.ch = ch
    ringFrames = Int(rate) * seconds
    ring = UnsafeMutablePointer<Float>.allocate(capacity: ringFrames * ch)
  }
}
let sh = Shared(ch: inCh, seconds: 30, rate: rate)

var procID: AudioDeviceIOProcID?
let ioStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, dev, nil) { _, inData, inTime, outData, outTime in
  // Input -> ring.
  let ib = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
  os_unfair_lock_lock(&sh.lock)
  if let first = ib.first, let p = first.mData {
    let bch = Int(first.mNumberChannels)
    let frames = Int(first.mDataByteSize) / 4 / max(1, bch)
    let src = p.assumingMemoryBound(to: Float.self)
    if sh.written - sh.flushed + frames > sh.ringFrames { sh.overruns += 1 } else {
      for f in 0..<frames {
        let dst = ((sh.written + f) % sh.ringFrames) * sh.ch
        for c in 0..<sh.ch { sh.ring[dst + c] = c < bch ? src[f * bch + c] : 0 }
      }
      if sh.stamps.isEmpty || sh.written - sh.stamps.last!.frame >= 4800 {
        sh.stamps.append((sh.written, inTime.pointee.mSampleTime, ticksToNs(inTime.pointee.mHostTime)))
      }
      sh.written += frames
    }
  }
  // Output: silence plus markers.
  let ob = UnsafeMutableAudioBufferListPointer(outData)
  let ost = outTime.pointee.mSampleTime
  let oHost = ticksToNs(outTime.pointee.mHostTime)
  sh.lastOutSampleTime = ost
  for b in ob {
    guard let p = b.mData else { continue }
    let bch = Int(b.mNumberChannels)
    let frames = Int(b.mDataByteSize) / 4 / max(1, bch)
    let dst = p.assumingMemoryBound(to: Float.self)
    for i in 0..<(frames * bch) { dst[i] = 0 }
    if sh.activeMarker == nil, !sh.pendingMarkers.isEmpty {
      var start = sh.pendingMarkers.removeFirst()
      if start < ost + Double(frames) { start = ost + Double(frames) * 2 }   // schedule two buffers ahead
      sh.activeMarker = (start, false)
    }
    if let m = sh.activeMarker {
      let rel0 = Int(m.start - ost)
      if !m.ready, rel0 < frames {
        // Host time at which marker sample 0 is presented, from this buffer's time stamp.
        let hostNs = oHost &+ UInt64(Double(rel0) / rate * 1e9)
        sh.markers.append(["outSampleTime": m.start, "presentHostNs": hostNs])
        sh.activeMarker = (m.start, true)
      }
      for f in 0..<frames {
        let k = f - rel0
        if k >= 0 && k < markerLen { for c in 0..<bch { dst[f * bch + c] = marker[k] } }
      }
      if rel0 + markerLen <= frames { sh.activeMarker = nil }
    }
  }
  os_unfair_lock_unlock(&sh.lock)
}
if ioStatus != noErr { fail("IOProc create failed: \(ioStatus)") }

// WAV writer (float32, header patched at the end).
FileManager.default.createFile(atPath: outPath, contents: nil)
guard let fh = FileHandle(forWritingAtPath: outPath) else { fail("cannot write \(outPath)") }
func le32(_ v: UInt32) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }
func le16(_ v: UInt16) -> Data { withUnsafeBytes(of: v.littleEndian) { Data($0) } }
func header(frames: Int) -> Data {
  let dataBytes = UInt32(frames * inCh * 4)
  var h = Data()
  h += "RIFF".data(using: .ascii)! + le32(36 + dataBytes) + "WAVE".data(using: .ascii)!
  h += "fmt ".data(using: .ascii)! + le32(16) + le16(3) + le16(UInt16(inCh)) + le32(UInt32(rate))
  h += le32(UInt32(rate) * UInt32(inCh) * 4) + le16(UInt16(inCh * 4)) + le16(32)
  h += "data".data(using: .ascii)! + le32(dataBytes)
  return h
}
fh.write(header(frames: 0))

func flush() {
  os_unfair_lock_lock(&sh.lock)
  let from = sh.flushed, to = sh.written
  var chunk = [Float](repeating: 0, count: (to - from) * sh.ch)
  for f in from..<to {
    let s = (f % sh.ringFrames) * sh.ch
    for c in 0..<sh.ch { chunk[(f - from) * sh.ch + c] = sh.ring[s + c] }
  }
  sh.flushed = to
  os_unfair_lock_unlock(&sh.lock)
  if !chunk.isEmpty { chunk.withUnsafeBytes { fh.write(Data($0)) } }
}

func requestMarkers(_ n: Int, spacing: Double) {
  os_unfair_lock_lock(&sh.lock)
  let base = sh.lastOutSampleTime < 0 ? -1 : sh.lastOutSampleTime + rate * 0.05
  for i in 0..<n { sh.pendingMarkers.append(base < 0 ? -1 : base + Double(i) * rate * spacing) }
  os_unfair_lock_unlock(&sh.lock)
}

let startNs = nowNs()
let startStatus = AudioDeviceStart(dev, procID)
if startStatus != noErr { fail("device start failed: \(startStatus)") }
var stopRequested = false
let stdinQueue = DispatchQueue(label: "stdin")
stdinQueue.async {
  while let line = readLine() {
    let cmd = line.trimmingCharacters(in: .whitespaces)
    if cmd == "stop" { break }
    if cmd == "mark" { requestMarkers(1, spacing: 0.25) }
    if cmd == "now" { print("{\"nowNs\":\(nowNs())}") }
  }
  stopRequested = true
}
print("{\"recording\":true,\"sampleRate\":\(rate),\"channels\":\(inCh),\"startNs\":\(startNs)}")

// Start markers once the device clock is running.
Thread.sleep(forTimeInterval: 0.3)
requestMarkers(3, spacing: 0.25)
while !stopRequested && Double(nowNs() - startNs) / 1e9 < maxSeconds {
  Thread.sleep(forTimeInterval: 0.1)
  flush()
}
// End markers, then stop.
requestMarkers(3, spacing: 0.25)
let endWait = nowNs()
while Double(nowNs() - endWait) / 1e9 < 1.2 { Thread.sleep(forTimeInterval: 0.05); flush() }
AudioDeviceStop(dev, procID)
AudioDeviceDestroyIOProcID(dev, procID!)
flush()
fh.seek(toFileOffset: 0)
fh.write(header(frames: sh.flushed))
fh.closeFile()

var inLat = u32Prop(dev, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeInput) ?? 0
var outLat = u32Prop(dev, kAudioDevicePropertyLatency, kAudioObjectPropertyScopeOutput) ?? 0
var inSafety = u32Prop(dev, kAudioDevicePropertySafetyOffset, kAudioObjectPropertyScopeInput) ?? 0
var outSafety = u32Prop(dev, kAudioDevicePropertySafetyOffset, kAudioObjectPropertyScopeOutput) ?? 0
let meta: [String: Any] = [
  "device": stringProp(dev, kAudioObjectPropertyName), "sampleRate": rate, "channels": inCh, "frames": sh.flushed,
  "startNs": startNs, "overruns": sh.overruns,
  "stamps": sh.stamps.map { ["frame": $0.frame, "sampleTime": $0.sampleTime, "hostNs": $0.hostNs] },
  "markers": sh.markers, "markerLength": markerLen, "markerSeed": 0x5EED1234, "markerPeak": 0.03,
  "deviceLatencyFrames": ["input": inLat, "output": outLat, "inputSafety": inSafety, "outputSafety": outSafety],
  "clock": "mach_continuous_time ns (Core Audio host time + sleep offset)", "continuousOffsetNs": ticksToNs(0)
]
let md = try! JSONSerialization.data(withJSONObject: meta, options: [.prettyPrinted, .sortedKeys])
FileManager.default.createFile(atPath: metaPath, contents: md)
print("{\"done\":true,\"frames\":\(sh.flushed),\"overruns\":\(sh.overruns)}")
