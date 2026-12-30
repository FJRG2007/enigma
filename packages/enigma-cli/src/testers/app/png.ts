/**
 * The few operations a phone's screenshot needs before an agent reads it: decode, halve, hide a
 * secret, simulate color blindness, encode. Only what `screencap` and `simctl` write is decoded
 * (8 bits per channel, RGB or RGBA, not interlaced).
 */

import { deflateSync, inflateSync } from "node:zlib";

export interface Image {
    width: number;
    height: number;
    /** RGB, 3 bytes per pixel, no padding. */
    rgb: Uint8Array;
}

const MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PIXELS = 40_000_000;

export function decodePng(raw: Buffer): Image {
    const start = raw.indexOf(MAGIC); // a foldable prints a warning before the picture
    if (start < 0) throw new Error("not a PNG");
    const png = raw.subarray(start);
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const type = png[25];
    if (png[24] !== 8 || (type !== 2 && type !== 6) || png[28] !== 0) throw new Error("unexpected PNG: only 8-bit RGB or RGBA, not interlaced");
    if (!width || !height || width * height > MAX_PIXELS) throw new Error("unexpected PNG size");
    const chunks: Buffer[] = [];
    for (let at = 8; at + 8 <= png.length;) {
        const length = png.readUInt32BE(at);
        if (png.toString("latin1", at + 4, at + 8) === "IDAT") chunks.push(png.subarray(at + 8, at + 8 + length));
        at += 12 + length;
    }
    const bpp = type === 6 ? 4 : 3;
    const stride = width * bpp;
    const data = inflateSync(Buffer.concat(chunks), { maxOutputLength: (stride + 1) * height });
    if (data.length !== (stride + 1) * height) throw new Error("truncated PNG");
    const rgb = new Uint8Array(width * height * 3);
    let previous = new Uint8Array(stride);
    let line = new Uint8Array(stride);
    for (let row = 0, out = 0; row < height; row++) {
        const from = row * (stride + 1);
        const filter = data[from]!;
        for (let i = 0; i < stride; i++) {
            const left = i >= bpp ? line[i - bpp]! : 0, up = previous[i]!, corner = i >= bpp ? previous[i - bpp]! : 0;
            let add = 0;
            if (filter === 1) add = left;
            else if (filter === 2) add = up;
            else if (filter === 3) add = (left + up) >> 1;
            else if (filter === 4) {
                const p = left + up - corner;
                const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - corner);
                add = a <= b && a <= c ? left : b <= c ? up : corner;
            }
            line[i] = data[from + 1 + i]! + add;
        }
        for (let i = 0; i < stride; i += bpp) {
            rgb[out++] = line[i]!;
            rgb[out++] = line[i + 1]!;
            rgb[out++] = line[i + 2]!;
        }
        [previous, line] = [line, previous];
    }
    return { width, height, rgb };
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
    return n;
});

/** zlib.crc32 is missing from Node 20. */
function crc32(data: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of data) crc = CRC[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
}

export function encodePng({ width, height, rgb }: Image): Buffer {
    const head = Buffer.alloc(13);
    head.writeUInt32BE(width, 0);
    head.writeUInt32BE(height, 4);
    head[8] = 8;
    head[9] = 2;
    const stride = width * 3;
    const raw = Buffer.alloc((stride + 1) * height);
    // Filter 2 (the difference with the line above): a screenshot is mostly flat, and it packs well.
    for (let row = 0; row < height; row++) {
        const to = row * (stride + 1);
        raw[to] = 2;
        for (let i = 0; i < stride; i++) raw[to + 1 + i] = rgb[row * stride + i]! - (row ? rgb[(row - 1) * stride + i]! : 0);
    }
    return Buffer.concat([MAGIC, chunk("IHDR", head), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** The picture `by` times smaller, each pixel the average of what it covers. */
export function shrink(image: Image, by: number): Image {
    if (by <= 1) return image;
    const width = Math.floor(image.width / by), height = Math.floor(image.height / by);
    const rgb = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            for (let c = 0; c < 3; c++) {
                let sum = 0;
                for (let dy = 0; dy < by; dy++) for (let dx = 0; dx < by; dx++) sum += image.rgb[((y * by + dy) * image.width + x * by + dx) * 3 + c]!;
                rgb[(y * width + x) * 3 + c] = Math.round(sum / (by * by));
            }
        }
    }
    return { width, height, rgb };
}

/** Paints a box over a part of the picture, to hide what it shows. */
export function cover(image: Image, [x1, y1, x2, y2]: readonly [number, number, number, number]): void {
    const clamp = (value: number, most: number): number => Math.min(most, Math.max(0, Math.round(value)));
    const left = clamp(x1, image.width), right = clamp(x2, image.width);
    for (let y = clamp(y1, image.height); y < clamp(y2, image.height); y++) {
        for (let x = left; x < right; x++) image.rgb.set([255, 0, 255], (y * image.width + x) * 3);
    }
}

/** What a person with a full color blindness sees (Machado, Oliveira and Fernandes, 2009). */
const FILTERS: Record<string, number[]> = {
    protanopia: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
    deuteranopia: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
    tritanopia: [1.255528, -0.076749, -0.178779, -0.078411, 0.930809, 0.147602, 0.004733, 0.691367, 0.3039]
};

export const COLOR_FILTERS = Object.keys(FILTERS);

export function colorFilter(image: Image, name: string): void {
    const m = FILTERS[name];
    if (!m) throw new Error(`unknown color filter "${name}": use ${COLOR_FILTERS.join(", ")}`);
    const { rgb } = image;
    const byte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));
    for (let i = 0; i < rgb.length; i += 3) {
        const r = rgb[i]!, g = rgb[i + 1]!, b = rgb[i + 2]!;
        rgb[i] = byte(m[0]! * r + m[1]! * g + m[2]! * b);
        rgb[i + 1] = byte(m[3]! * r + m[4]! * g + m[5]! * b);
        rgb[i + 2] = byte(m[6]! * r + m[7]! * g + m[8]! * b);
    }
}
