import Foundation

/// A recording at a quarter of its size: each 16-bit sample as how it moved from the last, in four
/// bits, which a WAV file calls IMA ADPCM. Speech recognition hears the same words in it.
enum PackedSpeech {
    private static let blockLength = 256
    private static let samplesPerBlock = (blockLength - 4) * 2 + 1
    private static let headerLength = 44
    private static let indexSteps = [-1, -1, -1, -1, 2, 4, 6, 8]
    private static let steps = [
        7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
        253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
        3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
    ]

    /// `wav` packed, or nil when it is not the 16-bit mono recording this app makes.
    static func pack(_ wav: Data) -> Data? {
        guard let format = chunk("fmt ", in: wav), format.count >= 16, let samples = chunk("data", in: wav),
              read16(format, 0) == 1, read16(format, 2) == 1, read16(format, 14) == 16 else { return nil }
        let rate = UInt32(read16(format, 4)) | UInt32(read16(format, 6)) << 16
        let count = samples.count / 2
        let sample = { (at: Int) in Int(Int16(bitPattern: read16(samples, min(at, count - 1) * 2))) }
        guard count > 0 else { return nil }
        let blocks = (count + samplesPerBlock - 1) / samplesPerBlock
        var packed = Data(capacity: headerLength + 16 + blocks * blockLength)
        header(rate: rate, samples: count, dataLength: blocks * blockLength, into: &packed)
        var index = 0
        for block in 0..<blocks {
            let first = block * samplesPerBlock
            var value = sample(first)
            append16(UInt16(bitPattern: Int16(value)), to: &packed)
            packed.append(contentsOf: [UInt8(index), 0])
            for pair in 0..<(blockLength - 4) {
                let low = code(sample(first + 1 + pair * 2), &value, &index)
                let high = code(sample(first + 2 + pair * 2), &value, &index)
                packed.append(low | high << 4)
            }
        }
        return packed
    }

    /// The four bits that bring `value` closest to `wanted`, moving `value` and the step as whoever unpacks them will.
    private static func code(_ wanted: Int, _ value: inout Int, _ index: inout Int) -> UInt8 {
        let step = steps[index]
        var left = abs(wanted - value)
        var change = step >> 3
        var bits = 0
        for (bit, part) in [(4, step), (2, step >> 1), (1, step >> 2)] where left >= part {
            bits |= bit
            left -= part
            change += part
        }
        let down = wanted < value
        value = max(-32_768, min(32_767, down ? value - change : value + change))
        index = max(0, min(88, index + indexSteps[bits]))
        return UInt8(down ? bits | 8 : bits)
    }

    private static func chunk(_ name: String, in wav: Data) -> Data? {
        let bytes = Data(wav)
        guard bytes.count >= 12, bytes.prefix(4) == Data("RIFF".utf8) else { return nil }
        var at = 12
        while at + 8 <= bytes.count {
            let length = Int(read16(bytes, at + 4)) | Int(read16(bytes, at + 6)) << 16
            if bytes[at..<(at + 4)] == Data(name.utf8) { return Data(bytes[(at + 8)..<min(bytes.count, at + 8 + length)]) }
            at += 8 + length + length % 2
        }
        return nil
    }

    private static func read16(_ data: Data, _ at: Int) -> UInt16 { UInt16(data[at]) | UInt16(data[at + 1]) << 8 }

    private static func append16(_ value: UInt16, to data: inout Data) { data.append(contentsOf: [UInt8(value & 255), UInt8(value >> 8)]) }

    private static func append32(_ value: UInt32, to data: inout Data) {
        append16(UInt16(value & 0xffff), to: &data)
        append16(UInt16(value >> 16), to: &data)
    }

    private static func header(rate: UInt32, samples: Int, dataLength: Int, into data: inout Data) {
        data.append(Data("RIFF".utf8))
        append32(UInt32(52 + dataLength), to: &data)
        data.append(Data("WAVEfmt ".utf8))
        append32(20, to: &data)
        append16(0x11, to: &data)
        append16(1, to: &data)
        append32(rate, to: &data)
        append32(rate * UInt32(blockLength) / UInt32(samplesPerBlock), to: &data)
        append16(UInt16(blockLength), to: &data)
        append16(4, to: &data)
        append16(2, to: &data)
        append16(UInt16(samplesPerBlock), to: &data)
        data.append(Data("fact".utf8))
        append32(4, to: &data)
        append32(UInt32(samples), to: &data)
        data.append(Data("data".utf8))
        append32(UInt32(dataLength), to: &data)
    }
}
