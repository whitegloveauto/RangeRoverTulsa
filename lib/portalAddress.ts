import { PORTAL_ZONE_DEFAULT, isManagedHost } from "@/lib/portalHost";

// Sets up a dealership's own web address (abc.<zone>) so it works as soon as the dealership is saved:
//   1. Cloudflare DNS   CNAME abc -> <this site>.netlify.app, DNS only. An existing record for the name
//                       is never changed: if it already points here that's fine, anything else is reported.
//   2. Netlify          the address is added to this site's domain aliases (every existing alias is kept).
//   3. HTTPS            the site's Let's Encrypt certificate is renewed so it covers the new address.
//
// Switched on by two secret environment variables on the Netlify site:
//   NETLIFY_API_TOKEN     a Netlify personal access token
//   CLOUDFLARE_API_TOKEN  a Cloudflare API token with Zone > DNS > Edit for the zone
// Optional: PORTAL_DNS_ZONE (default whitegloveauto.app), PORTAL_CNAME_TARGET (default
// rangerovertulsa.netlify.app), PORTAL_NETLIFY_SITE_ID (default: SITE_ID, else the target name).
// Without the tokens nothing is called and the result says what's missing.

export type StepState = "done" | "exists" | "conflict" | "pending" | "error" | "skipped";
export interface AddressResult {
  host: string;
  dns: StepState;
  netlify: StepState;
  https: StepState;
  note?: string;
}
export interface AddressEnv {
  netlifyToken?: string;
  cloudflareToken?: string;
  zone: string;
  target: string;
  siteRef: string;
}
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export function addressEnv(env: Record<string, string | undefined> = process.env): AddressEnv {
  const target = (env.PORTAL_CNAME_TARGET || "rangerovertulsa.netlify.app").trim().toLowerCase();
  return {
    netlifyToken: env.NETLIFY_API_TOKEN?.trim() || undefined,
    cloudflareToken: env.CLOUDFLARE_API_TOKEN?.trim() || undefined,
    zone: (env.PORTAL_DNS_ZONE || PORTAL_ZONE_DEFAULT).trim().toLowerCase(),
    target,
    siteRef: (env.PORTAL_NETLIFY_SITE_ID || env.SITE_ID || target).trim(),
  };
}

export function addressSetupStatus(e: AddressEnv = addressEnv()) {
  const missing = [!e.netlifyToken && "NETLIFY_API_TOKEN", !e.cloudflareToken && "CLOUDFLARE_API_TOKEN"].filter(Boolean) as string[];
  return { ready: missing.length === 0, missing, zone: e.zone, target: e.target };
}

const sameHost = (a?: string | null, b?: string | null) => String(a || "").toLowerCase().replace(/\.$/, "") === String(b || "").toLowerCase().replace(/\.$/, "");

async function call(f: Fetch, url: string, token: string, init: RequestInit = {}, ms = 6000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await f(url, { ...init, signal: ctl.signal, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers || {}) } });
    const text = await r.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { ok: r.ok, status: r.status, body };
  } catch (e: any) {
    return { ok: false, status: 0, body: e?.name === "AbortError" ? "timed out" : String(e?.message || e) };
  } finally {
    clearTimeout(timer);
  }
}

const CF = "https://api.cloudflare.com/client/v4";
const NF = "https://api.netlify.com/api/v1";
// Looked up each time (setting up an address is rare; nothing goes stale if the key or zone changes).
async function cloudflareZoneId(f: Fetch, e: AddressEnv): Promise<string | null> {
  const r = await call(f, `${CF}/zones?name=${encodeURIComponent(e.zone)}`, e.cloudflareToken!);
  return (r.ok ? r.body?.result?.find((z: any) => sameHost(z?.name, e.zone))?.id : null) || null;
}

async function setUpDns(f: Fetch, e: AddressEnv, host: string, label: string): Promise<{ state: StepState; note?: string }> {
  const zoneId = await cloudflareZoneId(f, e);
  if (!zoneId) return { state: "error", note: `Cloudflare: the ${e.zone} zone wasn't found with this token.` };
  const list = await call(f, `${CF}/zones/${zoneId}/dns_records?name=${encodeURIComponent(host)}&per_page=100`, e.cloudflareToken!);
  if (!list.ok) return { state: "error", note: "Cloudflare: couldn't read the DNS records." };
  const same = ((list.body?.result || []) as any[]).filter((rec) => sameHost(rec?.name, host));
  if (same.length) {
    const ours = same.some((rec) => rec.type === "CNAME" && sameHost(rec.content, e.target));
    return ours ? { state: "exists" } : { state: "conflict", note: `Cloudflare already has a different ${same[0].type} record for ${host}; it was left alone.` };
  }
  const made = await call(f, `${CF}/zones/${zoneId}/dns_records`, e.cloudflareToken!, {
    method: "POST",
    body: JSON.stringify({ type: "CNAME", name: host, content: e.target, proxied: false, ttl: 1, comment: `WGA dealer portal: ${label}`.slice(0, 100) }),
  });
  return made.ok && made.body?.success !== false ? { state: "done" } : { state: "error", note: "Cloudflare: the DNS record could not be added." };
}

