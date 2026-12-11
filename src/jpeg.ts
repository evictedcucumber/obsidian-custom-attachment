// Left out: GIF and SVG, which a canvas would flatten, and JPEG, which re-encoding only degrades.
const CONVERTIBLE_MIME_TYPES = new Map([
  ["avif", "image/avif"],
  ["bmp", "image/bmp"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);
const MAX_PIXELS = 16_777_216;
const DECODE_TIMEOUT_MS = 10_000;

export function getConvertibleMimeType(extension: string): string | null {
  return CONVERTIBLE_MIME_TYPES.get(extension.toLowerCase()) ?? null;
}

/** Whether an image has several frames, which drawing it to a canvas would flatten. */
export function isAnimated(data: ArrayBuffer, mimeType: string): boolean {
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  const ascii = (start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));

  switch (mimeType) {
    case "image/png":
      for (let i = 8; i + 8 <= bytes.length; i += 12 + view.getUint32(i)) {
        const type = ascii(i + 4);
        if (type === "acTL") return true;
        if (type === "IDAT") return false;
      }
      return false;
    case "image/webp":
      return ascii(12) === "VP8X" && ((bytes[20] ?? 0) & 0x02) !== 0;
    case "image/avif": {
      if (bytes.length < 12 || ascii(4) !== "ftyp") return false;
      // Size 0 means "to the end of the file"; size 1 means a 64-bit size follows the type.
      const size = view.getUint32(0);
      const largeSize = size === 1 && bytes.length >= 16;
      if (size === 1 && !largeSize) return false;
      const boxSize = largeSize ? Number(view.getBigUint64(8)) : size || bytes.length;
      const end = Math.min(boxSize, bytes.length);
      for (let i = largeSize ? 16 : 8; i + 4 <= end; i += 4) if (ascii(i) === "avis") return true;
      return false;
    }
    default:
      return false;
  }
}

async function decodeWithTimeout(image: HTMLImageElement): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Image decoding timed out")), DECODE_TIMEOUT_MS);
  });
  try {
    await Promise.race([image.decode(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Re-encodes an image as JPEG, putting transparent areas on white. */
export async function convertToJpeg(
  data: ArrayBuffer,
  mimeType: string,
  quality: number,
): Promise<ArrayBuffer> {
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  let canvas: HTMLCanvasElement | undefined;
  try {
    const image = new Image();
    image.src = url;
    await decodeWithTimeout(image);
    if (image.naturalWidth * image.naturalHeight > MAX_PIXELS) {
      throw new Error("Image is too large to convert");
    }

    const drawing = document.createElement("canvas");
    canvas = drawing;
    drawing.width = image.naturalWidth;
    drawing.height = image.naturalHeight;
    const context = drawing.getContext("2d");
    if (!context) throw new Error("Canvas 2D context is unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, drawing.width, drawing.height);
    context.drawImage(image, 0, 0);

    const jpeg = await new Promise<Blob | null>((resolve) => {
      drawing.toBlob(resolve, "image/jpeg", quality);
    });
    if (!jpeg) throw new Error("Canvas could not encode a JPEG");
    return await jpeg.arrayBuffer();
  } finally {
    URL.revokeObjectURL(url);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}
