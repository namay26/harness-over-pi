import { setTimeout as delay } from "node:timers/promises";

try {
  const raw = process.argv[2] ?? "";
  if (Buffer.byteLength(raw) > 16_000) throw new Error("Browser request exceeds the size limit.");
  JSON.parse(raw);
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const response = await fetch("http://127.0.0.1:4010/health", { signal: AbortSignal.timeout(1000) });
      if (response.ok) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error("Browser service did not become ready.");
    await delay(100);
  }
  const response = await fetch("http://127.0.0.1:4010/operate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: raw, signal: AbortSignal.timeout(25_000),
  });
  const output = await response.text();
  if (output.length > 2_800_000) throw new Error("Browser response exceeds the size limit.");
  const result = JSON.parse(output);
  if (!response.ok || result.error) throw new Error(result.error ?? `Browser operation failed (HTTP ${response.status}).`);
  console.log(JSON.stringify(result));
} catch (error) {
  console.log(JSON.stringify({ error: String(error.message ?? "Browser operation failed.").slice(0, 1200) }));
  process.exitCode = 1;
}