type NetlifySite = { id: string; name?: string; custom_domain?: string | null; domain_aliases?: string[] | null };
// The site by its ID (PORTAL_NETLIFY_SITE_ID / SITE_ID) or its netlify.app name; else found by name in the account.
async function netlifySite(f: Fetch, e: AddressEnv): Promise<NetlifySite | null> {
  for (const ref of Array.from(new Set([e.siteRef, e.target]))) {
    const r = await call(f, `${NF}/sites/${encodeURIComponent(ref)}`, e.netlifyToken!);
    if (r.ok && r.body?.id) return r.body as NetlifySite;
  }
  const name = e.target.replace(/\.netlify\.app$/, "");
  const list = await call(f, `${NF}/sites?name=${encodeURIComponent(name)}&filter=all&per_page=100`, e.netlifyToken!);
  return list.ok && Array.isArray(list.body) ? (list.body.find((x: any) => x?.name === name && x?.id) as NetlifySite) || null : null;
}

async function setUpNetlify(f: Fetch, e: AddressEnv, host: string): Promise<{ state: StepState; siteId?: string; note?: string }> {
  const site = await netlifySite(f, e);
  if (!site) return { state: "error", note: "Netlify: the site wasn't found with this token." };
  const aliases = (site.domain_aliases || []).map((a) => a.toLowerCase());
  if (sameHost(site.custom_domain, host) || aliases.includes(host)) return { state: "exists", siteId: site.id };
  const r = await call(f, `${NF}/sites/${site.id}`, e.netlifyToken!, { method: "PATCH", body: JSON.stringify({ domain_aliases: [...aliases, host] }) });
  const after: string[] = ((r.body?.domain_aliases || []) as string[]).map((a) => a.toLowerCase());
  if (r.ok && after.includes(host) && aliases.every((a) => after.includes(a))) return { state: "done", siteId: site.id };
  return { state: "error", siteId: site.id, note: "Netlify: the address could not be added to the site." };
}

async function setUpHttps(f: Fetch, e: AddressEnv, siteId: string, host: string): Promise<{ state: StepState; note?: string }> {
  const covers = (r: { ok: boolean; body: any }) => r.ok && ((r.body?.domains || []) as string[]).some((d) => sameHost(d, host));
  const cur = await call(f, `${NF}/sites/${siteId}/ssl`, e.netlifyToken!);
  if (covers(cur)) return { state: "exists" };
  // a site with a certificate renews it (now with the new address); a site without one gets its first
  const r = cur.status === 404
    ? await call(f, `${NF}/sites/${siteId}/ssl`, e.netlifyToken!, { method: "POST" }, 8000)
    : await call(f, `${NF}/sites/${siteId}/ssl/renew`, e.netlifyToken!, { method: "POST" }, 8000);
  if (!r.ok) return { state: "pending", note: "HTTPS: the certificate isn't ready yet. Press Set up again in a few minutes." };
  if (covers(await call(f, `${NF}/sites/${siteId}/ssl`, e.netlifyToken!))) return { state: "done" };
  return { state: "pending", note: "HTTPS: Netlify is issuing the certificate (usually a minute or two). If the address doesn't open by then, press Set up again." };
}

// opts.https = false leaves the certificate for a second call (keeps one request short: the page asks
// for it right after saving a dealership).
export interface SetUpOptions { env?: AddressEnv; fetch?: Fetch; https?: boolean }

export async function setUpPortalAddress(host: string, label: string, opts: SetUpOptions = {}): Promise<AddressResult> {
  const e = opts.env || addressEnv();
  const f: Fetch = opts.fetch || ((u, i) => fetch(u, i));
  const h = host.toLowerCase();
  const res: AddressResult = { host: h, dns: "skipped", netlify: "skipped", https: "skipped" };
  if (!isManagedHost(h, e.zone)) return { ...res, note: `Only addresses like name.${e.zone} are set up automatically. Add this one by hand.` };
  const status = addressSetupStatus(e);
  if (!status.ready) return { ...res, note: `Automatic setup is off: ${status.missing.join(" and ")} ${status.missing.length > 1 ? "are" : "is"} not set in Netlify.` };
  const dns = await setUpDns(f, e, h, label);
  res.dns = dns.state;
  if (dns.state === "conflict" || dns.state === "error") return { ...res, note: dns.note };
  const nl = await setUpNetlify(f, e, h);
  res.netlify = nl.state;
  if (nl.state === "error" || !nl.siteId) return { ...res, note: nl.note };
  if (opts.https === false) return { ...res, https: "pending" };
  const tls = await setUpHttps(f, e, nl.siteId, h);
  res.https = tls.state;
  if (tls.note) res.note = tls.note;
  return res;
}

export async function setUpPortalAddresses(hosts: string[], label: string, opts: SetUpOptions = {}): Promise<AddressResult[]> {
  const out: AddressResult[] = [];
  for (const h of hosts) out.push(await setUpPortalAddress(h, label, opts)); // one at a time: each step reads the site's current aliases
  return out;
}
