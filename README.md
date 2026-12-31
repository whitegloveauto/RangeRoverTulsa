# Dealership Pricing Portal — White Glove Auto

Next.js (App Router) + Supabase + Netlify. Range Rover–branded dealership portal
for pulling XPEL paint protection, ceramic coating, and window film pricing.

Lives at **dealers.whitegloveauto.app**.

---

## Prerequisites

- Node.js 18.17+ (or 20+)
- The Supabase schema already applied (`0001_dealer_portal_init.sql`)
- Your Supabase project URL + service role key

---

## 1 · Install

```bash
cd dealers-portal
npm install
```

## 2 · Configure environment

```bash
cp .env.example .env.local
```

Edit `.env.local`:

- `SUPABASE_URL` — Supabase Dashboard → Project Settings → API → Project URL
- `SUPABASE_SERVICE_ROLE_KEY` — same page → service_role key (keep secret)
- `SESSION_SECRET` — generate one:
  ```bash
  openssl rand -base64 48
  ```

## 3 · Run locally

```bash
npm run dev
```

Open http://localhost:3000

Sign in with the seeded password: **rangerover2026**
(Change it — see "Managing dealerships" below.)

## 4 · Build (sanity check before deploy)

```bash
npm run build
```

---

## Deploy to Netlify

### A · Push to GitHub

```bash
git init
git add .
git commit -m "Dealership pricing portal — initial"
git branch -M main
git remote add origin git@github.com:YOUR-ORG/dealers-portal.git
git push -u origin main
```

### B · Create the Netlify site

1. Netlify → Add new site → Import an existing project → pick the repo
2. Build command and publish dir are auto-detected from `netlify.toml`
3. Add the `@netlify/plugin-nextjs` plugin (auto-installs from `netlify.toml`)

### C · Set environment variables

Netlify → Site settings → Environment variables. Add the same three:
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`.

Email (dealer update emails + password-reset links) — optional; without these,
emails are skipped and logged, and "Forgot password" falls back to "ask your admin":

- `RESEND_API_KEY` — from resend.com (verify the sending domain there first)
- `EMAIL_FROM` — e.g. `White Glove Auto <orders@whitegloveauto.app>`
- `EMAIL_REPLY_TO` — optional, where dealer replies go (e.g. the shop inbox)

ShopMonkey status sync runs from `netlify/functions/sm-sync.mjs` every 10 minutes
(Netlify scheduled function). It calls `/api/internal/sm-sync` with a key derived
from `SESSION_SECRET`, which reads each open RO through the `dealer-order-sm`
edge function (read-only) and moves portal status forward. See "Order pipeline" below.

## Order pipeline (White Glove side)

`new → in_shopmonkey → scheduled → in_progress → awaiting_payment → complete` (+ `cancelled`).
Defined in `lib/orderStatus.ts`; the sync rules are in `lib/smSync.ts`.

| Step | How an order gets there |
| --- | --- |
| Scheduled | Automatic: the RO is on the ShopMonkey calendar (or its board column is Scheduled / Dispatched). `scheduled_date` is always the first day the RO is on the calendar and follows it if the appointment moves. "Deal / Not Scheduled" is not a schedule. |
| In progress | Automatic: the RO's board column is In Progress (or Quality Check). |
| Awaiting payment | Automatic: the RO's board column is Completed. Or by hand (WGA orders page, WGA Command app). The dealership sees this as "complete" and gets the ready-for-pickup email. |
| Complete | Automatic: the RO is paid in full in ShopMonkey **and** the order is in awaiting payment (Completed and already paid goes straight here). "Mark paid" does it by hand. |

**Invoiced is a checkmark, not a step**: `dealer_quotes.invoiced_on` (a Tulsa date) + `invoiced_by`.
Staff tick it on the order when the invoice goes out. White Glove invoices a dealership whenever
it suits, often before the car is even scheduled, so **turning the RO into an invoice in ShopMonkey
never moves an order** (and the Invoices board column moves nothing). The date drives statements
and "payment expected". An order reaching awaiting payment / complete gets one if it was still
empty (the RO's invoice date, else that day). The dealership never sees it (`dealerQuote` /
`dealerEvents` in `lib/dealerAccess.ts`). `invoiced` as a *status* was the old name of
`awaiting_payment`; nothing writes it any more and every read treats it as `awaiting_payment`.

The WGA Command iOS app writes `dealer_quotes` / `dealer_order_events` directly (Supabase RLS,
`is_wga_dealer_staff()`), following the same rules. It does not send dealership emails.

### D · Web addresses

The White Glove side lives at `dealers.whitegloveauto.app`. Each dealership has its own address
(`name.whitegloveauto.app`) in `dealer_dealerships.hostnames`; that's how the portal knows whose
portal it is (`lib/tenant.ts`).

**Set up automatically** (`lib/portalAddress.ts`). Creating a dealership (WGA → Dealerships → Add
dealership) fills in an address from the name — initials plus the make, e.g. "Jane Doe Ford" →
`jdford.whitegloveauto.app` — and setting it up takes three steps that now happen by themselves:

1. Cloudflare DNS: `CNAME name → rangerovertulsa.netlify.app`, DNS only. A name that already has a
   different record is never changed; it is reported instead.
2. Netlify: the address is added to this site's domain aliases (every existing alias is kept).
3. HTTPS: the site's Let's Encrypt certificate is renewed so it covers the new address.

Adding an address later (the card's "edit") does the same. The card's "set up" checks an address and
finishes anything missing (for example a certificate that wasn't ready yet).

It is switched on by two **secret** environment variables on this Netlify site (Site configuration →
Environment variables; mark them as secret, scope Functions). A new deploy is needed after adding them.

- `NETLIFY_API_TOKEN` — Netlify → User settings → Applications → Personal access tokens → New access token.
- `CLOUDFLARE_API_TOKEN` — Cloudflare → My Profile → API Tokens → Create Token → "Edit zone DNS" template,
  Zone Resources: Include · Specific zone · whitegloveauto.app.

Optional: `PORTAL_DNS_ZONE` (default `whitegloveauto.app`), `PORTAL_CNAME_TARGET` (default
`rangerovertulsa.netlify.app`), `PORTAL_NETLIFY_SITE_ID` (default: `SITE_ID`, else the target name).

**By hand** (when the keys aren't set, or for an address outside whitegloveauto.app): Netlify → Domain
management → Add domain alias; Cloudflare DNS → CNAME to `rangerovertulsa.netlify.app`, DNS only;
then Netlify → HTTPS → Renew certificate.

---

## Managing dealerships

All dealership management is done in Supabase SQL Editor for now.

**Change a password:**
```sql
UPDATE dealer_dealerships
SET password_hash = crypt('new-password', gen_salt('bf', 10))
WHERE slug = 'range-rover-tulsa';
```

**Add a new dealership (same brand):**
```sql
INSERT INTO dealer_dealerships (slug, name, brand, location, password_hash)
VALUES ('range-rover-okc', 'Range Rover · OKC', 'Range Rover',
        'Oklahoma City, Oklahoma',
        crypt('their-password', gen_salt('bf', 10)));
