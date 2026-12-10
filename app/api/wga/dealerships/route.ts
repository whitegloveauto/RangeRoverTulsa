import { brandLogos } from "@/lib/brandLogo";
import { getBillingTerms, saveBillingTerms, termsLabel } from "@/lib/billing";
import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { supabaseAdmin } from "@/lib/supabase";
import { requireWgaPerm } from "@/lib/session";
import { cleanSlug, keepOldSlug, slugAliases, slugTakenBy } from "@/lib/dealerSlugs";
import { getShopMonkeyCustomer, searchShopMonkeyCustomers, smCustomerKey, type SmCustomerLink } from "@/lib/shopmonkey";
import { kvGet, kvSet } from "@/lib/kv";

export const runtime = "nodejs";

// GET — dealerships + their users
export async function GET() {
  const s = await requireWgaPerm("dealerships");
  if (!s) return NextResponse.json({ error: "You don't have access to this." }, { status: 403 });
  const [d, u] = await Promise.all([
    supabaseAdmin.from("dealer_dealerships").select("id, slug, name, short_name, brand, brand_key, hostnames, logo_url, theme_override, location, billing_terms, active, hide_cost_from_users, created_at").order("name"),
    supabaseAdmin.from("dealer_users").select("id, dealership_id, email, name, role, active, must_change_password, last_login_at").order("name"),
  ]);
  const { data: brands } = await supabaseAdmin.from("dealer_brands").select("key, name, make, logo_light_url, theme, tagline").order("name");
  if (d.error || u.error) return NextResponse.json({ error: "Could not load dealerships." }, { status: 500 });
  const aliases = await slugAliases();
  const dealerships = await Promise.all((d.data || []).map(async (x: any) => {
    const billing = await getBillingTerms(x.id, x.billing_terms);
    const sm_customer = await kvGet<SmCustomerLink | null>(smCustomerKey(x.id), null);
    return { ...x, billing, billing_label: termsLabel(billing), old_slugs: Object.keys(aliases).filter((k) => aliases[k] === x.id), sm_customer: sm_customer?.id ? sm_customer : null };
  }));
  return NextResponse.json({ dealerships, users: u.data || [], brands: (brands || []).map((b: any) => ({ ...b, logo_light_url: brandLogos(b).screen })) });
}

