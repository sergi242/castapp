import Foundation
import CoreMedia
import AudioToolbox

/// Son des apps (ReplayKit .audioApp, PCM) -> PCM 16 bits little-endian entrelace pour le PC.
/// Aucun encodeur : la memoire de l'extension de diffusion est tres limitee.
struct AudioPacker {
    struct Packet { let data: Data; let sampleRate: Int; let channels: Int }

    /// lowBandwidth (Bluetooth) : mono, frequence divisee par 2.
    static func pack(_ sampleBuffer: CMSampleBuffer, lowBandwidth: Bool) -> Packet? {
        guard let format = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
              asbd.mFormatID == kAudioFormatLinearPCM else { return nil }
        let frames = CMSampleBufferGetNumSamples(sampleBuffer)
        let inChannels = Int(asbd.mChannelsPerFrame)
        guard frames > 0, inChannels > 0 else { return nil }
        let isFloat = asbd.mFormatFlags & kAudioFormatFlagIsFloat != 0
        let bigEndian = asbd.mFormatFlags & kAudioFormatFlagIsBigEndian != 0
        let planar = asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
        let bytesPerSample = Int(asbd.mBitsPerChannel) / 8
        guard (isFloat && bytesPerSample == 4) || (!isFloat && bytesPerSample == 2) else { return nil }

        let list = AudioBufferList.allocate(maximumBuffers: max(1, planar ? inChannels : 1))
        defer { free(list.unsafeMutablePointer) }
        var block: CMBlockBuffer?
        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer, bufferListSizeNeededOut: nil, bufferListOut: list.unsafeMutablePointer,
            bufferListSize: AudioBufferList.sizeInBytes(maximumBuffers: list.count),
            blockBufferAllocator: nil, blockBufferMemoryAllocator: nil,
            flags: kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, blockBufferOut: &block)
        guard status == noErr else { return nil }

        func sample(_ frame: Int, _ channel: Int) -> Int16 {
            let buffer = list[planar ? channel : 0]
            let index = planar ? frame : frame * inChannels + channel
            guard let base = buffer.mData, (index + 1) * bytesPerSample <= Int(buffer.mDataByteSize) else { return 0 }
            let p = base.advanced(by: index * bytesPerSample)
            if isFloat {
                var bits = p.loadUnaligned(as: UInt32.self)
                if bigEndian { bits = bits.byteSwapped }
                return Int16(max(-1, min(1, Float(bitPattern: bits))) * 32767)
            }
            let raw = p.loadUnaligned(as: Int16.self)
            return bigEndian ? raw.byteSwapped : raw
        }

        let step = lowBandwidth ? 2 : 1
        let outChannels = lowBandwidth ? 1 : min(2, inChannels)
        var out = [Int16]()
        out.reserveCapacity(frames / step * outChannels)
        var frame = 0
        while frame + step <= frames {
            if lowBandwidth {
                var sum = 0
                for f in frame..<(frame + step) { for c in 0..<inChannels { sum += Int(sample(f, c)) } }
                out.append(Int16(sum / (step * inChannels)).littleEndian)
            } else {
                for c in 0..<outChannels { out.append(sample(frame, c).littleEndian) }
            }
            frame += step
        }
        let data = out.withUnsafeBufferPointer { Data(buffer: $0) }
        return Packet(data: data, sampleRate: Int(asbd.mSampleRate) / step, channels: outChannels)
    }
}
