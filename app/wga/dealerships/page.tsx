"use client";

import { cleanChange, slugify } from "@/lib/caret";
import { useEffect, useRef, useState } from "react";
import WgaHeader from "@/components/WgaHeader";
import { hasPerm } from "@/lib/perms";
import { useWgaSession } from "@/lib/useDealerSession";
import type { DealerUser } from "@/lib/types";
import { PORTAL_ZONE_DEFAULT, normalizeHosts, suggestPortalHost } from "@/lib/portalHost";

interface DealershipRow {
  id: string;
  slug: string;
  name: string;
  short_name: string | null;
  brand: string;
  brand_key: string | null;
  hostnames: string[] | null;
  logo_url: string | null;
  location: string | null;
  billing_terms: number;
  billing?: { cycle: "receipt" | "weekly" | "biweekly" | "net"; net_days: number; pay_day: number; anchor?: string };
  billing_label?: string;
  active: boolean;
  hide_cost_from_users: boolean;
  old_slugs?: string[];
  sm_customer?: { id: string; name: string; linked_at?: string; by?: string } | null;
}
interface SmCustomerHit { id: string; name: string; type: string; email: string | null; phone: string | null; created: string | null }
interface BrandRow { key: string; name: string; make: string; logo_light_url: string; theme: Record<string, string>; tagline: string | null }
// A dealership's own web address: what automatic setup did (Cloudflare DNS, Netlify alias, HTTPS certificate).
interface AddressResult { host: string; dns: string; netlify: string; https: string; note?: string }
interface AddressSetup { ready: boolean; missing: string[]; zone: string; target: string }
interface AddressRun { title: string; results: AddressResult[]; busy: boolean }

