import { randomBytes } from "node:crypto";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { fitImageForModel, MODEL_IMAGE_MAX_BYTES } from "./run-turn-images.js";

async function noisePng(width: number, height: number) {
  return sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
}

describe("fitImageForModel", () => {
  it("shrinks a large picture and keeps its shape", async () => {
    const data = await noisePng(3000, 1500);
    const fitted = await fitImageForModel({ name: "photo.png", mimeType: "image/png", data });
    const size = await sharp(fitted.data).metadata();

    expect(fitted).toMatchObject({ name: "photo.png", mimeType: "image/jpeg" });
    expect([size.format, size.width, size.height]).toEqual(["jpeg", 2048, 1024]);
    expect(fitted.data.byteLength).toBeLessThan(data.byteLength / 4);
  });

  it("applies the camera's rotation, which the smaller copy no longer carries", async () => {
    const data = await sharp(await noisePng(1600, 1200))
      .withMetadata({ orientation: 6 })
      .png()
      .toBuffer();
    const fitted = await fitImageForModel({ name: "photo.png", mimeType: "image/png", data });
    const size = await sharp(fitted.data).metadata();

    expect([size.width, size.height]).toEqual([1200, 1600]);
  });

  it("leaves small and unreadable pictures untouched", async () => {
    const small = { name: "s.png", mimeType: "image/png" as const, data: await noisePng(20, 20) };
    const broken = {
      name: "b.png",
      mimeType: "image/png" as const,
      data: randomBytes(MODEL_IMAGE_MAX_BYTES + 1),
    };

    expect(await fitImageForModel(small)).toBe(small);
    expect(await fitImageForModel(broken)).toBe(broken);
  });
});
