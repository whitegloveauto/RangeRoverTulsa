import { supabaseAdmin } from "@/lib/supabase";

// Fires the dealer-order-sm edge function, which creates the ShopMonkey RO for a submitted order
// and writes sm_order_id / sm_order_number (or sm_sync_error) back onto dealer_quotes.
// Best-effort: never throws, so a ShopMonkey hiccup can't block the dealer's submission.
export async function createShopMonkeyTicket(quoteId: string): Promise<{ ok: boolean; number?: string; error?: string }> {
  try {
    const url = process.env.SUPABASE_URL;
    if (!url) return { ok: false, error: "SUPABASE_URL not set" };
    const { data: row } = await supabaseAdmin.from("dealer_program_settings").select("value").eq("key", "sm_internal_token").maybeSingle();
    if (!row?.value) return { ok: false, error: "sm_internal_token not set" };

    const r = await fetch(`${url}/functions/v1/dealer-order-sm`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": row.value },
      body: JSON.stringify({ quote_id: quoteId }),
      signal: AbortSignal.timeout(25000),
    });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, number: j.sm_order_number ? String(j.sm_order_number) : undefined };
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ---- Dealer order number → ShopMonkey vehicle "Unit" field ------------------------------------
// ShopMonkey keeps "Unit" on the vehicle (PUT /v3/vehicle/:id { unit }). We write the dealer's
// order number (e.g. Q-20261109-AB12) there so the shop can match the RO to the dealer's order.
// Goes through the dealer-order-sm edge function's raw probe (the ShopMonkey key never leaves
// Supabase), then reads the vehicle back to confirm. Result is remembered per order
// (dealer_program_settings sm-unit:<quoteId>) so it's done once; failures retry after 6 hours.

async function smToken(): Promise<string> {
  const { data } = await supabaseAdmin.from("dealer_program_settings").select("value").eq("key", "sm_internal_token").maybeSingle();
  return data?.value ? String(data.value) : "";
}

export async function smRaw(token: string, method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
  const r = await fetch(`${process.env.SUPABASE_URL}/functions/v1/dealer-order-sm`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-token": token },
    body: JSON.stringify({ probe: "raw", method, path, ...(body !== undefined ? { body, json: body, payload: body } : {}) }),
    signal: AbortSignal.timeout(12000),
  });
  const j: any = await r.json().catch(() => ({}));
  return { ok: r.ok && !!j.ok, status: j.status ?? r.status, data: j.data?.data ?? j.data, error: j.error };
}

const unitKey = (quoteId: string) => `sm-unit:${quoteId}`;

export async function setShopMonkeyUnit(quoteId: string, opts: { force?: boolean } = {}): Promise<{ ok: boolean; note: string }> {
  try {
    const { data: q } = await supabaseAdmin.from("dealer_quotes").select("quote_number, sm_order_id").eq("id", quoteId).maybeSingle();
    if (!q?.sm_order_id) return { ok: false, note: "no ShopMonkey RO yet" };
    const { data: mark } = await supabaseAdmin.from("dealer_program_settings").select("value").eq("key", unitKey(quoteId)).maybeSingle();
    const prev = mark?.value ? (typeof mark.value === "string" ? JSON.parse(mark.value) : mark.value) : null;
    if (!opts.force && prev?.ok && prev.unit === q.quote_number) return { ok: true, note: "already set" };
    if (!opts.force && prev && !prev.ok && Date.now() - Date.parse(prev.at) < 6 * 3600000) return { ok: false, note: `waiting to retry (${prev.note})` };

    const token = await smToken();
    if (!token) return { ok: false, note: "sm_internal_token not set" };
    const remember = async (ok: boolean, note: string) => {
      await supabaseAdmin.from("dealer_program_settings").upsert({ key: unitKey(quoteId), value: JSON.stringify({ ok, note, unit: q.quote_number, at: new Date().toISOString() }) }, { onConflict: "key" });
      console.log(`[sm unit] ${q.quote_number} ${ok ? "OK" : "FAILED"} — ${note}`);
      return { ok, note };
    };
    const ro = await smRaw(token, "GET", `/order/${encodeURIComponent(q.sm_order_id)}`);
    const vehicleId = ro.data?.vehicleId ?? ro.data?.vehicle?.id;
    if (!ro.ok || !vehicleId) return remember(false, `couldn't read the RO's vehicle (ShopMonkey ${ro.status})`);
    const before = await smRaw(token, "GET", `/vehicle/${encodeURIComponent(vehicleId)}`);
    if (before.ok && String(before.data?.unit ?? "") === q.quote_number) return remember(true, "unit already matches");
    const put = await smRaw(token, "PUT", `/vehicle/${encodeURIComponent(vehicleId)}`, { unit: q.quote_number });
    const after = await smRaw(token, "GET", `/vehicle/${encodeURIComponent(vehicleId)}`);
    if (after.ok && String(after.data?.unit ?? "") === q.quote_number) return remember(true, `unit set on vehicle ${vehicleId}`);
    return remember(false, `PUT /vehicle → ${put.status}${put.error ? ` ${String(put.error).slice(0, 120)}` : ""}; unit still "${after.data?.unit ?? ""}"`);
  } catch (e: any) {
    console.log(`[sm unit] error ${String(e?.message || e)}`);
    return { ok: false, note: String(e?.message || e) };
  }
}

