// Recognize saved-work continuation even when older browser feedback added a preview wrapper.
export function isResumeRequest(message: string): boolean {
  const text = message.replace(/^Feedback(?: on preview revision [^\n]+)?:\s*/i, "").trim().toLowerCase();
  return text === "" || text === "continue";
}