// WGA admin: dealerships, their logins, passwords and visibility settings.
export default function WgaDealershipsPage() {
  const { session, ready } = useWgaSession();
  const [dealerships, setDealerships] = useState<DealershipRow[]>([]);
  const [users, setUsers] = useState<DealerUser[]>([]);
  const [brands, setBrands] = useState<BrandRow[]>([]);
  const [msg, setMsg] = useState("");
  const [setup, setSetup] = useState<AddressSetup | null>(null);
  const [addr, setAddr] = useState<AddressRun | null>(null);
  const [modal, setModal] = useState<null | { kind: "user"; dealership: DealershipRow } | { kind: "pw"; user: DealerUser } | { kind: "dpw"; dealership: DealershipRow } | { kind: "new" } | { kind: "brand"; brand?: BrandRow } | { kind: "edit"; dealership: DealershipRow } | { kind: "sm"; dealership: DealershipRow }>(null);

  async function load() {
    const r = await fetch("/api/wga/dealerships");
    if (r.ok) {
      const d = await r.json();
      setDealerships(d.dealerships || []);
      setUsers(d.users || []);
      setBrands(d.brands || []);
      setSetup(d.address_setup || null);
    }
  }
  useEffect(() => {
    if (ready) load();
  }, [ready]);

  async function viewAs(dealership_id: string, role: "admin" | "user") {
    setMsg("");
    const tab = window.open("", "_blank"); // opened right on the click — Safari blocks tabs opened after a wait
    const r = await fetch("/api/wga/view-as", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ dealership_id, role }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok || !d.next) {
      tab?.close();
      setMsg(d.error || "Could not open dealer view.");
      return;
    }
    if (tab) tab.location.href = d.next;
    else window.location.href = d.next;
  }

  async function act(body: any) {
    setMsg("");
    const r = await fetch("/api/wga/dealerships", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error || "Failed");
    await load();
    return d;
  }

  // Sets up (or finishes setting up) a dealership's own web address, one address at a time.
  // `first` = what saving the dealership already did (DNS + Netlify); this adds the HTTPS step.
  async function setUpAddresses(d: { id: string; name: string; hostnames: string[] | null }, first?: AddressResult[]) {
    const hosts = normalizeHosts(d.hostnames || []).filter((h) => !h.endsWith(".netlify.app"));
    if (!hosts.length) return;
    const results: AddressResult[] = hosts.map((h) => first?.find((x) => x.host === h) || { host: h, dns: "pending", netlify: "pending", https: "pending" });
    setAddr({ title: d.name, results: [...results], busy: true });
    for (let i = 0; i < hosts.length; i++) {
      const prior = first?.find((x) => x.host === hosts[i]);
      if (prior && (prior.dns === "skipped" || prior.dns === "conflict" || prior.dns === "error" || prior.netlify === "error")) continue; // nothing more it can do by itself
      try {
        const r = await fetch("/api/wga/dealerships", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "dealership.address", id: d.id, host: hosts[i] }) });
        const j = await r.json().catch(() => ({}));
        results[i] = r.ok && j.address?.[0] ? j.address[0] : { host: hosts[i], dns: "error", netlify: "skipped", https: "skipped", note: j.error || "Setup failed." };
      } catch {
        results[i] = { host: hosts[i], dns: "error", netlify: "skipped", https: "skipped", note: "Couldn't reach the server." };
      }
      setAddr({ title: d.name, results: [...results], busy: i < hosts.length - 1 });
    }
    setAddr({ title: d.name, results: [...results], busy: false });
  }

  if (!ready || !session) return <div className="frame"><main><div className="loading-stage"><div className="loading-text">Loading…</div></div></main></div>;
  if (!hasPerm(session.user, "dealerships")) {
    return <div className="frame"><WgaHeader userName={session.user.name} role={session.user.role} perms={session.user.perms} /><main><div className="stage"><div className="notice warn">You don&apos;t have access to this area. Ask an admin on the Team page.</div></div></main></div>;
  }

  return (
    <div className="frame">
      <WgaHeader userName={session.user.name} role={session.user.role} perms={session.user.perms} />
      <main>
        <div className="stage" style={{ maxWidth: 1180 }}>
          <div className="stage-head">
            <div className="stage-eyebrow">DEALERSHIPS</div>
            <div className="stage-title">Who's on the program.</div>
            <div className="stage-sub">Each dealership has its own logins, its own subdomain and its manufacturer&apos;s look. Dealer admins set their own retail, decide per person what their salespeople can see (including our cost), and invite their people. Sales users quote and submit orders.</div>
          </div>
          <div className="toolbar" style={{ marginBottom: 18 }}>
            <button className="btn-primary btn-sm" onClick={() => setModal({ kind: "new" })}>+ Add dealership</button>
            <button className="btn-ghost btn-sm" onClick={() => setModal({ kind: "brand" })}>+ Add brand</button>
            <span className="grow" />
          </div>
          {msg ? <div className="notice warn">{msg}</div> : null}
          {addr ? <AddressPanel addr={addr} onClose={() => setAddr(null)} /> : null}

          {dealerships.map((d) => {
            const du = users.filter((u) => u.dealership_id === d.id);
            return (
              <div key={d.id} className="card" style={{ opacity: d.active ? 1 : 0.6, borderColor: d.active ? undefined : "var(--warn)" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 16, flexWrap: "wrap" }}>
                  <div>
                    <h3 style={{ marginBottom: 2 }}>
                      {d.name}
                      {d.active ? null : <span className="status-pill cancelled" style={{ marginLeft: 10, verticalAlign: "middle" }}>Inactive — logins blocked</span>}
                      <button className="link-btn" style={{ marginLeft: 10, verticalAlign: "middle" }} onClick={() => setModal({ kind: "edit", dealership: d })}>Edit name &amp; slug</button>
                    </h3>
                    <div style={{ fontSize: 11, color: "var(--text-3)", letterSpacing: "0.1em" }}>
                      {d.location} · {d.brand} · slug <b style={{ color: "var(--text-2)" }}>{d.slug}</b>
                      {d.old_slugs?.length ? <span title="Old slugs keep working"> · also {d.old_slugs.join(", ")}</span> : null}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>
                      ShopMonkey account:{" "}
                      {d.sm_customer ? <b style={{ color: "var(--text-2)" }}>{d.sm_customer.name}</b> : <span style={{ color: "var(--warn)" }}>not linked yet — the next order links the account named exactly &ldquo;{d.name}&rdquo; (or makes one)</span>}
                      <button className="link-btn" onClick={() => setModal({ kind: "sm", dealership: d })}>{d.sm_customer ? "change" : "link account"}</button>
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 4 }}>Portal: {(d.hostnames || []).length ? (d.hostnames || []).map((h) => <a key={h} href={`https://${h}`} target="_blank" rel="noreferrer" style={{ color: "var(--gold)", marginRight: 10 }}>{h}</a>) : <span>no hostname yet</span>}
                      <button className="link-btn" onClick={() => { const v = prompt("Hostnames for this dealership (comma separated):", (d.hostnames || []).join(", ")); if (v !== null) act({ action: "dealership.update", id: d.id, hostnames: v }).then((res) => { if (res?.address?.length) setUpAddresses({ id: d.id, name: d.name, hostnames: res.address.map((x: AddressResult) => x.host) }, res.address); }).catch((er) => setMsg(er.message)); }}>edit</button>
                      {(d.hostnames || []).some((h) => !h.endsWith(".netlify.app")) ? <button className="link-btn" title="Check the address in Cloudflare and Netlify and fix what's missing" onClick={() => setUpAddresses(d)}>set up</button> : null}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                    <button className="btn-ghost btn-sm" title="Open the dealer portal exactly as their admin sees it" onClick={() => viewAs(d.id, "admin")}>View as dealer admin</button>
                    <button className="btn-ghost btn-sm" title="Open the dealer portal exactly as a sales user sees it (cost hidden if they've turned that on)" onClick={() => viewAs(d.id, "user")}>View as sales user</button>
                    <button className="btn-ghost btn-sm" onClick={() => setModal({ kind: "dpw", dealership: d })}>Shared password</button>
                    <button className="btn-primary btn-sm" onClick={() => setModal({ kind: "user", dealership: d })}>+ Add login</button>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 24, flexWrap: "wrap", margin: "16px 0" }}>
                  <label className="check"><input type="checkbox" checked={d.active} onChange={(e) => { if (!e.target.checked && !confirm(`Deactivate ${d.name}? Every one of their logins stops working immediately and their portal link goes dark until you turn it back on.`)) { e.preventDefault(); return; } act({ action: "dealership.update", id: d.id, active: e.target.checked }).catch((er) => setMsg(er.message)); }} /> Active</label>
                  <BillingField value={d.billing || { cycle: "net", net_days: d.billing_terms || 30, pay_day: 5 }} onSave={(t) => act({ action: "dealership.billing", id: d.id, billing: t })} />
                  <span style={{ fontSize: 12, color: "var(--text-3)" }} title="Set by their admin in Settings → Team / Team defaults">Who sees cost: their admin decides, per person</span>
                </div>
                {/* Phones: one card per login */}
                <div className="user-cards">
                  {du.length === 0 ? <div style={{ fontSize: 12, color: "var(--text-3)" }}>No logins yet — the shared dealership password still works and signs in as an admin.</div> : null}
                  {du.map((u) => (
                    <div key={u.id} className="user-card">
                      <div className="uc-top">
                        <b>{u.name}</b>
                        <span className={"status-pill " + (u.active ? "scheduled" : "cancelled")}>{u.active ? "Active" : "Disabled"}</span>
                      </div>
                      <div className="uc-email">{u.email}</div>
                      <div className="uc-meta">Last sign-in {u.last_login_at ? new Date(u.last_login_at).toLocaleDateString() : "never"}</div>
                      <div className="uc-actions">
                        <select value={u.role} onChange={(e) => act({ action: "user.update", id: u.id, role: e.target.value }).catch((er) => setMsg(er.message))}>
                          <option value="user">Sales</option>
                          <option value="admin">Dealer admin</option>
                        </select>
                        <button className="btn-ghost btn-sm" onClick={() => setModal({ kind: "pw", user: u })}>Reset password</button>
                        <button className="btn-ghost btn-sm" onClick={() => act({ action: "user.update", id: u.id, active: !u.active }).catch((er) => setMsg(er.message))}>{u.active ? "Disable" : "Enable"}</button>
                      </div>
                    </div>
                  ))}
                </div>
                <div className="tbl-wrap desktop-only">
                  <table className="tbl" style={{ minWidth: 600 }}>
                    <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th /></tr></thead>
                    <tbody>
                      {du.length === 0 ? <tr><td colSpan={6} style={{ textAlign: "center" }}>No logins yet — the shared dealership password still works and signs in as an admin.</td></tr> : null}
                      {du.map((u) => (
                        <tr key={u.id}>
                          <td><b>{u.name}</b></td>
                          <td>{u.email}</td>
                          <td>
                            <select value={u.role} onChange={(e) => act({ action: "user.update", id: u.id, role: e.target.value }).catch((er) => setMsg(er.message))}>
                              <option value="user">Sales</option>
                              <option value="admin">Dealer admin</option>
                            </select>
                          </td>
                          <td><span className={"status-pill " + (u.active ? "scheduled" : "cancelled")}>{u.active ? "Active" : "Disabled"}</span></td>
                          <td>{u.last_login_at ? new Date(u.last_login_at).toLocaleDateString() : "Never"}</td>
                          <td style={{ whiteSpace: "nowrap" }}>
                            <button className="link-btn" onClick={() => setModal({ kind: "pw", user: u })}>Reset password</button>
                            <button className="link-btn danger" onClick={() => act({ action: "user.update", id: u.id, active: !u.active }).catch((er) => setMsg(er.message))}>{u.active ? "Disable" : "Enable"}</button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}

          <div className="stage-head" style={{ marginTop: 36, marginBottom: 12 }}>
            <div className="stage-eyebrow">BRANDS</div>
            <div className="stage-title" style={{ fontSize: 28 }}>Manufacturer looks.</div>
            <div className="stage-sub">A brand is the badge, colors and fonts a dealership&apos;s portal wears, plus its catalog of services and packages. Add one per manufacturer; dealerships pick from the list.</div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(260px, 1fr))", gap: 12 }}>
            {brands.map((b) => (
              <div key={b.key} className="card" style={{ margin: 0, cursor: "pointer" }} onClick={() => setModal({ kind: "brand", brand: b })}>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div data-theme-exempt style={{ width: 56, height: 40, background: b.theme?.bg || "#111", display: "flex", alignItems: "center", justifyContent: "center", border: `1px solid ${b.theme?.stroke || "#333"}` }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={b.logo_light_url} alt={b.name} style={{ maxHeight: 28, maxWidth: 48, objectFit: "contain" }} />
                  </div>
                  <div>
                    <b>{b.name}</b>
                    <div style={{ fontSize: 11, color: "var(--text-3)" }}>{b.key} · {dealerships.filter((d) => d.brand_key === b.key).length} dealership(s)</div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 4, marginTop: 10 }}>
                  {["bg", "surface", "accent", "accentBright", "text"].map((k) => <span key={k} title={k} data-theme-exempt style={{ width: 22, height: 14, background: b.theme?.[k] || "#000", border: "1px solid rgba(255,255,255,0.15)" }} />)}
                </div>
              </div>
            ))}
          </div>
        </div>
      </main>
      {modal ? <Modal modal={modal} onClose={() => setModal(null)} act={act} brands={brands} dealerships={dealerships} reload={load} setup={setup} onCreated={(res, name) => { if (res?.address?.length) setUpAddresses({ id: res.id, name, hostnames: res.address.map((x: AddressResult) => x.host) }, res.address); }} /> : null}
    </div>
  );
}

