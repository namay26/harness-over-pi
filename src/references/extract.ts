import { extname } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { getDocumentProxy } from "unpdf";

export interface ExtractedReference {
  kind: "text" | "pdf" | "image";
  mimeType: string;
  sections: { locator: string; text: string }[];
  width?: number;
  height?: number;
}

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 200_000;
const MAX_PIXELS = 16_000_000;

// Reject impossible or excessive image dimensions without decoding image pixels.
function dimensions(width: number, height: number) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 16_000 || height > 16_000 || width * height > MAX_PIXELS) {
    throw new Error("Image dimensions exceed the supported limit (16 megapixels).");
  }
  return { width, height };
}

// Read PNG dimensions after validating the required header and final chunk signatures.
function pngDimensions(data: Buffer) {
  if (data.length < 45 || !data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
    data.readUInt32BE(8) !== 13 || data.toString("ascii", 12, 16) !== "IHDR" || data.toString("ascii", data.length - 8, data.length - 4) !== "IEND") {
    throw new Error("Invalid or truncated PNG image.");
  }
  return dimensions(data.readUInt32BE(16), data.readUInt32BE(20));
}

// Find a JPEG frame header while checking segment boundaries.
function jpegDimensions(data: Buffer) {
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) throw new Error("Invalid or truncated JPEG image.");
  let offset = 2;
  while (offset + 3 < data.length) {
    if (data[offset++] !== 0xff) break;
    while (data[offset] === 0xff) offset++;
    const marker = data[offset++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker !== undefined && marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > data.length) break;
    const length = data.readUInt16BE(offset);
    if (length < 2 || offset + length > data.length) break;
    if (marker !== undefined && [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      if (length < 8) break;
      return dimensions(data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3));
    }
    offset += length;
  }
  throw new Error("JPEG image has no readable frame dimensions.");
}

