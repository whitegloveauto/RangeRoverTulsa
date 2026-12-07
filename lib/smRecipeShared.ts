// Client-safe half of the ShopMonkey ticket builds: the shapes and the price preview.
// (lib/smRecipes.ts holds the storage and must stay server-only — it reaches the database.)

export interface SmRecipeLine {
  kind: "labor" | "material";
  name: string;
  qty: number; // labor: hours · material: quantity
  price: number | null; // labor: $/hour (null = the shop's default labor rate) · material: $ each. Ignored on the balance line.
  cost?: number | null; // material only: White Glove's own cost each (ShopMonkey "wholesale")
  part_number?: string | null; // material only
  balance?: boolean; // this line absorbs the difference
}
// One build: its lines, and the vehicles it is for. models === null → every vehicle that has no build
// of its own; otherwise only the listed models (names as in the vehicle/pricing list).
export interface SmBuild {
  id: string;
  models: string[] | null;
  lines: SmRecipeLine[];
  updated_at?: string;
  updated_by?: string;
}
// What is stored per package. `builds` is the current shape; a bare `lines` is the first version
// (one build for every vehicle) and is still read.
export interface SmRecipe {
  builds?: SmBuild[];
  lines?: SmRecipeLine[];
  updated_at?: string;
  updated_by?: string;
}

export const modelKey = (m: unknown) => String(m ?? "").toLowerCase().replace(/\s+/g, " ").trim();

// A package's builds, whichever shape it was saved in.
export function buildsOf(r: SmRecipe | null | undefined): SmBuild[] {
  if (!r) return [];
  if (Array.isArray(r.builds)) return r.builds.filter((b) => b && Array.isArray(b.lines) && b.lines.length);
  return Array.isArray(r.lines) && r.lines.length ? [{ id: "all", models: null, lines: r.lines, updated_at: r.updated_at, updated_by: r.updated_by }] : [];
}

// The build an order for this model uses: the one that lists the model, else the all-vehicles one.
export function buildFor(r: SmRecipe | null | undefined, model: string): SmBuild | null {
  const builds = buildsOf(r);
  const k = modelKey(model);
  return builds.find((b) => b.models?.some((m) => modelKey(m) === k)) || builds.find((b) => b.models === null) || null;
}

// How a build lands on one dealer price (dollars). Mirrors the ticket builder, for the editor's preview.
// defaultRate = the shop's default labor rate ($/hour) for labor lines without their own rate.
export function previewRecipe(recipe: { lines: SmRecipeLine[] }, price: number, defaultRate: number) {
  const cents = (n: number) => Math.round(n * 100);
  const T = cents(price);
  let fixed = 0;
  const out = recipe.lines.map((l) => {
    if (l.balance) return { ...l, unit: 0, total: 0 };
    const unit = cents(l.kind === "labor" ? l.price ?? defaultRate : l.price ?? 0);
    const total = Math.round(unit * l.qty);
    fixed += total;
    return { ...l, unit: unit / 100, total: total / 100 };
  });
  const rem = T - fixed;
  const bi = recipe.lines.findIndex((l) => l.balance);
  let discount = 0;
  if (bi >= 0) {
    const q = recipe.lines[bi].qty;
    const unit = rem > 0 ? Math.ceil(rem / q) : 0;
    const total = Math.round(unit * q);
    out[bi] = { ...out[bi], unit: unit / 100, total: total / 100 };
    discount = Math.max(0, fixed + total - T);
  }
  return { lines: out, discount: discount / 100, over: rem < 0 ? -rem / 100 : 0 };
}
