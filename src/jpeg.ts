// GIF and SVG are left out: drawing them to a canvas loses animation and vector data.
const CONVERTIBLE_MIME_TYPES: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export function getConvertibleMimeType(extension: string): string | null {
  return CONVERTIBLE_MIME_TYPES[extension.toLowerCase()] ?? null;
}

/** Re-encodes an image as JPEG, putting transparent areas on white. */
export async function convertToJpeg(
  data: ArrayBuffer,
  mimeType: string,
  quality: number,
): Promise<ArrayBuffer> {
  const url = URL.createObjectURL(new Blob([data], { type: mimeType }));
  try {
    const image = new Image();
    image.src = url;
    await image.decode();

    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D context is unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0);

    const jpeg = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, "image/jpeg", quality);
    });
    if (!jpeg) throw new Error("Canvas could not encode a JPEG");
    return await jpeg.arrayBuffer();
  } finally {
    URL.revokeObjectURL(url);
  }
}
