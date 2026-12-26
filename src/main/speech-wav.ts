/** WAV's codes for plain samples and for IMA ADPCM, which holds each sample in four bits. */
const PCM = 1;
const IMA_ADPCM = 0x11;

const INDEX_STEPS = [-1, -1, -1, -1, 2, 4, 6, 8];
const STEPS = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

/**
 * A recording as the WAV the speech model reads: as it came, or with its samples written out whole when
 * it is a mono one packed as IMA ADPCM. Null when it is no WAV, or would come to more than `limit` bytes.
 */
export function speechWav(bytes: Buffer, limit: number): Buffer | null {
  if (bytes.length > limit || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE") return null;
  const format = chunk(bytes, "fmt ");
  if (!format || format.length < 16 || format.readUInt16LE(0) !== IMA_ADPCM) return bytes;
  const data = chunk(bytes, "data");
  const blockLength = format.readUInt16LE(12);
  if (format.readUInt16LE(2) !== 1 || !data || blockLength <= 4) return null;
  const samples = unpacked(data, blockLength, limit);
  return samples && Buffer.concat([pcmHeader(format.readUInt32LE(4), samples.length), samples]);
}

function chunk(bytes: Buffer, name: string): Buffer | null {
  for (let at = 12; at + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(at + 4);
    if (bytes.toString("latin1", at, at + 4) === name) return bytes.subarray(at + 8, Math.min(bytes.length, at + 8 + length));
    at += 8 + length + (length % 2);
  }
  return null;
}

/** Each block opens with its first sample whole and how coarse its steps start, then two samples a byte, the low half first. */
function unpacked(data: Buffer, blockLength: number, limit: number): Buffer | null {
  const blocks = Math.ceil(data.length / blockLength);
  const count = Math.max(0, blocks + (data.length - blocks * 4) * 2);
  if (count * 2 > limit) return null;
  const samples = Buffer.alloc(count * 2);
  let written = 0;
  for (let start = 0; start + 4 <= data.length; start += blockLength) {
    let value = data.readInt16LE(start);
    let index = Math.min(88, data[start + 2]!);
    written = samples.writeInt16LE(value, written);
    const end = Math.min(data.length, start + blockLength);
    for (let at = start + 4; at < end; at += 1) {
      for (const code of [data[at]! & 15, data[at]! >> 4]) {
        const step = STEPS[index]!;
        const change = (step >> 3) + (code & 4 ? step : 0) + (code & 2 ? step >> 1 : 0) + (code & 1 ? step >> 2 : 0);
        value = Math.max(-32_768, Math.min(32_767, code & 8 ? value - change : value + change));
        index = Math.max(0, Math.min(88, index + INDEX_STEPS[code & 7]!));
        written = samples.writeInt16LE(value, written);
      }
    }
  }
  return samples.subarray(0, written);
}

function pcmHeader(rate: number, length: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(PCM, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(length, 40);
  return header;
}