```

**Edit package pricing** (line items live in JSONB):
```sql
UPDATE dealer_packages
SET items = '[{"name":"...","retail":199,"cost":129}]'::jsonb,
    retail_total = 199, cost_total = 129, gross_total = 70
WHERE brand = 'Range Rover' AND tier = 'ESSENTIAL';
```

---

## Architecture notes

- **Auth:** shared password per dealership, bcrypt-hashed in
  `dealer_dealerships.password_hash`. On login, a signed JWT (jose, HS256) goes
  into an httpOnly cookie. 12-hour expiry.
- **Data access:** the browser never touches Supabase directly. Every read/write
  goes through an API route (`/app/api/*`) that validates the session cookie,
  then queries Supabase with the service role key, scoped to the dealership.
- **RLS:** disabled by design (matches the other WGA apps). Scoping is enforced
  in the API layer.
- **Vehicle selection** persists in `sessionStorage` across the vehicle →
  pricing navigation.

## Notifications, resets, statements

- **Update emails** (`lib/dealerEmail.ts`): order scheduled / in progress / complete /
  cancelled, new install date, QC photos, WGA replies, comeback updates. Per-user level
  (their orders / every order / off) and extra addresses live in
  `dealer_program_settings` under `notify:<dealership id>`; dealer admins set them in
  Settings.
- **Password reset** (`lib/reset.ts`): signed 1-hour links carrying a fingerprint of the
  current password state, so each link works once — no token table.
- **Statements** (`lib/statements.ts`): orders invoiced in the period (by `invoiced_on`, Tulsa
  time) at WGA cost, on the dealership's payment schedule; CSV + print. WGA: /wga/statements.
  Dealer admins: Settings → Statements.
- **Duplicate guard**: submitting an order for a VIN or stock # that already has a live
  order from the last 30 days asks for confirmation first.