const STEP_MARK: Record<string, string> = { done: "✓", exists: "✓", pending: "…", conflict: "✕", error: "✕", skipped: "–" };
const stepOk = (x: string) => x === "done" || x === "exists";

function AddressPanel({ addr, onClose }: { addr: AddressRun; onClose: () => void }) {
  const allLive = !addr.busy && addr.results.every((x) => stepOk(x.dns) && stepOk(x.netlify) && stepOk(x.https));
  return (
    <div className={"notice" + (allLive ? " ok" : "")} style={{ textAlign: "left" }}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 12 }}>
        <b>Web address · {addr.title}{addr.busy ? " — setting up…" : ""}</b>
        {addr.busy ? null : <button className="link-btn" onClick={onClose}>close</button>}
      </div>
      {addr.results.map((x) => (
        <div key={x.host} style={{ marginTop: 6, fontSize: 12 }}>
          <b>{x.host}</b>: Cloudflare DNS {STEP_MARK[x.dns] || x.dns} · Netlify {STEP_MARK[x.netlify] || x.netlify} · HTTPS {STEP_MARK[x.https] || x.https}
          {stepOk(x.dns) && stepOk(x.netlify) && stepOk(x.https) ? <> — live: <a href={`https://${x.host}`} target="_blank" rel="noreferrer" style={{ color: "var(--gold)" }}>open</a></> : null}
          {x.note ? <div style={{ color: "var(--text-3)", marginTop: 2 }}>{x.note}</div> : null}
        </div>
      ))}
    </div>
  );
}

