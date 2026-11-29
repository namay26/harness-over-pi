import { redirect } from "next/navigation";
import Link from "next/link";
import { getCurrentUser } from "@/lib/require-user";
import { SignOut } from "@/components/sign-out";

export const dynamic = "force-dynamic";

export default async function AccountPage() {
  const user = await getCurrentUser();
  if (!user) redirect("/sign-in");
  return <main className="mx-auto max-w-md space-y-4 p-6">
    <h1 className="text-2xl font-semibold">Account</h1>
    <p>Signed in as {user.name}</p><p>{user.email}</p>
    <Link className="block underline" href="/">Back to app</Link>
    <SignOut />
  </main>;
}