// ---- Shop labor rates (for the per-package ticket builds) -------------------------------------
// The named, non-employee labor rates set up in ShopMonkey (Standard Labor, Ceramic Coating Labor…).
// Employee pay rates live in the same list and are never returned. Kept for 10 minutes.
let ratesMemo: { at: number; rates: { name: string; rate: number }[] } | null = null;
export async function shopLaborRates(): Promise<{ name: string; rate: number }[]> {
  if (ratesMemo && Date.now() - ratesMemo.at < 600_000) return ratesMemo.rates;
  try {
    const token = await smToken();
    if (!token) return [];
    const r = await smRaw(token, "GET", "/labor_rate");
    const list: any[] = Array.isArray(r.data) ? r.data : [];
    const rates = list
      .filter((x) => x && !x.deleted && !x.isEmployeeRate && typeof x.valueCents === "number" && x.name)
      .map((x) => ({ name: String(x.name), rate: x.valueCents / 100 }))
      .sort((a, b) => (/standard/i.test(b.name) ? 1 : 0) - (/standard/i.test(a.name) ? 1 : 0) || a.name.localeCompare(b.name));
    if (r.ok) ratesMemo = { at: Date.now(), rates };
    return rates;
  } catch {
    return [];
  }
}

// ---- Dealership renamed → its customer in ShopMonkey ------------------------------------------
// The ticket builder files each dealer RO under the ShopMonkey customer whose name matches the
// dealership's name. When a dealership is renamed, rename that customer too, so new ROs stay on
// the same customer (and its invoices show the new name). Only a customer whose name is exactly
// the old name is touched; if ShopMonkey already has a customer with the new name, nothing changes.
const custNorm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const custName = (c: any) => String(c?.companyName || [c?.firstName, c?.lastName].filter(Boolean).join(" ") || c?.name || "");

export async function renameShopMonkeyCustomer(oldName: string, newName: string): Promise<{ ok: boolean; changed: boolean; note: string }> {
  try {
    if (custNorm(oldName) === custNorm(newName)) return { ok: true, changed: false, note: "" };
    const token = await smToken();
    if (!token) return { ok: false, changed: false, note: "ShopMonkey isn't connected, so its customer name was not changed." };
    const terms = Array.from(new Set([oldName.toLowerCase().trim(), custNorm(oldName), newName.toLowerCase().trim(), custNorm(newName)].filter(Boolean)));
    const found = new Map<string, any>();
    for (const t of terms) {
      const r = await smRaw(token, "POST", "/customer/search", { limit: 25, where: { normalizedName: { contains: t } } });
      if (!r.ok) return { ok: false, changed: false, note: `Couldn't search ShopMonkey (${r.status}), so its customer name was not changed.` };
      const list: any[] = Array.isArray(r.data) ? r.data : Array.isArray(r.data?.data) ? r.data.data : [];
      for (const c of list) if (c?.id && !c.deleted) found.set(String(c.id), c);
    }
    const all = Array.from(found.values());
    const olds = all.filter((c) => custNorm(custName(c)) === custNorm(oldName));
    const news = all.filter((c) => custNorm(custName(c)) === custNorm(newName));
    if (news.length) {
      return { ok: true, changed: false, note: `ShopMonkey already has a customer named "${custName(news[0])}", so new ROs will go on that customer.${olds.length ? ` The "${custName(olds[0])}" customer was left as it is.` : ""}` };
    }
    if (!olds.length) return { ok: true, changed: false, note: `No ShopMonkey customer is named "${oldName}", so nothing changed there.` };
    let done = 0;
    const failed: string[] = [];
    for (const c of olds) {
      const u = await smRaw(token, "PUT", `/customer/${c.id}`, { companyName: newName });
      const back = u.ok ? await smRaw(token, "GET", `/customer/${c.id}`) : null;
      if (back?.ok && custName(back.data) === newName) done++;
      else failed.push(String(u.ok ? "not saved" : u.status));
    }
    if (failed.length) return { ok: false, changed: done > 0, note: `Couldn't rename the ShopMonkey customer "${oldName}" (${failed.join(", ")}). Rename it to "${newName}" in ShopMonkey so new ROs stay on it.` };
    return { ok: true, changed: true, note: `ShopMonkey customer renamed to "${newName}"${done > 1 ? ` (${done} records)` : ""}.` };
  } catch (e: any) {
    return { ok: false, changed: false, note: `Couldn't reach ShopMonkey (${String(e?.message || e).slice(0, 80)}), so its customer name was not changed.` };
  }
}
