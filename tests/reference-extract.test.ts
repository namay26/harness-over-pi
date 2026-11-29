import { afterEach, describe, expect, it, vi } from "vitest";
import { extractReference } from "../src/references/extract.ts";

// Build small real PDF fixtures with cross-reference offsets and text or image content.
function pdf(pages: string[], mode?: "scan" | "encrypted", fontSize = 12): Uint8Array {
  const imageId = 4 + pages.length * 2;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, index) => `${4 + index * 2} 0 R`).join(" ")}] /Count ${pages.length} >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const [index, text] of pages.entries()) {
    const stream = mode === "scan" ? "q 100 0 0 100 10 10 cm /Scan Do Q" : `BT /F1 ${fontSize} Tf 30 150 Td (${text.replace(/[\\()]/g, "\\$&")}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 3 0 R >> ${mode === "scan" ? `/XObject << /Scan ${imageId} 0 R >>` : ""} >> /Contents ${5 + index * 2} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  if (mode === "scan") objects.push("<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 1 >>\nstream\n\0\nendstream");
  if (mode === "encrypted") objects.push(`<< /Filter /Standard /V 1 /R 2 /Length 40 /O <${"00".repeat(32)}> /U <${"00".repeat(32)}> /P -4 >>`);
  let body = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.slice(1).map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${mode === "encrypted" ? `/Encrypt ${objects.length} 0 R /ID [<${"00".repeat(16)}><${"00".repeat(16)}>]` : ""} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body));
}

const png = () => Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN9kAAAAASUVORK5CYII=", "base64");

afterEach(() => vi.restoreAllMocks());

describe("local reference extraction", () => {
  it("extracts UTF-8 Markdown and stable line ranges without changing user instructions", async () => {
    const source = Array.from({ length: 45 }, (_, index) => `line ${index + 1}`).join("\r\n");
    const result = await extractReference("requirements.MD", Buffer.from(source));
    expect(result.kind).toBe("text");
    expect(result.mimeType).toBe("text/markdown");
    expect(result.sections.map((section) => section.locator)).toEqual(["L1-L40", "L41-L45"]);
    expect(result.sections[1]?.text).toBe("line 41\nline 42\nline 43\nline 44\nline 45");
  });

  it.each([Buffer.alloc(0), Buffer.from("  \n\t"), Buffer.from("binary\0data"), Buffer.from([0xff, 0xfe, 0xff])])("rejects empty, binary, or invalid UTF-8 text", async (data) => {
    await expect(extractReference("requirements.txt", data)).rejects.toThrow();
  });

  it("rejects oversized text and file inputs", async () => {
    await expect(extractReference("requirements.txt", Buffer.from("a".repeat(200_001)))).rejects.toThrow("200000");
    await expect(extractReference("requirements.pdf", Buffer.alloc(5 * 1024 * 1024 + 1))).rejects.toThrow("5 MB");
  });

  it("extracts real PDF text with page attribution and no network requests", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network must not be used"));
    const input = pdf(["Book appointments", "Only owners may edit bookings"]);
    const result = await extractReference("requirements.pdf", input);
    expect(result).toEqual({ kind: "pdf", mimeType: "application/pdf", sections: [
      { locator: "page:1", text: "Book appointments" },
      { locator: "page:2", text: "Only owners may edit bookings" },
    ] });
    expect(fetch).not.toHaveBeenCalled();
    expect(input.byteLength).toBeGreaterThan(0);
  });

  it("rejects scanned PDFs instead of pretending OCR succeeded", async () => {
    await expect(extractReference("scan.pdf", pdf([""], "scan"))).rejects.toThrow("OCR");
  });

  it("rejects password-protected PDFs with an actionable message", async () => {
    await expect(extractReference("protected.pdf", pdf(["secret"], "encrypted"))).rejects.toThrow("Encrypted");
  });

  it("rejects malformed PDFs and excessive page counts", async () => {
    await expect(extractReference("broken.pdf", Buffer.from("%PDF-1.4\nnot a document"))).rejects.toThrow("unreadable");
    await expect(extractReference("wrong.pdf", Buffer.from("text renamed as PDF"))).rejects.toThrow("signature");
    await expect(extractReference("many.pdf", pdf(Array(101).fill("page")))).rejects.toThrow("100 page");
  });

  it("rejects PDF text beyond the extraction budget", async () => {
    await expect(extractReference("long.pdf", pdf(["x".repeat(200_001)], undefined, 0.001))).rejects.toThrow("200000");
  });

  it("validates PNG signature and dimensions", async () => {
    const result = await extractReference("design.png", png());
    expect(result).toMatchObject({ kind: "image", mimeType: "image/png", width: 1, height: 1 });
    await expect(extractReference("design.jpg", png())).rejects.toThrow("JPEG");
    await expect(extractReference("design.png", png().subarray(0, 30))).rejects.toThrow("PNG");
    const oversized = png();
    oversized.writeUInt32BE(10000, 16);
    oversized.writeUInt32BE(10000, 20);
    await expect(extractReference("huge.png", oversized)).rejects.toThrow("megapixels");
  });

  it("reads JPEG frame dimensions with bounded segments", async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 20, 0, 30, 1, 1, 0x11, 0, 0xff, 0xd9]);
    expect(await extractReference("photo.jpeg", jpeg)).toMatchObject({ kind: "image", mimeType: "image/jpeg", width: 30, height: 20 });
    await expect(extractReference("photo.jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff, 0xff, 0xd9]))).rejects.toThrow("dimensions");
  });

  it("reads WebP lossless dimensions and rejects truncated RIFF payloads", async () => {
    const webp = Buffer.alloc(26);
    webp.write("RIFF", 0); webp.writeUInt32LE(18, 4); webp.write("WEBPVP8L", 8); webp.writeUInt32LE(5, 16); webp[20] = 0x2f;
    webp.writeUInt32LE(9 | (19 << 14), 21);
    expect(await extractReference("design.webp", webp)).toMatchObject({ kind: "image", mimeType: "image/webp", width: 10, height: 20 });
    await expect(extractReference("design.webp", webp.subarray(0, 24))).rejects.toThrow("WebP");
  });

  it.each(["image.svg", "image.gif", "document.docx", "archive.zip"])("rejects unsupported format %s", async (name) => {
    await expect(extractReference(name, Buffer.from("data"))).rejects.toThrow("Unsupported");
  });
});
