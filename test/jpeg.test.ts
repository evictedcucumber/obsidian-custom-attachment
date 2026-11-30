import { describe, expect, it } from "vitest";
import { isAnimated } from "../src/jpeg";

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
const avif = (...brands: string[]) =>
  buffer(u32(16 + 4 * brands.length), ascii("ftyp"), ascii(brands[0] ?? ""), u32(0), ...brands.map(ascii));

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
  it("treats truncated or unknown data as still", () => {
    expect(isAnimated(new ArrayBuffer(0), "image/png")).toBe(false);
    expect(isAnimated(new ArrayBuffer(3), "image/webp")).toBe(false);
    expect(isAnimated(new ArrayBuffer(4), "image/avif")).toBe(false);
    expect(isAnimated(webp(0x02), "image/bmp")).toBe(false);
  });
});
