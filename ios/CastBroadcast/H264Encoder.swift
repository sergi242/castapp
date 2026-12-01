import Foundation
import VideoToolbox
import CoreMedia

/// ReplayKit (CVPixelBuffer) -> H.264 Annex-B (meme format que Android). Sans B-frames.
final class H264Encoder {
    private var session: VTCompressionSession?
    private(set) var width = 0
    private(set) var height = 0
    var onConfig: ((Data) -> Void)?
    var onFrame: ((Data, Bool) -> Void)?
    private var forceKey = false
    private let startCode: [UInt8] = [0, 0, 0, 1]

    private var maxSize = 1280
    private var bitrate = 4_000_000
    private var fps = 30
    private var lastPts = CMTime.invalid

    func requestKeyFrame() { forceKey = true }

    /// Profil envoye par le PC selon la liaison (wifi / usb / bluetooth). 1920 max : l'extension a ~50 Mo de memoire.
    func configure(maxSize: Int, bitrate: Int, fps: Int) {
        self.maxSize = min(max(maxSize, 320), 1920)
        self.bitrate = min(max(bitrate, 200_000), 20_000_000)
        self.fps = min(max(fps, 5), 60)
        width = 0; height = 0   // force la recreation de la session au prochain frame
    }

    private func targetSize(_ w: Int, _ h: Int) -> (Int, Int) {
        let s = min(1.0, Double(maxSize) / Double(max(w, h)))
        return ((Int(Double(w) * s) / 16) * 16, (Int(Double(h) * s) / 16) * 16)
    }

    private func makeSession(_ w: Int, _ h: Int) {
        if let s = session { VTCompressionSessionInvalidate(s); session = nil }
        let (tw, th) = targetSize(w, h)
        var s: VTCompressionSession?
        guard VTCompressionSessionCreate(allocator: nil, width: Int32(tw), height: Int32(th), codecType: kCMVideoCodecType_H264,
                                         encoderSpecification: nil, imageBufferAttributes: nil, compressedDataAllocator: nil,
                                         outputCallback: nil, refcon: nil, compressionSessionOut: &s) == noErr, let sess = s else { return }
        func set(_ k: CFString, _ v: CFTypeRef) { VTSessionSetProperty(sess, key: k, value: v) }
        set(kVTCompressionPropertyKey_RealTime, kCFBooleanTrue)
        set(kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Baseline_AutoLevel)
        set(kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse)   // pas de B-frames
        set(kVTCompressionPropertyKey_AverageBitRate, bitrate as CFNumber)
        set(kVTCompressionPropertyKey_ExpectedFrameRate, fps as CFNumber)
        set(kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, 2 as CFNumber)
        VTCompressionSessionPrepareToEncodeFrames(sess)
        session = sess; width = w; height = h
        forceKey = true
    }

    func encode(_ pb: CVPixelBuffer, pts: CMTime) {
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        if session == nil || w != width || h != height { makeSession(w, h) }
        guard let sess = session else { return }
        // limite la cadence au profil (ReplayKit peut livrer jusqu'a 60 i/s)
        if !forceKey, lastPts.isValid, CMTimeGetSeconds(CMTimeSubtract(pts, lastPts)) < 0.9 / Double(fps) { return }
        lastPts = pts
        var props: CFDictionary? = nil
        if forceKey { props = [kVTEncodeFrameOptionKey_ForceKeyFrame: kCFBooleanTrue] as CFDictionary; forceKey = false }
        VTCompressionSessionEncodeFrame(sess, imageBuffer: pb, presentationTimeStamp: pts, duration: .invalid,
                                        frameProperties: props, infoFlagsOut: nil) { [weak self] status, _, sb in
            guard status == noErr, let sb = sb, let self = self else { return }
            self.handle(sb)
        }
    }

    private func handle(_ sb: CMSampleBuffer) {
        let atts = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[CFString: Any]]
        let isKey = !(atts?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        if isKey, let fd = CMSampleBufferGetFormatDescription(sb) {
            var cfg = Data(); var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: 0, parameterSetPointerOut: nil,
                                                              parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
            for i in 0..<count {
                var p: UnsafePointer<UInt8>?; var size = 0
                if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fd, parameterSetIndex: i, parameterSetPointerOut: &p,
                    parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let p = p {
                    cfg.append(contentsOf: startCode); cfg.append(p, count: size)
                }
            }
            onConfig?(cfg)   // SPS+PPS, en tete de chaque image cle
        }
        guard let bb = CMSampleBufferGetDataBuffer(sb) else { return }
        var len = 0; var ptr: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(bb, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &len, dataPointerOut: &ptr) == noErr, let base = ptr else { return }
        // AVCC (longueur 4 octets) -> Annex-B (start codes)
        var out = Data(); var off = 0
        base.withMemoryRebound(to: UInt8.self, capacity: len) { b in
            while off + 4 <= len {
                let n = Int(b[off]) << 24 | Int(b[off + 1]) << 16 | Int(b[off + 2]) << 8 | Int(b[off + 3])
                off += 4
                if n <= 0 || off + n > len { break }
                out.append(contentsOf: startCode); out.append(b + off, count: n)
                off += n
            }
        }
        onFrame?(out, isKey)
    }

    func stop() { if let s = session { VTCompressionSessionInvalidate(s) }; session = nil }
}