// Read supported WebP frame dimensions without loading codecs or native dependencies.
function webpDimensions(data: Buffer) {
  if (data.length < 25 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WEBP" || data.readUInt32LE(4) + 8 !== data.length) {
    throw new Error("Invalid or truncated WebP image.");
  }
  for (let offset = 12; offset + 8 <= data.length;) {
    const type = data.toString("ascii", offset, offset + 4);
    const length = data.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (start + length > data.length) throw new Error("Invalid WebP chunk length.");
    if (type === "VP8X" && length >= 10) return dimensions(data.readUIntLE(start + 4, 3) + 1, data.readUIntLE(start + 7, 3) + 1);
    if (type === "VP8L" && length >= 5 && data[start] === 0x2f) {
      const bits = data.readUInt32LE(start + 1);
      return dimensions((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (type === "VP8 " && length >= 10 && data.toString("hex", start + 3, start + 6) === "9d012a") {
      return dimensions(data.readUInt16LE(start + 6) & 0x3fff, data.readUInt16LE(start + 8) & 0x3fff);
    }
    offset = start + length + (length % 2);
  }
  throw new Error("WebP image has no readable frame dimensions.");
}

// Decode UTF-8 documents into stable line ranges for source attribution.
function extractText(data: Uint8Array, extension: string): ExtractedReference {
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(data).replace(/\r\n?/g, "\n"); }
  catch { throw new Error("Text references must be valid UTF-8."); }
  if (!text.trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error("Reference is empty or contains binary data.");
  if (text.length > MAX_TEXT) throw new Error("Reference text exceeds 200000 characters.");
  const lines = text.split("\n");
  const sections: ExtractedReference["sections"] = [];
  for (let index = 0; index < lines.length; index += 40) {
    const chunk = lines.slice(index, index + 40).join("\n");
    if (chunk.trim()) sections.push({ locator: `L${index + 1}-L${Math.min(index + 40, lines.length)}`, text: chunk });
  }
  return { kind: "text", mimeType: extension === ".md" ? "text/markdown" : "text/plain", sections };
}

// Extract text from bounded PDF pages without evaluating embedded code or fetching assets.
async function extractPdf(data: Uint8Array): Promise<ExtractedReference> {
  if (Buffer.from(data.subarray(0, 5)).toString("ascii") !== "%PDF-") throw new Error("Invalid PDF signature.");
  let document: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  try {
    document = await getDocumentProxy(new Uint8Array(data), {
      useSystemFonts: false, disableFontFace: true, useWorkerFetch: false, enableXfa: false,
      isOffscreenCanvasSupported: false, isImageDecoderSupported: false, useWasm: false,
      cMapUrl: undefined, standardFontDataUrl: undefined, wasmUrl: undefined, iccUrl: undefined,
      disableAutoFetch: true, disableStream: true, disableRange: true, maxImageSize: MAX_PIXELS, stopAtErrors: true,
      verbosity: 0,
    });
    if (await document.getPermissions() !== null) throw new Error("Encrypted PDFs are not supported. Import an unencrypted copy.");
    if (document.numPages > 100) throw new Error("PDF exceeds the 100 page limit.");
    const sections: ExtractedReference["sections"] = [];
    let characters = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map((item) => "str" in item ? `${item.str}${item.hasEOL ? "\n" : " "}` : "").join("").trim();
        characters += text.length;
        if (characters > MAX_TEXT) throw new Error("PDF text exceeds 200000 characters.");
        if (text) sections.push({ locator: `page:${number}`, text });
      } finally { page.cleanup(); }
    }
    if (!sections.length) throw new Error("PDF has no extractable text. Scanned PDFs require OCR, which is not supported.");
    return { kind: "pdf", mimeType: "application/pdf", sections };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (error && typeof error === "object" && "name" in error && error.name === "PasswordException") throw new Error("Encrypted PDFs are not supported. Import an unencrypted copy.");
    if (/^(Encrypted PDFs|PDF exceeds|PDF text exceeds|PDF has no extractable)/.test(message)) throw error;
    throw new Error("PDF is unreadable or malformed. Import a readable text PDF.");
  } finally { await document?.loadingTask.destroy(); }
}

// Isolate PDF parsing so a malformed document cannot block the harness event loop indefinitely.
function boundedPdf(data: Uint8Array): Promise<ExtractedReference> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { referencePdf: true, data }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    const timeout = setTimeout(() => {
      reject(new Error("PDF extraction timed out after 15 seconds."));
      void worker.terminate();
    }, 15_000);
    const cleanup = () => { clearTimeout(timeout); void worker.terminate(); };
    worker.once("message", (message: { result?: ExtractedReference; error?: string }) => {
      cleanup();
      if (message.result) resolve(message.result);
      else reject(new Error(message.error ?? "PDF extraction failed."));
    });
    worker.once("error", () => { cleanup(); reject(new Error("PDF extraction failed or exceeded its resource limit.")); });
    worker.once("exit", () => {
      clearTimeout(timeout);
      reject(new Error("PDF extraction failed or exceeded its resource limit."));
    });
  });
}

// Validate and extract supported local reference formats without making network requests.
export async function extractReference(name: string, data: Uint8Array): Promise<ExtractedReference> {
  if (!data.byteLength) throw new Error("Reference file is empty.");
  if (data.byteLength > MAX_BYTES) throw new Error("Reference exceeds the 5 MB limit.");
  const extension = extname(name).toLowerCase();
  if ([".md", ".txt"].includes(extension)) return extractText(data, extension);
  if (extension === ".pdf") return boundedPdf(data);
  const buffer = Buffer.from(data);
  let size: { width: number; height: number };
  let mimeType: string;
  if (extension === ".png") { size = pngDimensions(buffer); mimeType = "image/png"; }
  else if ([".jpg", ".jpeg"].includes(extension)) { size = jpegDimensions(buffer); mimeType = "image/jpeg"; }
  else if (extension === ".webp") { size = webpDimensions(buffer); mimeType = "image/webp"; }
  else throw new Error("Unsupported reference format. Use Markdown, UTF-8 text, text PDF, PNG, JPEG, or WebP.");
  return { kind: "image", mimeType, ...size, sections: [{ locator: "image", text: `${mimeType} image, ${size.width} × ${size.height} pixels. Visual content requires an image-capable model.` }] };
}

if (!isMainThread && workerData?.referencePdf) {
  void extractPdf(new Uint8Array(workerData.data)).then(
    (result) => parentPort?.postMessage({ result }),
    (error: unknown) => parentPort?.postMessage({ error: error instanceof Error ? error.message : "PDF extraction failed." }),
  );
}
