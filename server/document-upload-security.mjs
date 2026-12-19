import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { crc32 } from "node:zlib";
import { matchesDocumentSignature } from "./portal-security-contract.mjs";

const extensions = {
  "image/jpeg": new Set(["jpg", "jpeg"]),
  "image/png": new Set(["png"]),
  "application/pdf": new Set(["pdf"]),
  "image/webp": new Set(["webp"]),
  "video/mp4": new Set(["mp4", "m4v"]),
  "video/quicktime": new Set(["mov"]),
};
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
const MAX_SCANS = 4;
let activeScans = 0;

function failure(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

export function validDocumentName(name, mimeType) {
  if (typeof name !== "string") return false;
  const normalized = name.normalize("NFKC");
  if (!normalized || normalized.length > 255 || /[/\\\x00-\x1f\x7f]/.test(normalized)) return false;
  const extension = normalized.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  return Object.hasOwn(extensions, mimeType) && extensions[mimeType].has(extension);
}

// Envelope checks detect truncation and malformed boundaries. These are not a
// substitute for a complete decoder or a malware scanner.
export function validDocumentEnvelope(b, mimeType, maxBytes = MAX_BYTES) {
  if (!Buffer.isBuffer(b) || b.length > maxBytes || !matchesDocumentSignature(b, mimeType)) return false;
  if (mimeType === "image/jpeg") {
    return b.length >= 12 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9;
  }
  if (mimeType === "application/pdf") {
    if (!/^%PDF-[12]\.[0-9](?:\r\n|\r|\n)/.test(b.subarray(0, 16).toString("latin1"))) return false;
    const tail = b.subarray(Math.max(0, b.length - 2048)).toString("latin1");
    const trailer = /startxref[\t\r\n ]+([0-9]+)[\t\r\n ]+%%EOF[\t\r\n ]*$/.exec(tail);
    if (!trailer) return false;
    const offset = Number(trailer[1]);
    return Number.isSafeInteger(offset) && offset > 0 && offset < b.length &&
      /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(b.subarray(offset, offset + 80).toString("latin1"));
  }
  if (mimeType === "image/png") {
    let offset = 8, first = true, idat = false;
    while (offset + 12 <= b.length) {
      const length = b.readUInt32BE(offset);
      const next = offset + 12 + length;
      if (next > b.length) return false;
      const type = b.toString("ascii", offset + 4, offset + 8);
      if (!/^[A-Za-z]{4}$/.test(type)) return false;
      if (crc32(b.subarray(offset + 4, next - 4)) !== b.readUInt32BE(next - 4)) return false;
      if (first) {
        if (type !== "IHDR" || length !== 13) return false;
        const width = b.readUInt32BE(offset + 8), height = b.readUInt32BE(offset + 12);
        if (!width || !height || width * height > 40_000_000) return false;
      } else if (type === "IHDR") return false;
      first = false;
      if (type === "IDAT" && length > 0) idat = true;
      if (type === "IEND") return length === 0 && idat && next === b.length;
      offset = next;
    }
  }
  return false;
}

function unavailable() {
  return failure(503, "DOCUMENT_SCAN_UNAVAILABLE", "Pemindaian dokumen belum tersedia. Coba lagi nanti.");
}

// A local Unix socket avoids sending sensitive customer files to a third-party
// scanner. No persistent upload, serving or OCR before a clean response.
export async function scanDocumentBytes(bytes, {
  socketPath = process.env.PORTAL_CLAMD_SOCKET,
  timeoutMs = 15000,
  connect = createConnection,
  maxBytes = MAX_BYTES,
} = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes || maxBytes > MAX_MEDIA_BYTES ||
      typeof socketPath !== "string" || !isAbsolute(socketPath) ||
      activeScans >= MAX_SCANS) throw unavailable();
  activeScans++;
  try {
    await new Promise((resolve, reject) => {
      const socket = connect({ path: socketPath });
      const parts = [];
      let count = 0, settled = false, sent = false;
      const timer = setTimeout(() => finish(unavailable()), timeoutMs);
      function finish(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolve();
      }
      socket.on("error", () => finish(unavailable()));
      socket.on("close", () => finish(unavailable()));
      socket.on("connect", () => {
        socket.write("zINSTREAM\0");
        for (let offset = 0; offset < bytes.length; offset += 65536) {
          const chunk = bytes.subarray(offset, offset + 65536);
          const size = Buffer.alloc(4);
          size.writeUInt32BE(chunk.length);
          socket.write(size);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4), () => { sent = true; });
      });
      socket.on("data", chunk => {
        count += chunk.length;
        if (count > 4096) return finish(unavailable());
        parts.push(chunk);
      });
      socket.on("end", () => {
        const reply = Buffer.concat(parts).toString("utf8");
        if (sent && reply === "stream: OK\0") return finish();
        if (/^stream: [^\x00\r\n]+ FOUND\x00$/.test(reply)) {
          return finish(failure(422, "DOCUMENT_MALWARE_DETECTED", "Dokumen ditolak oleh pemindai keamanan."));
        }
        finish(unavailable());
      });
    });
  } finally {
    activeScans--;
  }
}

