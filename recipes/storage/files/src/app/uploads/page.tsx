"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

type Upload = { id: string; name: string; size: number };

// Provide a minimal upload, list, download, and delete interface.
export default function UploadsPage() {
  const [files, setFiles] = useState<Upload[]>([]);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    const response = await fetch("/api/uploads", { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? "Could not load uploads.");
    setFiles(result.files);
  }, []);
  useEffect(() => { refresh().catch((error: Error) => setMessage(error.message)); }, [refresh]);

  const upload = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/uploads", { method: "POST", body: new FormData(form) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Upload failed.");
      await refresh();
      form.reset();
      setMessage("File uploaded.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Upload failed."); }
    finally { setBusy(false); }
  };

  const remove = async (id: string) => {
    setBusy(true);
    try {
      const response = await fetch(`/api/uploads/${id}`, { method: "DELETE" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Delete failed.");
      await refresh();
      setMessage("File deleted.");
    } catch (error) { setMessage(error instanceof Error ? error.message : "Delete failed."); }
    finally { setBusy(false); }
  };

  return <main style={{ maxWidth: 720, margin: "40px auto", padding: 20 }}>
    <h1>Files</h1>
    <p>Upload PNG, JPEG, WebP, PDF, or text files up to 5 MB. Files are saved when you return.</p>
    <p>Apps without accounts use shared storage. Apps with accounts keep each user&apos;s files separate.</p>
    <form onSubmit={upload}>
      <label htmlFor="file">Choose a file</label>{" "}
      <input id="file" name="file" type="file" accept=".png,.jpg,.jpeg,.webp,.pdf,.txt" required disabled={busy} />{" "}
      <button type="submit" disabled={busy}>Upload</button>
    </form>
    <p role="status">{message}</p>
    <ul>{files.map((file) => <li key={file.id} style={{ margin: "12px 0" }}>
      <a href={`/api/uploads/${file.id}`}>{file.name}</a>{" "}<span>({file.size} bytes)</span>{" "}
      <button onClick={() => remove(file.id)} disabled={busy} aria-label={`Delete ${file.name}`}>Delete</button>
    </li>)}</ul>
    {!files.length && <p>No files uploaded.</p>}
  </main>;
}
