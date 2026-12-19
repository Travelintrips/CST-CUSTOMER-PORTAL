import { createConnection } from "node:net";
import { isAbsolute } from "node:path";
import { crc32 } from "node:zlib";
import { matchesDocumentSignature } from "./portal-security-contract.mjs";

const extensions = {
  "image/jpeg": new Set(["jpg", "jpeg"]),
  "image/png": new Set(["png"]),
  "application/pdf": new Set(["pdf"]),
};
const MAX_BYTES = 5 * 1024 * 1024;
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
  return Boolean(extensions[mimeType]?.has(extension));
}

// Envelope checks detect truncation and malformed boundaries. These are not a
// substitute for a complete decoder or a malware scanner.
export function validDocumentEnvelope(b, mimeType) {
  if (!Buffer.isBuffer(b) || b.length > MAX_BYTES || !matchesDocumentSignature(b, mimeType)) return false;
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
} = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES ||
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