export async function validateAndScanDocument(file, mimeType, size, scanOptions) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_BYTES) {
    throw failure(413, "DOCUMENT_INVALID_SIZE", "Ukuran dokumen tidak sesuai batas unggahan.");
  }
  if (!validDocumentName(file.name, mimeType)) {
    throw failure(415, "DOCUMENT_INVALID_NAME", "Nama atau ekstensi dokumen tidak sesuai format.");
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length !== size || !validDocumentEnvelope(bytes, mimeType)) {
    throw failure(415, "DOCUMENT_INVALID_STRUCTURE", "Isi atau struktur dokumen tidak sesuai format.");
  }
  await scanDocumentBytes(bytes, scanOptions);
  return bytes;
}

// Storage keys created by the portal contain only ASCII safe segments.
// Never normalize a suspicious key into a different object's key.
export function validObjectPath(path, prefix = "") {
  if (typeof path !== "string" || !path || path.length > 1024) return false;
  if (prefix && (!prefix.endsWith("/") || !path.startsWith(prefix) || path.length <= prefix.length)) return false;
  return path.split("/").every(segment =>
    segment.length > 0 && !/[^A-Za-z0-9._-]/.test(segment) && segment !== "." && segment !== ".."
  );
}

export function validMediaEnvelope(bytes, mimeType, maxBytes = MAX_MEDIA_BYTES) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes) return false;
  if (["image/jpeg", "image/png", "application/pdf"].includes(mimeType)) {
    return validDocumentEnvelope(bytes, mimeType, maxBytes);
  }
  if (mimeType === "image/webp") {
    if (bytes.length < 20 || bytes.toString("latin1", 0, 4) !== "RIFF" ||
        bytes.toString("latin1", 8, 12) !== "WEBP" ||
        bytes.readUInt32LE(4) !== bytes.length - 8) return false;
    let offset = 12, image = false, first = true;
    while (offset + 8 <= bytes.length) {
      const type = bytes.toString("latin1", offset, offset + 4);
      const length = bytes.readUInt32LE(offset + 4);
      const next = offset + 8 + length + (length % 2);
      if (next > bytes.length) return false;
      if (first && !["VP8 ", "VP8L", "VP8X"].includes(type)) return false;
      first = false;
      if ((type === "VP8 " || type === "VP8L" || type === "ANMF") && length > 0) image = true;
      offset = next;
    }
    return image && offset === bytes.length;
  }
  if (mimeType === "video/mp4" || mimeType === "video/quicktime") {
    // Require an ISO BMFF/QuickTime file-type box and bounded top-level boxes.
    // This is only a structural envelope, not a codec decoder.
    let offset = 0, first = true, moov = false, mdat = false;
    while (offset + 8 <= bytes.length) {
      let size = bytes.readUInt32BE(offset), header = 8;
      const type = bytes.toString("latin1", offset + 4, offset + 8);
      if (size === 1) {
        if (offset + 16 > bytes.length) return false;
        const extended = bytes.readBigUInt64BE(offset + 8);
        if (extended > BigInt(bytes.length - offset)) return false;
        size = Number(extended); header = 16;
      } else if (size === 0) size = bytes.length - offset;
      if (size < header || offset + size > bytes.length) return false;
      if (first) {
        if (type !== "ftyp" || size < header + 8) return false;
        const majorBrand = bytes.toString("latin1", offset + header, offset + header + 4);
        if ((mimeType === "video/quicktime") !== (majorBrand === "qt  ")) return false;
      }
      first = false;
      if (type === "moov" && size > header) moov = true;
      if (type === "mdat" && size > header) mdat = true;
      offset += size;
    }
    return moov && mdat && offset === bytes.length;
  }
  return false;
}

export async function validateAndScanMedia(file, mimeType, size, maxBytes = MAX_MEDIA_BYTES, scanOptions) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxBytes || maxBytes > MAX_MEDIA_BYTES) {
    throw failure(413, "MEDIA_INVALID_SIZE", "Ukuran media tidak sesuai batas unggahan.");
  }
  if (!validDocumentName(file.name, mimeType)) {
    throw failure(415, "MEDIA_INVALID_NAME", "Nama atau ekstensi media tidak sesuai format.");
  }
  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.length !== size || !validMediaEnvelope(bytes, mimeType, maxBytes)) {
    throw failure(415, "MEDIA_INVALID_STRUCTURE", "Isi atau struktur media tidak sesuai format.");
  }
  await scanDocumentBytes(bytes, { ...scanOptions, maxBytes, timeoutMs: scanOptions?.timeoutMs ?? 30000 });
  return bytes;
}

export function validCustomerDocumentPath(path, { customerId, companyIds = [], allowCompanyShared = false } = {}) {
  if (!validObjectPath(path, "customers/") || !Number.isSafeInteger(customerId) || customerId <= 0) return false;
  const [kind, owner, scope, folder, ...rest] = path.split("/");
  if (kind !== "customers" || folder !== "documents" || !rest.length ||
      !/^[1-9]\d*$/.test(owner) || !Number.isSafeInteger(Number(owner))) return false;
  if (scope === "unassigned") return Number(owner) === customerId;
  const company = /^company-([1-9]\d*)$/.exec(scope);
  if (!company || !Number.isSafeInteger(Number(company[1])) || !companyIds.includes(Number(company[1]))) return false;
  return Number(owner) === customerId || allowCompanyShared;
}
