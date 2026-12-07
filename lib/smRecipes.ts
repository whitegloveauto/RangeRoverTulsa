import { kvGet, kvSet } from "./kv";

// ShopMonkey "build" for a package: the labor and material lines the RO service gets when a dealer
// orders it. White Glove only — never sent to a dealership.
//
// A package's dealer price changes by model, so exactly one line "absorbs the difference": every
// other line is fixed (hours × rate, quantity × price) and that one line is priced at whatever is
// left, so the service always totals the dealer price. If the fixed lines alone are more than the
// dealer price, the ticket builder lands the price with a discount on the service.
//
// A package can have several builds: one for "every vehicle" and any number that each apply only to
// the vehicles checked for them (a checked vehicle uses its own build, everything else the general one).
//
// Stored as one JSON map in dealer_program_settings (key "sm-recipes"): { [itemId]: SmRecipe }.
// The dealer-order-sm edge function reads the same key.

import { buildsOf, modelKey, type SmBuild, type SmRecipe, type SmRecipeLine } from "./smRecipeShared";
export type { SmBuild, SmRecipe, SmRecipeLine } from "./smRecipeShared";

export const SM_RECIPES_KEY = "sm-recipes";
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);

export async function getRecipes(): Promise<Record<string, SmRecipe>> {
  return kvGet<Record<string, SmRecipe>>(SM_RECIPES_KEY, {});
}

// Clean + check what the editor sent. Returns the recipe (null = no build: one line at the dealer price) or an error.
export function cleanRecipe(input: any): { recipe: { lines: SmRecipeLine[] } | null } | { error: string } {
  const raw: any[] = Array.isArray(input?.lines) ? input.lines : [];
  if (!raw.length) return { recipe: null };
  if (raw.length > 20) return { error: "A build can have up to 20 lines." };
  const lines: SmRecipeLine[] = [];
  for (const [i, l] of raw.entries()) {
    const kind = l?.kind === "labor" ? "labor" : l?.kind === "material" ? "material" : null;
    const name = String(l?.name || "").trim().slice(0, 120);
    const qty = num(l?.qty);
    const balance = !!l?.balance;
    if (!kind) return { error: `Line ${i + 1}: pick labor or material.` };
    if (!name) return { error: `Line ${i + 1} needs a name.` };
    if (!(qty > 0) || qty > 10000) return { error: `"${name}" needs ${kind === "labor" ? "hours" : "a quantity"} above zero.` };
    const p = num(l?.price);
    const price = balance || Number.isNaN(p) ? null : p;
    if (price !== null && (price < 0 || price > 100000)) return { error: `"${name}" has a price that doesn't look right.` };
    if (kind === "material" && !balance && price === null) return { error: `"${name}" needs a price each (use 0 for a no-charge line), or make it the line that absorbs the difference.` };
    const line: SmRecipeLine = { kind, name, qty: Math.round(qty * 100) / 100, price: price === null ? null : Math.round(price * 100) / 100 };
    if (kind === "material") {
      const c = num(l?.cost);
      if (!Number.isNaN(c) && c >= 0 && c <= 100000) line.cost = Math.round(c * 100) / 100;
      const pn = String(l?.part_number || "").trim().slice(0, 60);
      if (pn) line.part_number = pn;
    }
    if (balance) line.balance = true;
    lines.push(line);
  }
  const b = lines.filter((l) => l.balance).length;
  if (b !== 1) return { error: "Pick exactly one line to absorb the difference, so the ticket always totals the dealer price." };
  return { recipe: { lines } };
}

// Which vehicles a build is for: null = every vehicle without its own build, else the checked models.
export function cleanModels(input: any): { models: string[] | null } | { error: string } {
  if (input === null || input === undefined) return { models: null };
  if (!Array.isArray(input)) return { error: "Invalid vehicle list." };
  const seen = new Set<string>();
  const models: string[] = [];
  for (const m of input) {
    const name = String(m ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!name || seen.has(modelKey(name))) continue;
    seen.add(modelKey(name));
    models.push(name);
  }
  if (!models.length) return { error: "Check at least one vehicle for this build." };
  if (models.length > 500) return { error: "That is too many vehicles for one build." };
  return { models };
}

const newId = () => Math.random().toString(36).slice(2, 10);
// What gets stored for a package. The every-vehicle build's lines are also kept at the top level (the
// first-version shape), so a ticket builder that predates per-vehicle builds still uses that build.
const pack = (builds: SmBuild[]): SmRecipe => {
  const general = builds.find((b) => b.models === null);
  return general ? { builds, lines: general.lines } : { builds };
};

// Save (lines given) or remove (lines null) one build of a package.
//  buildId = the build being edited, or null for a new one.
//  alsoGeneralFor = other packages (same package at other brands) whose every-vehicle build should follow;
//  only used when this build is the every-vehicle one.
export async function saveBuild(itemId: string, buildId: string | null, models: string[] | null, lines: SmRecipeLine[] | null, by: string, alsoGeneralFor: string[] = []): Promise<{ ok: true; applied: number } | { error: string; status: number }> {
  const all = await getRecipes();
  const builds = buildsOf(all[itemId]).map((b) => ({ ...b }));
  const at = buildId ? builds.findIndex((b) => b.id === buildId) : -1;
  if (buildId && at === -1) return { error: "That build no longer exists — reload the page.", status: 409 };
  const stamp = { updated_at: new Date().toISOString(), updated_by: by };
  let general: SmRecipeLine[] | null | undefined; // undefined = other brands untouched
  if (!lines) {
    if (at === -1) return { error: "Nothing to remove.", status: 400 };
    if (builds[at].models === null) general = null;
    builds.splice(at, 1);
  } else {
    const others = builds.filter((_, i) => i !== at);
    if (models === null) {
      if (others.some((b) => b.models === null)) return { error: "This package already has a build for every other vehicle — edit that one instead.", status: 400 };
      general = lines;
    } else {
      const taken = new Map<string, string>();
      for (const b of others) for (const m of b.models || []) taken.set(modelKey(m), m);
      const clash = models.filter((m) => taken.has(modelKey(m)));
      if (clash.length) return { error: `${clash.slice(0, 4).join(", ")}${clash.length > 4 ? "…" : ""} already ${clash.length > 1 ? "have their" : "has its"} own build for this package. Uncheck ${clash.length > 1 ? "them" : "it"} here or edit that build.`, status: 400 };
    }
    const b: SmBuild = { id: at === -1 ? newId() : builds[at].id, models, lines, ...stamp };
    if (at === -1) builds.push(b);
    else builds[at] = b;
  }
  if (builds.length) all[itemId] = pack(builds);
  else delete all[itemId];
  let applied = 1;
  if (general !== undefined) {
    for (const id of alsoGeneralFor) {
      if (id === itemId) continue;
      const theirs = buildsOf(all[id]).filter((b) => b.models !== null);
      if (general) theirs.push({ id: newId(), models: null, lines: general, ...stamp });
      if (theirs.length) all[id] = pack(theirs);
      else delete all[id];
      applied++;
    }
  }
  return (await kvSet(SM_RECIPES_KEY, all)) ? { ok: true, applied } : { error: "Could not save the build.", status: 500 };
}
