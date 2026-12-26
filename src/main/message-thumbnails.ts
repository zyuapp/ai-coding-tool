import { nativeImage } from "electron";

const MAX_PIXELS = 64_000_000;

/** A preview cut from an image with the desktop's own decoder, or a refusal for one too large to decode. */
export function messageThumbnail(bytes: Buffer): Buffer {
  const decoded = nativeImage.createFromBuffer(bytes);
  const size = decoded.getSize();
  if (decoded.isEmpty() || size.width * size.height > MAX_PIXELS) throw new Error("Image cannot be previewed.");
  const scale = Math.min(1, 640 / size.width, 360 / size.height);
  return decoded.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)) }).toPNG();
}

/** A picture of a page or a device, drawn no wider than a phone's screen has dots. */
export function lightShot(bytes: Buffer): Buffer {
  const decoded = nativeImage.createFromBuffer(bytes);
  const { width } = decoded.getSize();
  return (width > 1_200 ? decoded.resize({ width: 1_200 }) : decoded).toJPEG(65);
}

/** The same preview in fewer bytes where JPEG manages it. JPEG has no transparency, so a preview with any is left as it is. */
export function lightPreview(bytes: Buffer): Buffer | null {
  const decoded = nativeImage.createFromBuffer(bytes);
  const pixels = decoded.toBitmap();
  for (let at = 3; at < pixels.length; at += 4) if (pixels[at]! < 255) return null;
  const light = decoded.toJPEG(80);
  return light.length > 0 && light.length < bytes.length ? light : null;
}