// POST — actions
//  dealership.update   {id, name?, short_name?, slug?, location?, active?, hide_cost_from_users?, billing_terms?}
//                      a new slug keeps the old one working
//  dealership.sm_search {q}                  ShopMonkey customers matching q
//  dealership.sm_link   {id, customer_id}    every order for this dealership goes on that ShopMonkey customer
//  dealership.password {id, password}        (legacy shared password)
//  user.create         {dealership_id, email, name, role, password}
//  user.update         {id, name?, role?, active?}
//  user.password       {id, password}
export async function POST(req: Request) {
  const s = await requireWgaPerm("dealerships");
  if (!s) return NextResponse.json({ error: "You don't have access to this." }, { status: 403 });
  let b: any;
  try {
    b = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }
  const fail = (m: string, c = 500) => NextResponse.json({ error: m }, { status: c });

  switch (b.action) {
    // dealership.create {name, slug, short_name?, brand_key, location?, hostnames?, billing_terms?, copy_pricing_from?, admin_name?, admin_email?, admin_password?}
    case "dealership.create": {
      const name = String(b.name || "").trim();
      const slug = String(b.slug || "").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");
      const brand_key = String(b.brand_key || "").trim();
      if (!name || !slug || !brand_key) return fail("Name, slug and brand are required.", 400);
      const takenBy = await slugTakenBy(slug, null);
      if (takenBy) return fail(`That slug is already used by ${takenBy}.`, 400);
      const { data: br } = await supabaseAdmin.from("dealer_brands").select("key, make").eq("key", brand_key).maybeSingle();
      if (!br) return fail("Unknown brand.", 400);
      const hostnames = String(b.hostnames || "").split(/[,\s]+/).map((h: string) => h.trim().toLowerCase()).filter(Boolean);
      const sharedPw = await bcrypt.hash(require("crypto").randomBytes(12).toString("base64url"), 10); // unusable until set
      const { data: created, error } = await supabaseAdmin
        .from("dealer_dealerships")
        .insert({ name, slug, short_name: b.short_name || null, brand: br.make, brand_key, location: b.location || null, hostnames, billing_terms: Number(b.billing_terms ?? 30), active: true, hide_cost_from_users: false, password_hash: sharedPw, theme_override: {} })
        .select("id")
        .single();
      if (error) return fail(error.code === "23505" ? "That slug is already taken." : "Could not create dealership.");
      // A pre-seeded brand has colors but no catalog yet: clone services + packages from Land Rover so pricing isn't empty.
      const { count } = await supabaseAdmin.from("dealer_services").select("id", { count: "exact", head: true }).eq("brand_key", brand_key);
      if (!count) {
        const { data: svcs } = await supabaseAdmin.from("dealer_services").select("*").eq("brand_key", "land-rover").order("sort_order");
        for (const svc of svcs || []) {
          const { id: oldId, created_at, updated_at, ...rest } = svc as any;
          const { data: ns } = await supabaseAdmin.from("dealer_services").insert({ ...rest, brand: br.make, brand_key, key: `${rest.key}-${brand_key}` }).select("id").single();
          if (!ns) continue;
          const { data: items } = await supabaseAdmin.from("dealer_service_items").select("*").eq("service_id", oldId);
          if (items?.length) await supabaseAdmin.from("dealer_service_items").insert(items.map(({ id, created_at, updated_at, ...it }: any) => ({ ...it, service_id: ns.id })));
        }
      }
      // copy WGA cost / suggested retail from a sibling dealership of the same brand
      if (b.copy_pricing_from) {
        const { data: src } = await supabaseAdmin.from("dealer_model_pricing").select("brand, model, item_id, cost, suggested_retail").eq("dealership_id", b.copy_pricing_from);
        if (src?.length) await supabaseAdmin.from("dealer_model_pricing").insert(src.map((r) => ({ ...r, dealership_id: created.id, updated_by: s.userEmail })));
      }
      // first dealer admin login
      if (b.admin_email && b.admin_password) {
        if (String(b.admin_password).length < 8) return fail("Admin password must be 8+ characters.", 400);
        await supabaseAdmin.from("dealer_users").insert({ dealership_id: created.id, email: String(b.admin_email).trim().toLowerCase(), name: b.admin_name || "Dealer admin", role: "admin", password_hash: await bcrypt.hash(String(b.admin_password), 10), must_change_password: true, active: true });
      }
      return NextResponse.json({ ok: true, id: created.id });
    }
    case "dealership.update": {
      const patch: any = { updated_at: new Date().toISOString() };
      for (const k of ["name", "short_name", "location", "active", "hide_cost_from_users", "billing_terms", "brand_key", "logo_url", "theme_override"]) if (b[k] !== undefined) patch[k] = b[k];
      for (const k of ["name", "short_name", "location"]) if (typeof patch[k] === "string") patch[k] = patch[k].replace(/\s+/g, " ").trim() || (k === "name" ? "" : null);
      if (patch.name === "") return fail("The dealership needs a name.", 400);
      const { data: cur } = await supabaseAdmin.from("dealer_dealerships").select("id, slug, name").eq("id", b.id).maybeSingle();
      if (!cur) return fail("Dealership not found.", 404);
      let newSlug: string | null = null;
      if (b.slug !== undefined) {
        newSlug = cleanSlug(b.slug);
        if (!newSlug) return fail("The slug can only use letters, numbers and dashes.", 400);
        if (newSlug === cur.slug) newSlug = null;
        else {
          const takenBy = await slugTakenBy(newSlug, cur.id);
          if (takenBy) return fail(`That slug is already used by ${takenBy}.`, 400);
          patch.slug = newSlug;
        }
      }
      if (b.billing_terms !== undefined) {
        const n = Number(b.billing_terms);
        if (!Number.isInteger(n) || n < 0 || n > 180) return fail("Net terms must be a whole number of days (0–180).", 400);
        patch.billing_terms = n;
      }
      if (b.hostnames !== undefined) patch.hostnames = String(Array.isArray(b.hostnames) ? b.hostnames.join(",") : b.hostnames).split(/[,\s]+/).map((h: string) => h.trim().toLowerCase()).filter(Boolean);
      if (b.brand_key) {
        const { data: br } = await supabaseAdmin.from("dealer_brands").select("make").eq("key", b.brand_key).maybeSingle();
        if (br) patch.brand = br.make;
      }
      const { error } = await supabaseAdmin.from("dealer_dealerships").update(patch).eq("id", b.id);
      if (error) return fail(error.code === "23505" ? "That slug is already taken." : "Could not update dealership.");
      const notes: string[] = [];
      if (newSlug) {
        const kept = await keepOldSlug(cur.id, cur.slug, newSlug);
        notes.push(kept ? `Slug is now "${newSlug}" — "${cur.slug}" still works too.` : `Slug is now "${newSlug}", but the old one could not be kept — tell Claude.`);
      }
      return NextResponse.json({ ok: true, notes });
    }
    case "dealership.sm_search": {
      const q = String(b.q || "").trim();
      if (q.length < 2) return fail("Type at least 2 letters.", 400);
      const r = await searchShopMonkeyCustomers(q);
      return r.ok ? NextResponse.json({ ok: true, customers: r.customers }) : fail(r.error || "ShopMonkey search failed.", 502);
    }
    case "dealership.sm_link": {
      if (!b.id || !b.customer_id) return fail("Pick a ShopMonkey customer.", 400);
      const { data: dl } = await supabaseAdmin.from("dealer_dealerships").select("id").eq("id", b.id).maybeSingle();
      if (!dl) return fail("Dealership not found.", 404);
      const c = await getShopMonkeyCustomer(String(b.customer_id));
      if (!c) return fail("That customer wasn't found in ShopMonkey.", 404);
      const link: SmCustomerLink = { id: c.id, name: c.name, linked_at: new Date().toISOString(), by: s.userName || "WGA" };
      if (!(await kvSet(smCustomerKey(dl.id), link))) return fail("Could not save the link.");
      return NextResponse.json({ ok: true, sm_customer: link });
    }
    case "dealership.billing": {
      // { id, billing: { cycle: receipt|weekly|biweekly|net, net_days?, pay_day?, anchor? } }
      if (!b.id || !b.billing) return fail("Missing billing terms.", 400);
      const t = await saveBillingTerms(b.id, b.billing);
      return NextResponse.json({ ok: true, billing: t, billing_label: termsLabel(t) });
    }
    case "dealership.password": {
      if (!b.password || String(b.password).length < 8) return fail("Password must be at least 8 characters.", 400);
      const hash = await bcrypt.hash(String(b.password), 10);
      const { error } = await supabaseAdmin.from("dealer_dealerships").update({ password_hash: hash }).eq("id", b.id);
      return error ? fail("Could not set password.") : NextResponse.json({ ok: true });
    }
    case "user.create": {
      const email = String(b.email || "").trim().toLowerCase();
      const name = String(b.name || "").trim();
      if (!b.dealership_id || !email || !name) return fail("Dealership, name and email are required.", 400);
      if (!b.password || String(b.password).length < 8) return fail("Temporary password must be at least 8 characters.", 400);
      const hash = await bcrypt.hash(String(b.password), 10);
      const { data, error } = await supabaseAdmin
        .from("dealer_users")
        .insert({ dealership_id: b.dealership_id, email, name, role: b.role === "admin" ? "admin" : "user", password_hash: hash, must_change_password: true })
        .select("id, dealership_id, email, name, role, active, must_change_password, last_login_at")
        .single();
      if (error) return fail(error.code === "23505" ? "That email already has a login." : "Could not create user.");
      return NextResponse.json({ ok: true, user: data });
    }
    case "user.update": {
      const patch: any = {};
      if (b.name !== undefined) patch.name = String(b.name).trim();
      if (b.role !== undefined) patch.role = b.role === "admin" ? "admin" : "user";
      if (b.active !== undefined) patch.active = !!b.active;
      const { error } = await supabaseAdmin.from("dealer_users").update(patch).eq("id", b.id);
      return error ? fail("Could not update user.") : NextResponse.json({ ok: true });
    }
    case "user.password": {
      if (!b.password || String(b.password).length < 8) return fail("Password must be at least 8 characters.", 400);
      const hash = await bcrypt.hash(String(b.password), 10);
      const { error } = await supabaseAdmin.from("dealer_users").update({ password_hash: hash, must_change_password: true }).eq("id", b.id);
      return error ? fail("Could not reset password.") : NextResponse.json({ ok: true });
    }
    default:
      return fail("Unknown action.", 400);
  }
}