function Modal({ modal, onClose, act, brands, dealerships, reload, setup, onCreated }: { modal: any; onClose: () => void; act: (b: any) => Promise<any>; brands: BrandRow[]; dealerships: DealershipRow[]; reload: () => Promise<void>; setup: AddressSetup | null; onCreated: (res: any, name: string) => void }) {
  if (modal.kind === "new") return <NewDealershipModal onClose={onClose} act={act} brands={brands} dealerships={dealerships} setup={setup} onCreated={onCreated} />;
  if (modal.kind === "brand") return <BrandModal onClose={onClose} brand={modal.brand} brands={brands} reload={reload} />;
  if (modal.kind === "edit") return <EditDealershipModal onClose={onClose} dealership={modal.dealership} reload={reload} />;
  if (modal.kind === "sm") return <SmCustomerModal onClose={onClose} dealership={modal.dealership} reload={reload} />;
  return <AccountModal modal={modal} onClose={onClose} act={act} />;
}

// Rename a dealership / give it a new slug. The old slug keeps working. Their ShopMonkey account is
// linked separately (SmCustomerModal), so renaming here never moves orders to another customer.
function EditDealershipModal({ onClose, dealership: d, reload }: { onClose: () => void; dealership: DealershipRow; reload: () => Promise<void> }) {
  const [f, setF] = useState({ name: d.name, short_name: d.short_name || "", location: d.location || "", slug: d.slug });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string[] | null>(null);
  const set = (k: keyof typeof f, v: string) => setF((x) => ({ ...x, [k]: v }));
  const newSlug = slugify(f.slug);
  const slugChanged = !!newSlug && newSlug !== d.slug;
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const r = await fetch("/api/wga/dealerships", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "dealership.update", id: d.id, name: f.name, short_name: f.short_name, location: f.location, slug: f.slug }),
    });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) {
      setErr(j.error || "Could not save.");
      return;
    }
    await reload();
    if (j.notes?.length) setDone(j.notes);
    else onClose();
  }
  if (done) {
    return (
      <div className="modal-bg" onClick={onClose}>
        <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 520 }}>
          <h3>Saved</h3>
          {done.map((n, i) => (
            <p key={i} style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 8px" }}>{n}</p>
          ))}
          <div className="actions">
            <button type="button" className="btn-primary btn-sm" onClick={onClose}>Done</button>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={go} style={{ maxWidth: 560 }}>
        <h3>Edit · {d.name}</h3>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label>Dealership name</label><input value={f.name} onChange={(e) => set("name", e.target.value)} required placeholder="Land Rover Tulsa" /></div>
          <div className="field"><label>Short name</label><input value={f.short_name} onChange={(e) => set("short_name", e.target.value)} placeholder={f.name} /><p style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6 }}>Browser tab, home-screen icon and link previews.</p></div>
          <div className="field"><label>Location</label><input value={f.location} onChange={(e) => set("location", e.target.value)} placeholder="Tulsa, OK" /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}>
            <label>Slug</label>
            <input value={f.slug} onChange={(e) => set("slug", e.target.value)} required autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="land-rover-tulsa" />
            <p style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6, lineHeight: 1.5 }}>
              {slugChanged ? <>Saves as <b>{newSlug}</b>. The current slug <b>{d.slug}</b> keeps working too{d.old_slugs?.length ? <>, and so do {d.old_slugs.join(", ")}</> : null}.</> : <>The internal ID for this dealership. Changing it keeps the old one working. Their portal link ({(d.hostnames || [])[0] || "no hostname yet"}) doesn&apos;t change.</>}
            </p>
          </div>
        </div>
        <div className="err">{err}</div>
        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary btn-sm" disabled={busy || !f.name.trim() || !newSlug}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </div>
  );
}

