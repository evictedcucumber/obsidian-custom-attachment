import { afterEach, describe, expect, it, vi } from "vitest";
import { convertToJpeg, getConvertibleMimeType, isAnimated } from "../src/jpeg";

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0));
const u32 = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const buffer = (...parts: number[][]) => new Uint8Array(parts.flat()).buffer;

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const pngChunk = (type: string, length: number) => [
  ...u32(length),
  ...ascii(type),
  ...new Array<number>(length + 4).fill(0),
];
const webp = (flags: number) => buffer(ascii("RIFF"), u32(0), ascii("WEBPVP8X"), u32(10), [flags]);
const avifBox = (size: number[], ...brands: string[]) =>
  buffer(size, ascii("ftyp"), ascii(brands[0] ?? ""), u32(0), ...brands.map(ascii));
const avif = (...brands: string[]) =>
  buffer(u32(16 + 4 * brands.length), ascii("ftyp"), ascii(brands[0] ?? ""), u32(0), ...brands.map(ascii));

describe("getConvertibleMimeType", () => {
  it("maps known extensions case-insensitively", () => {
    expect(getConvertibleMimeType("PNG")).toBe("image/png");
    expect(getConvertibleMimeType("avif")).toBe("image/avif");
  });
  it("ignores GIF, JPEG and inherited object keys", () => {
    for (const extension of ["gif", "jpg", "constructor", "toString", "__proto__"]) {
      expect(getConvertibleMimeType(extension)).toBeNull();
    }
  });
});

describe("isAnimated", () => {
  it("finds an APNG's acTL chunk before the image data", () => {
    const apng = buffer(PNG_SIGNATURE, pngChunk("IHDR", 13), pngChunk("acTL", 8), pngChunk("IDAT", 2));
    const png = buffer(PNG_SIGNATURE, pngChunk("IHDR", 13), pngChunk("IDAT", 2), pngChunk("acTL", 8));
    expect(isAnimated(apng, "image/png")).toBe(true);
    expect(isAnimated(png, "image/png")).toBe(false);
  });
  it("reads the animation flag of an extended WebP", () => {
    expect(isAnimated(webp(0x02), "image/webp")).toBe(true);
    expect(isAnimated(webp(0x10), "image/webp")).toBe(false);
  });
  it("detects an AVIF image sequence by its brand", () => {
    expect(isAnimated(avif("avis", "avif"), "image/avif")).toBe(true);
    expect(isAnimated(avif("avif", "mif1"), "image/avif")).toBe(false);
  });
  it("reads an AVIF box whose size is 0 (to end of file) or a 64-bit largesize", () => {
    const toEnd = avifBox(u32(0), "avif", "avis");
    expect(isAnimated(toEnd, "image/avif")).toBe(true);
    const large = buffer(u32(1), ascii("ftyp"), u32(0), u32(32), ascii("avif"), u32(0), ascii("avis"));
    expect(isAnimated(large, "image/avif")).toBe(true);
    const stillLarge = buffer(u32(1), ascii("ftyp"), u32(0), u32(32), ascii("avif"), u32(0), ascii("mif1"));
    expect(isAnimated(stillLarge, "image/avif")).toBe(false);
  });
  it("finds avis as a compatible brand of an avif major brand", () => {
    expect(isAnimated(avif("avif", "mif1", "avis"), "image/avif")).toBe(true);
  });
  it("treats truncated or unknown data as still", () => {
    expect(isAnimated(new ArrayBuffer(0), "image/png")).toBe(false);
    expect(isAnimated(new ArrayBuffer(3), "image/webp")).toBe(false);
    expect(isAnimated(new ArrayBuffer(4), "image/avif")).toBe(false);
    expect(isAnimated(webp(0x02), "image/bmp")).toBe(false);
  });
});

describe("convertToJpeg", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const stubImage = (width: number, height: number, decode: () => Promise<void>) => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: () => "blob:x", revokeObjectURL: revoke });
    vi.stubGlobal(
      "Image",
      class {
        src = "";
        naturalWidth = width;
        naturalHeight = height;
        decode = decode;
      },
    );
    return revoke;
  };

  it("rejects an image over 16,777,216 pixels and releases the object URL", async () => {
    const revoke = stubImage(4097, 4096, () => Promise.resolve());
    await expect(convertToJpeg(new ArrayBuffer(1), "image/png", 0.9)).rejects.toThrow("too large");
    expect(revoke).toHaveBeenCalledWith("blob:x");
  });
  it("rejects when decoding takes too long", async () => {
    vi.useFakeTimers();
    const revoke = stubImage(1, 1, () => new Promise(() => undefined));
    const result = expect(convertToJpeg(new ArrayBuffer(1), "image/png", 0.9)).rejects.toThrow(
      "timed out",
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    expect(revoke).toHaveBeenCalled();
  });
});
