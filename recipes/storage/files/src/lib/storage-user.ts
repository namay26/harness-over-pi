// Use shared storage when the app does not require accounts.
export async function getStorageOwner(): Promise<string> {
  return "public";
}
