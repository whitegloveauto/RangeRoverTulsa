import { supabaseAdmin } from "@/lib/supabase";
import { kvGet, kvSet } from "@/lib/kv";

// A dealership has one current slug (dealer_dealerships.slug) and can keep answering to slugs it had
// before: changing the slug never breaks anything that still uses the old one.
// Old slugs live in dealer_program_settings "slug-aliases": { [oldSlug]: dealershipId }.

export const SLUG_ALIASES = "slug-aliases";
export const cleanSlug = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

export async function slugAliases(): Promise<Record<string, string>> {
  const a = await kvGet<Record<string, string>>(SLUG_ALIASES, {});
  return a && typeof a === "object" ? a : {};
}

// The dealership a slug points to: its current slug first, then any slug it used to have.
export async function dealershipIdForSlug(slug: unknown): Promise<string | null> {
  const s = cleanSlug(slug);
  if (!s) return null;
  const { data } = await supabaseAdmin.from("dealer_dealerships").select("id").eq("slug", s).maybeSingle();
  if (data?.id) return data.id as string;
  return (await slugAliases())[s] || null;
}

// Is this slug free for `forId` (a new dealership when null)? Checks current slugs and old ones.
export async function slugTakenBy(slug: string, forId: string | null): Promise<string | null> {
  const { data } = await supabaseAdmin.from("dealer_dealerships").select("id, name").eq("slug", slug).maybeSingle();
  if (data && data.id !== forId) return data.name as string;
  const owner = (await slugAliases())[slug];
  if (owner && owner !== forId) {
    const { data: d } = await supabaseAdmin.from("dealer_dealerships").select("name").eq("id", owner).maybeSingle();
    return `${d?.name || "another dealership"} (an old slug)`;
  }
  return null;
}

// After a dealership's slug changed from `from` to `to`: keep `from` working, and if `to` was one of
// its own old slugs, it is the current one again.
export async function keepOldSlug(id: string, from: string, to: string): Promise<boolean> {
  const a = await slugAliases();
  if (from && from !== to) a[from] = id;
  if (a[to] === id) delete a[to];
  const ok = await kvSet(SLUG_ALIASES, a);
  // the fallback dealership for unknown addresses is named by slug — keep it pointing at the same one
  const { data: s } = await supabaseAdmin.from("dealer_program_settings").select("value").eq("key", "default_dealership_slug").maybeSingle();
  if (s?.value && cleanSlug(s.value) === from) await supabaseAdmin.from("dealer_program_settings").update({ value: to }).eq("key", "default_dealership_slug");
  return ok;
}
