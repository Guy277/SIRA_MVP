import { BadRequestException } from "@nestjs/common";

// Photos of a report: JPEG only (the app re-encodes every picture to JPEG before sending it).
export const MAX_PHOTOS_PER_REPORT = 3;
// The web app sends ~0.1–0.4 Mo (1280 px, quality 0.7); a phone camera at quality 0.5 stays under ~2.5 Mo.
export const MAX_PHOTO_BYTES = 3 * 1024 * 1024;

// A JPEG is a list of segments (marker FF xx, then a 2-byte length). The ones that can say who took the photo
// or where are dropped: APP1 (EXIF with GPS position, XMP), APP13 (IPTC), COM (free comment). The picture
// itself (from SOS on) is copied untouched.
const DROPPED = new Set([0xe1, 0xed, 0xfe]);

export function cleanJpeg(input: unknown): Buffer {
  if (!Buffer.isBuffer(input) || input.length === 0) throw new BadRequestException("Photo manquante : envoie une image JPEG.");
  if (input.length > MAX_PHOTO_BYTES) throw new BadRequestException("Photo trop lourde (3 Mo au plus).");
  if (input[0] !== 0xff || input[1] !== 0xd8) throw new BadRequestException("Seules les photos JPEG sont acceptées.");
  const parts: Buffer[] = [input.subarray(0, 2)];
  let offset = 2;
  while (offset + 4 <= input.length) {
    if (input[offset] !== 0xff) throw new BadRequestException("Photo JPEG illisible.");
    const marker = input[offset + 1];
    if (marker === 0xff) { offset += 1; continue; } // fill byte
    if (marker === 0xda) { parts.push(input.subarray(offset)); return Buffer.concat(parts); } // SOS: image data to the end
    const length = input.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > input.length) throw new BadRequestException("Photo JPEG illisible.");
    if (!DROPPED.has(marker)) parts.push(input.subarray(offset, offset + 2 + length));
    offset += 2 + length;
  }
  throw new BadRequestException("Photo JPEG illisible.");
}
