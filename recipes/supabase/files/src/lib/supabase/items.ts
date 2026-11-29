import { createSupabaseServerClient } from "./server";

// Read application items under the current request's reviewed RLS policy.
export async function listItems() {
  const client = await createSupabaseServerClient();
  const { data, error } = await client.from("app_items").select("id,title,created_at").order("created_at", { ascending: false }).limit(100);
  if (error) throw new Error("Could not read items. Verify the reviewed Supabase schema and RLS policies are applied.");
  return data;
}

// Insert an item using the authenticated owner's database default or shared public policy.
export async function createItem(title: string) {
  if (!title.trim() || title.length > 500) throw new Error("Item title must contain 1–500 characters.");
  const client = await createSupabaseServerClient();
  const { error } = await client.from("app_items").insert({ title: title.trim() });
  if (error) throw new Error("Could not save this item.");
}

// Remove only records the request's RLS policy permits deleting.
export async function removeItem(id: string) {
  const client = await createSupabaseServerClient();
  const { error } = await client.from("app_items").delete().eq("id", id);
  if (error) throw new Error("Could not delete this item.");
}
