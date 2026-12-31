// A dealership's own web address (e.g. abcford.<zone>): suggesting one and tidying what's typed.
// No server imports: used by the WGA dealerships page and by the API.

export const PORTAL_ZONE_DEFAULT = "whitegloveauto.app";

const SKIP_WORDS = new Set(["of", "the", "and", "at", "auto", "autos", "automotive", "group", "motors", "motor", "dealership", "llc", "inc", "co"]);
const words = (s: string) => String(s || "").toLowerCase().replace(/&/g, " ").split(/[^a-z0-9]+/).filter(Boolean);

// The house style: initials of the dealership's own name + the make, e.g. "Jane Doe Porsche" -> "jdporsche".
export function suggestPortalLabel(name: string, make: string): string {
  const makeWords = words(make);
  const own = words(name).filter((w) => !makeWords.includes(w) && !SKIP_WORDS.has(w));
  const label = (own.map((w) => w[0]).join("") + (makeWords[0] || "")).slice(0, 40);
  return label || words(name).join("").slice(0, 40) || "dealer";
}

// One address per line / comma; drops "https://", paths and stray dots; lower case.
export function normalizeHosts(v: unknown): string[] {
  const list = Array.isArray(v) ? v.map(String) : String(v ?? "").split(/[,\s]+/);
  const out: string[] = [];
  for (const raw of list) {
    const h = raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "").replace(/\.+$/, "");
    if (h && !out.includes(h)) out.push(h);
  }
  return out;
}

export const isValidHost = (h: string) => /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(h);

// A first-level name under our zone (abc.<zone>) that the portal can set up by itself.
export function isManagedHost(h: string, zone = PORTAL_ZONE_DEFAULT): boolean {
  const z = zone.toLowerCase();
  if (!h.endsWith("." + z)) return false;
  const label = h.slice(0, -(z.length + 1));
  return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label) && label !== "www";
}

// The suggested address, made unique against every address already in use (abcford, abcford2, ...).
export function suggestPortalHost(name: string, make: string, taken: string[], zone = PORTAL_ZONE_DEFAULT): string {
  const base = suggestPortalLabel(name, make);
  const used = new Set(taken.map((t) => t.toLowerCase()));
  for (let i = 1; i < 100; i++) {
    const h = `${i === 1 ? base : base + i}.${zone}`;
    if (!used.has(h)) return h;
  }
  return `${base}-${Date.now().toString(36)}.${zone}`;
}