// Pick the ShopMonkey customer every order from this dealership goes on.
function SmCustomerModal({ onClose, dealership: d, reload }: { onClose: () => void; dealership: DealershipRow; reload: () => Promise<void> }) {
  const [q, setQ] = useState(d.sm_customer?.name || d.name);
  const [list, setList] = useState<SmCustomerHit[] | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<"" | "search" | string>("");
  async function post(body: any) {
    const r = await fetch("/api/wga/dealerships", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "Failed");
    return j;
  }
  async function search(e?: React.FormEvent) {
    e?.preventDefault();
    setBusy("search");
    setErr("");
    try {
      setList((await post({ action: "dealership.sm_search", q })).customers || []);
    } catch (er: any) {
      setErr(er.message);
    }
    setBusy("");
  }
  async function link(c: SmCustomerHit) {
    setBusy(c.id);
    setErr("");
    try {
      await post({ action: "dealership.sm_link", id: d.id, customer_id: c.id });
      await reload();
      onClose();
    } catch (er: any) {
      setErr(er.message);
      setBusy("");
    }
  }
  useEffect(() => {
    search();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 600 }}>
        <h3>ShopMonkey account · {d.name}</h3>
        <p style={{ fontSize: 13, lineHeight: 1.6, margin: "0 0 12px", color: "var(--text-2)" }}>
          Every order {d.name} submits goes on this customer in ShopMonkey. {d.sm_customer ? <>Now: <b>{d.sm_customer.name}</b>.</> : <>Not linked yet.</>}
        </p>
        <form onSubmit={search} style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search ShopMonkey customers" style={{ flex: 1 }} autoCapitalize="none" autoCorrect="off" />
          <button type="submit" className="btn-ghost btn-sm" disabled={busy === "search" || q.trim().length < 2}>{busy === "search" ? "Searching…" : "Search"}</button>
        </form>
        <div style={{ maxHeight: 340, overflowY: "auto", display: "grid", gap: 8 }}>
          {list === null ? null : list.length === 0 ? <div style={{ fontSize: 12, color: "var(--text-3)" }}>No ShopMonkey customers match &ldquo;{q}&rdquo;.</div> : null}
          {(list || []).map((c) => {
            const current = d.sm_customer?.id === c.id;
            return (
              <div key={c.id} className="sm-cust" style={{ display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", border: "1px solid var(--stroke)", borderColor: current ? "var(--gold)" : undefined }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>{c.name}</b>
                  <div style={{ fontSize: 11, color: "var(--text-3)", marginTop: 2 }}>
                    {[c.type, c.phone, c.email, c.created ? `added ${new Date(c.created).toLocaleDateString()}` : ""].filter(Boolean).join(" · ")}
                  </div>
                </div>
                {current ? <span className="status-pill scheduled">Linked</span> : <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={() => link(c)}>{busy === c.id ? "Linking…" : "Use this account"}</button>}
              </div>
            );
          })}
        </div>
        <div className="err">{err}</div>
        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

function AccountModal({ modal, onClose, act }: { modal: any; onClose: () => void; act: (b: any) => Promise<void> }) {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("user");
  const [password, setPassword] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const title = modal.kind === "user" ? `Add login · ${modal.dealership.name}` : modal.kind === "pw" ? `Reset password · ${modal.user.name}` : `Shared password · ${modal.dealership.name}`;
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      if (modal.kind === "user") await act({ action: "user.create", dealership_id: modal.dealership.id, name, email, role, password });
      else if (modal.kind === "pw") await act({ action: "user.password", id: modal.user.id, password });
      else await act({ action: "dealership.password", id: modal.dealership.id, password });
      onClose();
    } catch (er: any) {
      setErr(er.message);
      setBusy(false);
    }
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={go}>
        <h3>{title}</h3>
        {modal.kind === "user" ? (
          <div style={{ display: "grid", gap: 14 }}>
            <div className="field"><label htmlFor="n">Name</label><input id="n" value={name} onChange={(e) => setName(e.target.value)} required /></div>
            <div className="field"><label htmlFor="e">Email</label><input id="e" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></div>
            <div className="field"><label htmlFor="r">Role</label><select id="r" value={role} onChange={(e) => setRole(e.target.value)}><option value="user">Sales — quotes and orders</option><option value="admin">Dealer admin — pricing, team, settings</option></select></div>
          </div>
        ) : null}
        <div className="field" style={{ marginTop: 14 }}><label htmlFor="p">{modal.kind === "dpw" ? "New shared password" : "Temporary password"} (8+ characters)</label><input id="p" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={8} /></div>
        {modal.kind !== "dpw" ? <p style={{ fontSize: 11, color: "var(--text-3)", marginTop: 10 }}>They'll choose their own password at first sign-in.</p> : null}
        <div className="err">{err}</div>
        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary btn-sm" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        </div>
      </form>
    </div>
  );
}

// How a dealership pays us. Picking an option saves it; statements follow it.
type Billing = { cycle: "receipt" | "weekly" | "biweekly" | "net"; net_days: number; pay_day: number; anchor?: string };
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PRESETS: { id: string; label: string; t: Partial<Billing> }[] = [
  { id: "receipt", label: "Due on receipt", t: { cycle: "receipt" } },
  { id: "weekly", label: "Weekly", t: { cycle: "weekly" } },
  { id: "biweekly", label: "Every 2 weeks", t: { cycle: "biweekly" } },
  { id: "net15", label: "Net 15", t: { cycle: "net", net_days: 15 } },
  { id: "net30", label: "Net 30", t: { cycle: "net", net_days: 30 } },
  { id: "net45", label: "Net 45", t: { cycle: "net", net_days: 45 } },
  { id: "net60", label: "Net 60", t: { cycle: "net", net_days: 60 } },
  { id: "custom", label: "Net — custom days", t: { cycle: "net" } },
];
const presetOf = (b: Billing) => (b.cycle !== "net" ? b.cycle : [15, 30, 45, 60].includes(b.net_days) ? `net${b.net_days}` : "custom");

function BillingField({ value, onSave }: { value: Billing; onSave: (b: Billing) => Promise<void> }) {
  const [b, setB] = useState<Billing>(value);
  const [preset, setPreset] = useState(presetOf(value));
  const [days, setDays] = useState(String(value.net_days ?? 30));
  const [state, setState] = useState<"" | "saving" | "saved" | "err">("");
  const [err, setErr] = useState("");
  const daysRef = useRef<HTMLInputElement>(null);
  const [focusDays, setFocusDays] = useState(false);
  useEffect(() => {
    if (focusDays && daysRef.current) {
      daysRef.current.focus();
      daysRef.current.select();
      setFocusDays(false);
    }
  }, [focusDays, preset]);
  useEffect(() => {
    setB(value);
    setPreset(presetOf(value));
    setDays(String(value.net_days ?? 30));
  }, [value]);
  async function save(next: Billing) {
    setB(next);
    setState("saving");
    setErr("");
    try {
      await onSave(next);
      setState("saved");
      setTimeout(() => setState((s) => (s === "saved" ? "" : s)), 2000);
    } catch (e: any) {
      setErr(e?.message || "Could not save");
      setState("err");
    }
  }
  function pick(id: string) {
    setPreset(id);
    if (id === "custom") {
      setFocusDays(true); // jump into the day box with the number selected, ready to type over
      return;
    }
    const p = PRESETS.find((x) => x.id === id)!;
    save({ ...b, ...p.t, anchor: p.t.cycle === "biweekly" ? b.anchor : undefined } as Billing);
  }
  function commitDays() {
    const n = Number(days);
    if (!days || !Number.isInteger(n) || n < 1 || n > 180) {
      setErr("1–180 days");
      setState("err");
      return;
    }
    if (b.cycle === "net" && n === b.net_days) return;
    save({ ...b, cycle: "net", net_days: n });
  }
  return (
    <div className="billing-field" title="How this dealership pays you — statements follow it">
      <span className="bf-label">Payment terms</span>
      <select aria-label="Payment terms" value={preset} onChange={(e) => pick(e.target.value)}>
        {PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
      </select>
      {preset === "custom" ? (
        <span className="bf-inline">
          Net
          <input ref={daysRef} inputMode="numeric" aria-label="Net days" value={days} onChange={(e) => cleanChange(e, (x) => x.replace(/\D/g, "").slice(0, 3), setDays)} onBlur={commitDays} onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} />
          days
        </span>
      ) : null}
      {b.cycle === "weekly" || b.cycle === "biweekly" ? (
        <span className="bf-inline">
          paid
          <select aria-label="Pay day" value={b.pay_day} onChange={(e) => save({ ...b, pay_day: Number(e.target.value), anchor: undefined })}>
            {DAYS.map((d, i) => <option key={d} value={i}>{d}s</option>)}
          </select>
        </span>
      ) : null}
      {b.cycle === "biweekly" ? (
        <span className="bf-inline">
          next pay day
          <input key={b.anchor || "none"} type="date" aria-label="Next pay day" defaultValue={b.anchor || ""} onBlur={(e) => { const v = e.target.value; if (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && v !== b.anchor) save({ ...b, anchor: v, pay_day: new Date(v + "T12:00:00").getDay() }); }} />
        </span>
      ) : null}
      <span className={"terms-state " + state}>{state === "saving" ? "Saving…" : state === "saved" ? "Saved" : state === "err" ? err : ""}</span>
    </div>
  );
}

const inputStyle = { width: "100%", background: "var(--bg)", border: "1px solid var(--stroke)", color: "var(--text)", padding: "10px 12px", fontFamily: "inherit", fontSize: 13 } as const;

function NewDealershipModal({ onClose, act, brands, dealerships, setup, onCreated }: { onClose: () => void; act: (b: any) => Promise<any>; brands: BrandRow[]; dealerships: DealershipRow[]; setup: AddressSetup | null; onCreated: (res: any, name: string) => void }) {
  const [f, setF] = useState<any>({ name: "", slug: "", short_name: "", brand_key: brands[0]?.key || "", location: "", hostnames: "", billing_terms: 30, copy_pricing_from: "", admin_name: "", admin_email: "", admin_password: "" });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const [slugTouched, setSlugTouched] = useState(false);
  const [hostTouched, setHostTouched] = useState(false);
  const zone = setup?.zone || PORTAL_ZONE_DEFAULT;
  const taken = dealerships.flatMap((d) => d.hostnames || []);
  // their address follows the name and brand until it's typed over: "Jane Doe Ford" -> jdford.<zone>
  const suggestHost = (name: string, brandKey: string) => (name.trim() ? suggestPortalHost(name, brands.find((b) => b.key === brandKey)?.make || "", taken, zone) : "");
  const siblings = dealerships.filter((d) => d.brand_key === f.brand_key);
  async function go(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const res = await act({ action: "dealership.create", ...f, billing_terms: Number(f.billing_terms) || 30 });
      onClose();
      onCreated(res, f.name);
    } catch (er: any) {
      setErr(er.message);
      setBusy(false);
    }
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={go} style={{ maxWidth: 560 }}>
        <h3>Add dealership</h3>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label>Dealership name</label><input value={f.name} onChange={(e) => { const v = e.target.value; set("name", v); if (!slugTouched) set("slug", slugify(v)); if (!hostTouched) set("hostnames", suggestHost(v, f.brand_key)); }} required placeholder="BMW of Tulsa" /></div>
          <div className="field"><label>Slug</label><input value={f.slug} onChange={(e) => { setSlugTouched(true); set("slug", e.target.value); }} required placeholder="bmw-tulsa" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></div>
          <div className="field"><label>Short name</label><input value={f.short_name} onChange={(e) => set("short_name", e.target.value)} placeholder="BMW Tulsa" /></div>
          <div className="field"><label>Brand</label><select value={f.brand_key} onChange={(e) => { const k = e.target.value; set("brand_key", k); if (!hostTouched) set("hostnames", suggestHost(f.name, k)); }} required>{brands.map((b) => <option key={b.key} value={b.key}>{b.name}</option>)}</select></div>
          <div className="field"><label>Location</label><input value={f.location} onChange={(e) => set("location", e.target.value)} placeholder="Tulsa, Oklahoma" /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label>Portal web address</label><input value={f.hostnames} onChange={(e) => { setHostTouched(true); set("hostnames", e.target.value); }} placeholder={`abcford.${zone}`} autoCapitalize="none" autoCorrect="off" spellCheck={false} /><p style={{ fontSize: 11, color: "var(--text-3)", marginTop: 6 }}>{setup?.ready ? <>Filled in from the name (change it if you like). Creating the dealership sets the address up by itself in Cloudflare and Netlify, with HTTPS; it&apos;s usually live within a minute.</> : <>Filled in from the name. Automatic setup is off until {(setup?.missing || ["NETLIFY_API_TOKEN", "CLOUDFLARE_API_TOKEN"]).join(" and ")} {(setup?.missing || [1, 2]).length > 1 ? "are" : "is"} added in Netlify (see the README). Until then add the address by hand: Netlify (Domain management → Add a domain alias) and Cloudflare DNS (CNAME → {setup?.target || "rangerovertulsa.netlify.app"}, DNS only).</>}</p></div>
          <div className="field"><label>Billing terms (net days)</label><input inputMode="numeric" value={f.billing_terms} onChange={(e) => cleanChange(e, (x) => x.replace(/\D/g, "").slice(0, 3), (v) => set("billing_terms", v))} placeholder="30" /></div>
          <div className="field"><label>Copy pricing from</label><select value={f.copy_pricing_from} onChange={(e) => set("copy_pricing_from", e.target.value)}><option value="">Start empty</option>{siblings.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</select></div>
          <div style={{ gridColumn: "1 / -1", fontSize: 10, letterSpacing: "0.18em", textTransform: "uppercase", color: "var(--text-3)", marginTop: 6 }}>First dealer admin login (optional)</div>
          <div className="field"><label>Name</label><input value={f.admin_name} onChange={(e) => set("admin_name", e.target.value)} /></div>
          <div className="field"><label>Email</label><input type="email" value={f.admin_email} onChange={(e) => set("admin_email", e.target.value)} /></div>
          <div className="field" style={{ gridColumn: "1 / -1" }}><label>Temporary password (8+)</label><input value={f.admin_password} onChange={(e) => set("admin_password", e.target.value)} /></div>
        </div>
        <div className="err">{err}</div>
        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary btn-sm" disabled={busy}>{busy ? "Creating…" : "Create dealership"}</button>
        </div>
      </form>
    </div>
  );
}

const THEME_FIELDS: [string, string][] = [["bg", "Background"], ["surface", "Panels"], ["stroke", "Lines"], ["text", "Text"], ["text2", "Muted text"], ["accent", "Accent"], ["accentBright", "Accent bright"], ["accentDim", "Accent dim"]];

function BrandModal({ onClose, brand, brands, reload }: { onClose: () => void; brand?: BrandRow; brands: BrandRow[]; reload: () => Promise<void> }) {
  const [f, setF] = useState<any>({ key: brand?.key || "", name: brand?.name || "", make: brand?.make || "", tagline: brand?.tagline || "", copy_catalog_from: brands[0]?.key || "", theme: { ...(brand?.theme || {}) } });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: string, v: any) => setF((x: any) => ({ ...x, [k]: v }));
  const setT = (k: string, v: string) => setF((x: any) => ({ ...x, theme: { ...x.theme, [k]: v } }));
  const [keyTouched, setKeyTouched] = useState(!!brand);
  const [makeTouched, setMakeTouched] = useState(!!brand?.make);
  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    const r = await fetch("/api/wga/brands", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) });
    const d = await r.json();
    if (!r.ok) {
      setErr(d.error || "Failed");
      setBusy(false);
      return;
    }
    await reload();
    onClose();
  }
  async function upload(file: File) {
    const fd = new FormData();
    fd.append("key", f.key);
    fd.append("file", file);
    const r = await fetch("/api/wga/brands", { method: "POST", body: fd });
    if (!r.ok) setErr((await r.json()).error || "Upload failed");
    else await reload();
  }
  return (
    <div className="modal-bg" onClick={onClose}>
      <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={save} style={{ maxWidth: 620 }}>
        <h3>{brand ? `Brand · ${brand.name}` : "Add brand"}</h3>
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: "1fr 1fr" }}>
          <div className="field"><label>Name (as shown)</label><input value={f.name} onChange={(e) => { const v = e.target.value; set("name", v); if (!keyTouched) set("key", slugify(v)); if (!makeTouched) set("make", v); }} required placeholder="BMW" /></div>
          <div className="field"><label>Key</label><input value={f.key} onChange={(e) => { setKeyTouched(true); set("key", e.target.value); }} required disabled={!!brand} placeholder="bmw" autoCapitalize="none" autoCorrect="off" spellCheck={false} /></div>
          <div className="field"><label>Make (on vehicles / ShopMonkey)</label><input value={f.make} onChange={(e) => { setMakeTouched(true); set("make", e.target.value); }} placeholder="BMW" /></div>
          <div className="field"><label>Tagline</label><input value={f.tagline} onChange={(e) => set("tagline", e.target.value)} placeholder="Authorized dealership pricing portal" /></div>
          {!brand ? <div className="field" style={{ gridColumn: "1 / -1" }}><label>Copy services &amp; packages from</label><select value={f.copy_catalog_from} onChange={(e) => set("copy_catalog_from", e.target.value)}><option value="">Start empty</option>{brands.map((b) => <option key={b.key} value={b.key}>{b.name}</option>)}</select></div> : null}
          {brand ? (
            <div className="field" style={{ gridColumn: "1 / -1" }}><label>Badge / logo</label>
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                <div data-theme-exempt style={{ background: f.theme.bg || "#111", padding: 8, border: "1px solid var(--stroke)" }}>{/* eslint-disable-next-line @next/next/no-img-element */}<img src={brand.logo_light_url} alt="" style={{ height: 32, maxWidth: 120, objectFit: "contain" }} /></div>
                <label className="btn-ghost btn-sm" style={{ cursor: "pointer" }}>Upload badge<input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} /></label>
              </div>
            </div>
          ) : null}
          <div style={{ gridColumn: "1 / -1", fontSize: 10, letterSpacing: "0.18em", textTransform: "uppercase", color: "var(--text-3)", marginTop: 6 }}>Colors</div>
          {THEME_FIELDS.map(([k, label]) => (
            <div key={k} className="field"><label>{label}</label>
              <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <input type="color" value={f.theme[k] || "#000000"} onChange={(e) => setT(k, e.target.value)} style={{ width: 42, height: 36, padding: 2, background: "var(--bg)", border: "1px solid var(--stroke)" }} />
                <input value={f.theme[k] || ""} onChange={(e) => setT(k, e.target.value)} placeholder="#000000" style={{ ...inputStyle, flex: 1 }} />
              </div>
            </div>
          ))}
          <div className="field"><label>Display font (Google Fonts name)</label><input value={f.theme.displayFont || ""} onChange={(e) => setT("displayFont", e.target.value)} placeholder="Cormorant Garamond" /></div>
          <div className="field"><label>Body font</label><input value={f.theme.bodyFont || ""} onChange={(e) => setT("bodyFont", e.target.value)} placeholder="Inter" /></div>
        </div>
        <div className="err">{err}</div>
        <div className="actions">
          <button type="button" className="btn-ghost btn-sm" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn-primary btn-sm" disabled={busy}>{busy ? "Saving…" : "Save brand"}</button>
        </div>
      </form>
    </div>
  );
}
