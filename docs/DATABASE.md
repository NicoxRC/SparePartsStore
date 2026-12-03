# Database

This document describes the data model, naming conventions, and migration policy for CasaRespuestos's PostgreSQL database. It reflects what is **actually implemented today** (verified against the entities and migrations in `apps/api/src`), not an aspirational design.

## Conventions

### Primary keys — UUID

Every table uses a UUID primary key:

```typescript
@PrimaryGeneratedColumn('uuid')
id: string;
```

### Naming — snake_case in the DB, camelCase in code

TypeORM's `SnakeNamingStrategy` (`typeorm-naming-strategies`) is registered globally in `app.module.ts` and `database/data-source.ts`. Every camelCase entity property maps automatically to a snake_case column — no manual `@Column({ name: '...' })` needed for this alone (e.g. `passwordHash` → `password_hash`, `createdById` → `created_by_id`).

### Audit columns — `createdBy` / `updatedBy`

Populated by application code from the authenticated request (`@CurrentUser()`), never automatically at the DB level. Pattern: nullable `ManyToOne` to `User`, `onDelete: 'SET NULL'`. `User` itself is self-referential (the very first admin, created by the seed script, has both as `NULL`).

### Soft delete

Every entity extending `common/entities/base.entity.ts` gets `deletedAt: Date | null` via `@DeleteDateColumn()`, and services call `softRemove()`/`softDelete()` — never a hard `DELETE`. TypeORM excludes soft-deleted rows from default `find*` queries automatically.

**`InventoryMovement` is the one entity that does NOT extend `BaseEntity`** — no `deletedAt`, no `updatedAt`. It's an append-only audit trail (see below); there is deliberately no way to edit or delete a movement once created.

### "Unique among active rows" — partial unique indexes

Several tables need a value to be unique only while the row is alive, so a soft-deleted row's value can be reused (e.g. re-inviting a user with the same email after their account was removed). This is done with a **partial unique index**, not a plain `UNIQUE` column constraint:

```sql
CREATE UNIQUE INDEX users_email_unique_active ON users (email) WHERE deleted_at IS NULL;
```

Same pattern on `products.reference` and on `code` for each of the three lookup tables (`departments`, `product_groups`, `brands`).

## Entity-relationship overview

```
users                          products
┌──────────────────────┐       ┌──────────────────────────┐
│ id (PK)               │       │ id (PK)                  │
│ email                 │       │ reference                │
│ password_hash         │       │ description              │
│ first_name            │       │ tax_exempt                │
│ last_name             │       │ sale_price                │
│ role                  │       │ supplier_id (FK)          │
│ is_active             │       │ stock                     │
│ must_change_password  │       │ department_id (FK)───────┼──┐
│ last_login_at         │       │ group_id (FK)─────────────┼──┼──┐
│ created_by_id (self)  │       │ brand_id (FK)──────────────┼──┼──┼──┐
│ updated_by_id (self)  │       │ created_by_id (FK→users)   │  │  │  │
│ created_at            │       │ updated_by_id (FK→users)   │  │  │  │
│ updated_at            │       │ created_at / updated_at    │  │  │  │
│ deleted_at            │       │ deleted_at                 │  │  │  │
└──────────────────────┘       └──────────────────────────┘  │  │  │
        ▲                                                       │  │  │
        │ created_by / updated_by (every table below too)       │  │  │
        │                                                        ▼  │  │
┌───────┴──────┐   ┌──────────────┐   ┌──────────────┐   departments │  │
│ (referenced  │   │              │   │              │   ┌──────────┴┐ │
│  by every    │   │              │   │              │   │ id (PK)   │ │
│  table's     │   │              │   │              │   │ code      │ │
│  audit cols) │   │              │   │              │   │ name      │ │
└──────────────┘   │              │   │              │   │ audit...  │ │
                    │              │   │              │   └───────────┘ │
                    │              │   │              │   product_groups│
                    │              │   │              │   ┌────────────┴┐
                    │              │   │              │   │ id (PK)      │
                    │              │   │              │   │ code         │
                    │              │   │              │   │ name         │
                    │              │   │              │   │ audit...     │
                    │              │   │              │   └──────────────┘
                    │              │   │              │   brands
                    │              │   │              │   ┌──────────────┐
                    │              │   │              │   │ id (PK)       │
                    │              │   │              │   │ code          │
                    │              │   │              │   │ name          │
                    │              │   │              │   │ audit...      │
                    │              │   │              │   └──────────────┘
                    └──────────────┘   └──────────────┘

inventory_movements
┌───────────────────────┐
│ id (PK)                │
│ product_id (FK, CASCADE)
│ movement_type          │
│ quantity (signed int)  │
│ notes                  │
│ created_by_id (SET NULL)
│ created_at             │
└───────────────────────┘  (no updated_at, no deleted_at — append-only)
```

### Relationships

- A **product** belongs to exactly one **department**, one **group**, and one **brand** (all three `NOT NULL`, `onDelete: RESTRICT` — a lookup in active use can't be hard-removed, though in practice lookups are only ever soft-deleted anyway).
- A **product** belongs to one **supplier** (`supplier_id`, nullable in the schema but always set — INVENTARIO INICIAL by default, `RESTRICT`) — see `suppliers` below.
- A **product** has many **inventory movements** (1:N), `onDelete: CASCADE` on the FK (a hard-deleted product takes its movements with it — soft-deleted products keep theirs, since soft-delete never touches other tables).
- Every table's `created_by`/`updated_by` reference **users**, `onDelete: SET NULL`.

## Enums

Defined in `apps/api/src/common/enums/` and mirrored as Postgres enum types:

| Enum | Values | Notes |
|---|---|---|
| `UserRole` (`user_role`) | `admin`, `employee`, `auditor` | `auditor` added later via `AddAuditorRole` migration — Postgres enum values can be added but never removed, see that migration's `down()`. |
| `MovementType` (`movement_type`) | `initial`, `purchase`, `adjustment` | `initial` is never produced by any endpoint — it only exists because the `CreateInventoryMovements` migration backfilled one `initial` movement per pre-existing product with stock > 0. See `inventory_movements` below. |

## Tables

### `users`

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `email` | VARCHAR(255) | Partial-unique among non-deleted rows |
| `password_hash` | VARCHAR(60) | bcrypt hash, cost from `BCRYPT_ROUNDS` (default 10) |
| `first_name`, `last_name` | VARCHAR(100) | |
| `role` | ENUM `user_role` | default `employee` |
| `is_active` | BOOLEAN | default `true` — deactivate without deleting |
| `must_change_password` | BOOLEAN | default `false` — see "Forced password change" in `GLOSSARY.md` |
| `permissions` | TEXT[], `NOT NULL` default `'{}'` | Only meaningful when `role = 'employee'` — always `[]` for admin/auditor, never consulted for them either. Plain array, not a table or a Postgres enum — see `common/constants/permission.constant.ts` and `GLOSSARY.md` ("Permisos") for why. |
| `last_login_at` | TIMESTAMPTZ, nullable | set on successful login |
| `created_by_id`, `updated_by_id` | UUID, nullable, self-FK → `users.id`, `SET NULL` | first admin has both `NULL` |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard, see Conventions |

**Self-protection rules (enforced in `UsersService.update`/`.remove`, not at the DB level):** a user cannot deactivate their own account, cannot demote themselves away from `admin` while currently `admin`, and cannot delete (soft-remove) their own account. Setting a new `password` on update always flips `must_change_password` back to `true`. Changing `role` away from `employee` clears `permissions` to `[]` — a stale set would otherwise silently resurface if the account is ever made an employee again.

**Business logic (`UsersService.updatePermissions`):** full replace, `expandPermissions()`'d before persisting (see `common/constants/permission.constant.ts`). Rejects with 400 if the target user isn't `role: employee` — permissions are never stored for admin/auditor.

### `products`

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `reference` | VARCHAR(100) | uppercased and accent-free (Á→A, Ü→U; Ñ kept) at the DTO layer — `products/product-normalize.util.ts`; the client strips accents as it's typed. Existing rows cleaned by `StripAccentsFromProducts` (a reference whose accent-free form was already taken was left as is and logged); partial-unique among non-deleted rows; doubles as the barcode-scanner target field (see `GLOSSARY.md` "Barcode scanning") — there is no separate barcode column |
| `description` | VARCHAR(255) | capitalized (first letter upper, rest lower) and accent-free (Ñ kept) at the DTO layer |
| `sale_price` | NUMERIC(12,2) | The only price on a product, **always typed in by the user** — never suggested or derived by the system (not even by a purchase import). The price **already includes IVA**: the invoice/quotation only breaks the IVA out of it, it never adds any (see `GLOSSARY.md`, "Sale price"). |
| `cost` | NUMERIC(12,2) | What the product cost the store (restored by migration 35). **Two origins:** while the supplier is INVENTARIO INICIAL (a product created one by one), it is **derived** — `round(sale_price / 1.65)` for `sale_type = normal`, `/ 1.30` for `neto` — and recomputed whenever the price, sale type or supplier changes. A product created by a **purchase import** gets the cost the user typed on that purchase (XML draft or Excel column "Costo"); editing its price later does **not** touch it, only a direct edit of the cost (or another purchase with a typed cost) does. |
| `sale_type` | `sale_type` enum (`normal`, `neto`), default `normal` | Only picks the factor for a derived cost. Every product that existed before migration 35 was backfilled as `normal`. |
| `stock` | INT | default `0`; the live/current stock count — see `inventory_movements` for how it changes |
| `tax_exempt` | BOOLEAN | default `false` — every product existing before this column was added keeps charging IVA. The only source of a line's tax rate on an invoice/quotation/credit-debit-note item: `resolveTaxRate()` (`common/utils/invoice-math.util.ts`) derives `0` or the standard `19` from this flag alone — `taxRate` was removed from every item DTO, it's never client-supplied anymore. |
| `image_url` | VARCHAR(500), nullable | One optional product photo (migration 36). The file lives in Cloudinary: the phone uploads it directly with a signature from `POST /products/image-upload-signature`, and the API only accepts URLs from this store's account and `casarespuestos/products` folder. Replacing or removing it does not delete the old file from Cloudinary. |
| `department_id` | UUID, FK → `departments.id` | `NOT NULL`, `RESTRICT` |
| `group_id` | UUID, FK → `product_groups.id` | `NOT NULL`, `RESTRICT` |
| `brand_id` | UUID, FK → `brands.id` | `NOT NULL`, `RESTRICT` |
| `supplier_id` | UUID, nullable, FK → `suppliers.id`, `RESTRICT` | Added Phase 16. Nullable only in the schema: every product has one since migration 34 — a product created without choosing one (or cleared to `null` via `PATCH`) gets the **INVENTARIO INICIAL** supplier (`nit = '0'`). Set when a purchase import creates the product, and on an existing product replaced only if it is still `NULL` or INVENTARIO INICIAL (a real supplier is never overwritten by a later import). Editable on the product form. Plain index `IDX_products_supplier_id`. No many-to-many `product_suppliers` table — one supplier per product. |
| `created_by_id`, `updated_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard |

**Cost and sale type:** removed by `RemoveCostAndSaleTypeFromProducts` (migration 29) and brought back by `AddCostAndSaleTypeToProducts` (migration 35) with a split rule — derived for products created one by one, typed for products bought through a purchase import (see the `cost` row above). The admin dashboard's cost-based inventory value was **not** brought back.

**Read behavior worth knowing:** `findAll`/`findOne` deliberately use `.withDeleted()` on the department/group/brand joins (while still filtering `products.deletedAt IS NULL` on the product itself) so a product's classification still displays correctly even if that lookup was later soft-deleted/deactivated.

**History:** `department`/`group`/`line` originally existed as **plain varchar columns** (`CreateProductsTable` migration). `AddProductLookupForeignKeys` backfilled the three lookup tables from the distinct string values, added the FK columns, matched rows by code, set them `NOT NULL`, and **dropped the old varchar columns**. "Línea" was renamed to **"Marca" (brand)** in this same migration — there is no separate línea concept.

### `departments`, `product_groups`, `brands`

Identical shape across all three (Departamento / Grupo / Marca — see `GLOSSARY.md`):

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `code` | VARCHAR(50) | **Server-generated, not user-editable.** Next free positive integer as a string: `MAX(CAST(code AS INTEGER))` over rows matching `^[0-9]+$`, including soft-deleted ones (`.withDeleted()`), `+ 1`. Not exposed in any `*ResponseDto` — internal only. Numeric because the original values were imported from a legacy system (SICAF/Sisco), now retired (see `PROJECT_ROADMAP.md`). |
| `name` | VARCHAR(150) | Uppercased + trimmed at the DTO layer |
| `created_by_id`, `updated_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard |

Table names: `departments`, `product_groups` (entity class `Group`), `brands`.

### `inventory_movements`

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `product_id` | UUID, FK → `products.id`, `CASCADE` | |
| `movement_type` | ENUM `movement_type` | **Auto-derived server-side from the sign of `quantity`, never client-supplied**: positive → `purchase`, negative → `adjustment`. `initial` only exists on rows the `CreateInventoryMovements` migration backfilled (one per pre-existing product with stock > 0, timestamped at that product's own `created_at`, `created_by_id = NULL`) — no endpoint can produce a new `initial` row. |
| `quantity` | INT | Signed — positive adds to stock, negative subtracts. `0` is rejected (`@NotEquals(0)` on the DTO). |
| `notes` | VARCHAR(500), nullable | |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at` | TIMESTAMPTZ | `@CreateDateColumn` — **no `updated_at`, no `deleted_at`: this table is append-only.** |

**Business logic (`InventoryService.createMovement`):** loads the product **inside the transaction under a `pessimistic_write` row lock** (so two concurrent movements on the same product can't both read the same stock and lose an update), computes `newStock = product.stock + quantity`, rejects with 400 if it would go negative ("Stock insuficiente..."), then inserts the movement row and updates `Product.stock`. It takes an optional `EntityManager`: without one it opens its own transaction (every existing caller), with one it runs inside the caller's — used by the purchase-import confirm so a whole invoice applies atomically. There is no endpoint to edit or delete a movement — a correction is made by recording a new, opposite movement.

**Read behavior worth knowing:** `MovementResponseDto`'s `newStock` field is actually **the product's current stock at read time**, not a point-in-time snapshot of what stock became right after that specific movement. Every row for the same product shows the same (current) `newStock` when listed together. This is a known simplification, not a bug to silently "fix" without checking whether the UI relies on the current behavior — flag it if a future phase needs a true historical snapshot.

### `dian_resolutions`

Added Phase 8 — a DIAN numbering resolution successfully synced to Dataico. See `docs/GLOSSARY.md` ("Resolución DIAN") and `docs/phases/PHASE_8_RESOLUTIONS.md`.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `document_type` | ENUM `dian_resolution_document_type` (`invoice`, `support_docs`) | Which Dataico numbering-sync endpoint this resolution was sent to. |
| `prefix` | VARCHAR(20) | |
| `subtype` | VARCHAR(50) | **Always `ELECTRONICO`** — no longer user-entered (`ELECTRONIC_SUBTYPE` in `resolutions/resolution.constants.ts`; the form and DTO dropped the field). Kept as a column because `findActiveForDocumentType()` still filters on it; Still a plain string, not an enum. |
| `resolution_code`, `resolution_number` | VARCHAR | Mirror Dataico's own `code`/`number` fields (the `code-msg`/`code_msg` message is still sent to Dataico but as a fixed constant, `RESOLUTION_CODE_MESSAGE` — no longer user-entered nor stored; migration 30 removed its column) — see the phase doc for the exact per-document-type wire format. |
| `range_start`, `range_end` | INT | The resolution's authorized numbering range. |
| `start_date`, `end_date` | DATE | The resolution's validity window. |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at` | TIMESTAMPTZ | **No `updated_at`, no `deleted_at` — append-only**, same convention as `inventory_movements`. A resolution is never edited; it's superseded by syncing a new one — or, if it was entered wrong, hard-deleted (see `ResolutionsService.remove` below). The most recently created row for a given `(document_type, subtype)` is the active one — there is no separate "is active" flag. |

**Business logic (`ResolutionsService.create`):** builds Dataico's request body (field names differ by `document_type` — see the phase doc), calls Dataico, and **only inserts the local row if Dataico accepts it** — a rejected sync is never recorded as "on file."

**Business logic (`ResolutionsService.remove`, `DELETE /invoicing/resolutions/:id`, admin):** hard-deletes a wrongly entered resolution **locally only** — Dataico keeps the numbering it accepted (no confirmed Dataico call removes one). If it was the active row, the previous one becomes active. Refused with 409 while an invoice was numbered under it (same `prefix` + `resolution_number`) and no other row with that pair remains, because the invoice's receipt reads the range and dates from that row.

**Business logic (`ResolutionsService.findActiveForDocumentType`):** every caller must pass `subtype` explicitly (e.g. `InvoicesService.create()` passes `ELECTRONIC_SUBTYPE`) — never call it with just `document_type`. `subtype` is a free string, not an enum; omitting it would let whichever row is most recent silently become "the" active one, regardless of what it was actually meant for. The `IDX_dian_resolutions_document_type_prefix` index predates this — `prefix` is an output of picking the active resolution (which row it lands on), not something a caller filters by going in.

### `invoices`

Added Phase 10 — a local record of every invoice sent to Dataico. See `docs/GLOSSARY.md` ("Factura electrónica") and `docs/phases/PHASE_10_INVOICING_STANDARD.md` for the full confirmed request/response.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `number` | INT | What **this app** sent as the invoice number: `MAX(number) + 1` for the prefix (or `INVOICE_NUMBER_START`), read under a Postgres advisory lock (`withNumberingLock`, key `invoices`) held until the row is saved, so two simultaneous sales can't get the same number. `UNIQUE (prefix, number)` (`UQ_invoices_prefix_number`, migration 39 `AddUniqueDocumentNumbers`) as a backstop. |
| `prefix`, `resolution_number` | VARCHAR | Copied from the active `dian_resolutions` row used at send time. |
| `dataico_number` | VARCHAR, nullable | Dataico's own echoed number (e.g. `"FVE1225"` — prefix+number concatenated), distinct from `number` above. |
| `customer_identification_type`, `customer_identification` | VARCHAR | |
| `customer_company_name`, `customer_first_name`, `customer_family_name` | VARCHAR, nullable | Denormalized onto the invoice rather than a separate customers table — this app doesn't persist third-party lookups (see Phase 9), so there's nothing to join against. |
| `customer_email` | VARCHAR | |
| `issue_date`, `payment_date` | DATE | |
| `dian_status`, `customer_status`, `email_status` | VARCHAR, nullable | Snapshotted from Dataico's response at send time — **not refreshed later**; a status-refresh mechanism is Phase 11's job (Eventos de recepción), not this table's. |
| `cufe` | VARCHAR, nullable | |
| `dataico_uuid` | VARCHAR, nullable | Dataico's internal document id — distinct from the CUFE. |
| `xml_url`, `pdf_url` | VARCHAR, nullable | |
| `qr_code` | TEXT, nullable | The DIAN QR payload text (not an image) — small enough to store directly. |
| `dian_messages` | JSONB, nullable | Array of validation notice strings — can be non-empty even on an accepted invoice. |
| `total_amount` | NUMERIC(12,2) | Computed at send time from the items actually sent (base + tax per item). |
| `cash_amount` | NUMERIC(12,2), nullable | **Pago mixto** only: the part of `total_amount` paid in cash; the rest (`total_amount - cash_amount`) was a bank transfer. `NULL` when the invoice was paid all one way (then `request_payload.invoice.payment_means` says how). Local only — Dataico's standard invoice takes a single `payment_means`, so a mixed invoice is sent with the larger of the two parts (cash on a tie; `mixed-payment.util.ts`). A mixed "Consumidor final" sale split into several invoices puts the cash on the first invoices until it runs out, so only one of them can end up truly mixed. Added by `AddCashAmountToInvoices`. |
| `request_payload` | JSONB | The exact body sent to Dataico — the full legal record of what was invoiced (line items, taxes, customer data), since there's no separate `invoice_items` table. |
| `response_payload` | JSONB, nullable | Dataico's response, **minus the `xml` field** (the full base64 UBL document — redundant with `xml_url`, would bloat every row). |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at` | TIMESTAMPTZ | No `deleted_at`, and no `invoice_items` child table — line items live inside `request_payload` rather than being normalized, since Dataico's item/tax shape is still only partially confirmed (see the phase doc's "Still not confirmed" section) and promoting it to rigid columns now would mean modeling fields that might not generalize once notas crédito/débito are confirmed. |
| `updated_at` | TIMESTAMPTZ | Added via `AddUpdatedAtToInvoices` (a follow-up migration, not the original `CreateInvoices`). **Unlike every other table in this document, `invoices` is NOT append-only** — a resend or a status refresh (see below) legitimately updates the same row's status/CUFE/urls in place, since it's a correction to the same legal document, not a new one. |

**Business logic (`InvoicesService.create`):** resolves the active `invoices`-type resolution from `dian_resolutions`, validates stock for every line item up front, sends the request, and — only after Dataico accepts it — decrements stock per item via the existing `InventoryService.createMovement` and persists this row. See the phase doc for the full ordering rationale (a DIAN-accepted invoice can't be un-sent, so failing on insufficient stock has to happen before the Dataico call, not after).

**Business logic (`InvoicesService.resend` / `.refreshStatus`):** both call Dataico (`PUT /invoices/{dataico_uuid}` for resend, `GET /invoices?number=` for refresh) and update the SAME row's status/CUFE/urls via a shared `mapDataicoResponse()` helper — also used by `create` — rather than inserting a new row. See `docs/phases/PHASE_10_INVOICING_STANDARD.md`.

### `debit_notes`

Added as a follow-up to Phase 10 — a local record of every "nota débito" sent to Dataico: an additional charge against an already-sent invoice (most often a product the original sale missed). See `docs/GLOSSARY.md` ("Nota crédito / Nota débito") and `docs/phases/PHASE_10_INVOICING_STANDARD.md`.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `number` | INT | What this app sent as the note's own number — same locked `MAX()` read as `invoices.number` (lock key `debit_notes`). `UNIQUE (prefix, number)` (`UQ_debit_notes_prefix_number`). |
| `prefix` | VARCHAR | This store's own debit-note prefix (`DATAICO_DEBIT_NOTE_PREFIX`) — **not** a `dian_resolutions` prefix: notes use Dataico's flexible numbering, no DIAN `resolution_number` in the confirmed request. |
| `dataico_number` | VARCHAR, nullable | Dataico's own echoed number, distinct from `number` above (same convention as `invoices.dataico_number`). |
| `invoice_id` | UUID, FK → `invoices.id`, `RESTRICT` | The invoice this note corrects. Unlike `customers`/`quotations` linking to `invoices`, this table is brand new with no legacy rows to reconcile, so it's a clean, real FK. `RESTRICT` (not `SET NULL`) — a debit note orphaned from its invoice would be meaningless. |
| `reason` | VARCHAR(30) | Hardcoded `'OTROS'` server-side — the only value confirmed against a real debit-note example; not exposed as a picker. |
| `issue_date` | DATE | Store's current local day, same "never client-supplied" rule as `invoices.issue_date`. |
| `dian_status`, `customer_status`, `email_status` | VARCHAR, nullable | **Assumed**, not confirmed — no debit-note response example was shared, only requests. Mirrors `invoices`' response field names since it's the same Dataico document-resource family; first thing to verify once a real note goes through. |
| `cufe`, `dataico_uuid`, `xml_url`, `pdf_url`, `qr_code`, `dian_messages` | nullable | Same assumption as above. |
| `total_amount` | NUMERIC(12,2) | Computed at send time from the items actually sent. |
| `request_payload` | JSONB | The exact body sent to Dataico — same "no child items table" reasoning as `invoices` (see above). |
| `response_payload` | JSONB, nullable | Minus `xml`, same convention as `invoices`. |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at` | TIMESTAMPTZ | **No `updated_at`** — unlike `invoices`, there's no resend/refresh action for notes in this first pass, so nothing updates a row after insert. Add one via a follow-up migration if that changes, same as `AddUpdatedAtToInvoices` did. No `deleted_at` either — a sent note, like a sent invoice, is never soft-deleted. |

**No `customer_*` columns** — unlike `invoices`, this table doesn't duplicate the customer block. `DebitNotesService.create()` reads it straight out of the linked invoice's own stored `request_payload.invoice.customer` instead, guaranteeing it matches what was legally on that invoice rather than risking a caller re-typing it differently.

**Business logic (`DebitNotesService.create`):** loads the target invoice (must have a `dataico_uuid` on file), validates stock for every line item up front (same reasoning as invoices — an accepted note can't be un-sent), sends the confirmed request shape, and — only after Dataico accepts — decrements stock per item via `InventoryService.createMovement`, same connection between invoicing and inventory that `invoices` already has. Gated on `cash_registers` being open today, same as `invoices`/`quotations`.

### `credit_notes`

Added alongside `debit_notes` — a local record of every "nota crédito" sent to Dataico: a return/reduction against an already-sent invoice (a returned product, an overcharge, an error correction). Structurally identical to `debit_notes` (same columns, same reasoning for each), with these differences:

| Column | Difference from `debit_notes` |
|---|---|
| `prefix` | This store's own credit-note prefix (`DATAICO_CREDIT_NOTE_PREFIX`), a separate value from the debit-note prefix — both are flexible numbering, no `dian_resolutions` row either way. |
| `number` | Same locked `MAX()` read, under its own lock key `credit_notes`; `UNIQUE (prefix, number)` (`UQ_credit_notes_prefix_number`). |
| `reason` | `'ANULACION'` or `'DEVOLUCION'`, derived server-side, never client-supplied: `'ANULACION'` when the note returns every line of the invoice at its full invoiced quantity and no earlier note exists against it, `'DEVOLUCION'` otherwise (see `docs/GLOSSARY.md`). |
| `invoice_id` | Same FK, `RESTRICT` — but note the amount *returns*, not adds, so this is a credit against the invoice's total rather than a further charge. |

**No `customer_*` columns, same as `debit_notes`** — but `CreditNotesService.create()` also reads `payment_means`/`payment_means_type` out of the linked invoice's stored `request_payload.invoice`, plus `payment_date` straight from `invoices.payment_date` (a real column already) — the confirmed credit-note request carries all three, unlike debit notes' confirmed examples, which never included them.

**Business logic (`CreditNotesService.create`):** loads the target invoice (must have a `dataico_uuid` on file). Items are identified by the invoiced `sku`, and **only lines of that invoice can be returned, never more than what's left**: invoiced quantity (read from its stored `request_payload` via `readInvoicedItems()`, repeated skus added up) minus what earlier `credit_notes` against it already sent (read from their own `request_payload.credit_note.items`). This is checked inside the `credit_notes` numbering lock, so two notes can't both pass. `GET /invoicing/credit-notes/returnable/:invoiceId` exposes the same per-line figures for the form. Each item is **priced at what the original invoice charged** (that line's pre-tax `price` and IVA `tax_rate`), so a later product price change can't alter a credit; the product itself is looked up by reference only to return its stock (a 400 if it no longer exists). Then it sends the confirmed request shape (item `measuring-unit` is hyphenated here — confirmed from this note type's own example, distinct from `debit_notes`' underscored form), and — only after Dataico accepts — **returns** stock per item via `InventoryService.createMovement` (positive quantity, opposite direction from `debit_notes`). **No stock-sufficiency check** — a credit note only ever adds stock back, so there's nothing to run out of. Gated on `cash_registers` being open today, same as `invoices`/`quotations`/`debit_notes`.

### `pos_invoices` — **removed**

Added Phase 12, **dropped** by the `DropPosInvoices` migration once POS Electrónico stopped being this store's sale flow (see `PROJECT_ROADMAP.md`). It held a local record of every POS Electrónico document sent to Dataico, as its own table separate from `invoices` (the two document types' confirmed request shapes differed too much — nested item `product` object, array `payment-means`, no `dataico_account_id`/`env`/`operation`, different tax shape — to share a schema). Historical shape and rationale stay in `docs/phases/PHASE_12_POS.md`.

### `customers`

Added as a small enhancement connecting Phases 10 and 12 (not a numbered roadmap phase) — a persisted local "customer address book" so store staff can search/reuse a customer across sales instead of retyping or re-looking-up every time. See `docs/GLOSSARY.md` ("Cliente / Customer (local)") for how this differs from "Tercero." One row always exists from migration 33: the "Consumidor final" customer (`222222222222`) — see `GLOSSARY.md`.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `identification_type` | VARCHAR(20) | Free string (not a TS enum, same reasoning as `dian_resolutions.subtype`), uppercased at the DTO layer. |
| `identification` | VARCHAR(50) | |
| `identification_dv` | VARCHAR(5), nullable | NIT check digit ("dígito de verificación") — only meaningful when `identification_type = 'NIT'`, free text (not computed/validated server-side). **Local-only**: not part of the confirmed Dataico standard-invoice `customer` payload (see `docs/phases/PHASE_10_INVOICING_STANDARD.md`), so it is never sent to Dataico — stored here purely for this store's own record-keeping/display. |
| `party_type` | VARCHAR(20) | Canonical values `PERSONA_JURIDICA` / `PERSONA_NATURAL` (the standard-invoice vocabulary), validated with `@IsIn` at the DTO layer — not a DB enum. The POS flow's `NATURAL`/`JURIDICA` values are mapped to/from this only in the frontend; this entity is flow-agnostic. |
| `company_name` | VARCHAR(255), nullable | |
| `first_name`, `family_name` | VARCHAR(150), nullable | |
| `tax_level_code` | VARCHAR(20), nullable | |
| `regimen` | VARCHAR(50), nullable | No longer editable from the customer form (the store never used it); existing values are kept and still pass through to the Dataico `customer.regimen` field, which the confirmed examples send as `""`. |
| `country_code` | VARCHAR(2), nullable | DB default `CO` |
| `department`, `city` | VARCHAR(10), nullable | DANE codes as free text, matching how the existing invoice form already handles this — no lookup catalog. |
| `address_line` | VARCHAR(255), nullable | |
| `email` | VARCHAR(255) | `NOT NULL`, validated `@IsEmail()` |
| `phone` | VARCHAR(50), nullable | |
| `workshop` | VARCHAR(255), nullable | "Taller" — the mechanic's shop the customer works for, free text, uppercased at the DTO layer. **Local-only**, never sent to Dataico. Printed on the quotation slip under the address; read live from here by the quotation detail (not snapshotted on `quotations`), so filling it in later also shows on quotations already open. |
| `responsable_iva` | BOOLEAN | default `false` |
| `created_by_id`, `updated_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard, see Conventions |

**Uniqueness**: partial unique index on `(identification_type, identification) WHERE deleted_at IS NULL`. `CustomersService` already rejects a repeated document number regardless of type (e.g. a CC and a NIT); moving the DB index to the number alone is pending until existing duplicates in production are resolved — enforced at the DB level plus an app-level pre-check in `CustomersService` for a clean `ConflictException` message (see `CODING_STANDARDS.md`'s two-layer pattern).

**Business logic**: this is a standalone local address book, not FK'd from `invoices`/`pos_invoices` — those tables keep their existing denormalized `customer_*` columns untouched (see those tables above; they predate this table and there was nothing to join against at the time). `DELETE /api/customers/:id` (admin-only, same as `products`' delete) soft-removes via `deleted_at` — safe by construction since nothing references this table by FK.

**Purchase history**: `GET /api/customers/:id/history?from=&to=` returns that customer's invoices and quotations, most recent first. Since there's no FK linking either table to `customers` (see above), the match is on `(customer_identification_type, customer_identification)` instead — a customer record whose identification was edited after a sale won't surface that older sale under the new identification. `from`/`to` are inclusive `YYYY-MM-DD` store-calendar days; `invoices.issue_date` (a plain `DATE` column) is compared directly, while `quotations.created_at` (`TIMESTAMPTZ`) is widened to the full Bogotá-day range via `getStoreDayRangeUtc()`. `CustomersModule` imports the `Invoice`/`Quotation` entities directly for this (not `InvoicesModule`/`QuotationsModule`) — same reasoning as `CashRegisterModule`.

### `legacy_customers`

Customers from the store's old system, loaded once from its Excel export (`CLIENTES CASA REPUESTOS.xlsx`, DIAN exógena layout) with `npm run seed:legacy-customers -- "<file.xlsx>"`. Kept apart from `customers` on purpose: the export only has identity data (no email, phone or address), so these aren't usable customers until staff complete them.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID PK | |
| `identification_type` | VARCHAR(20) | `CC` (export code 13) or `NIT` (31). Rows with any other code (one row with 43, "sin identificación") are skipped on import — the sale form has no type for them. |
| `identification` | VARCHAR(50), UNIQUE | |
| `company_name` | VARCHAR(255), nullable | Razón social (NIT rows). |
| `first_name` | VARCHAR(150), nullable | Primer nombre + otros nombres. |
| `family_name`, `second_last_name` | VARCHAR(150), nullable | Primer / segundo apellido, kept apart like the DIAN tercero lookup. |
| `created_at` | TIMESTAMPTZ | |

No audit columns, no soft delete: the table only shrinks. `GET /api/customers/legacy?identification=` (permission `customers.view`) returns a row in the same shape as the DIAN tercero lookup, so the sale form's "Buscar en clientes antiguos" fills its fields with the same code as "Buscar en DIAN". When `POST /api/customers` creates a customer, the row with that identification (matched on the number alone) is hard-deleted here. The import is idempotent: it skips numbers already in `customers` or `legacy_customers`. The data itself is never committed — the Excel lives in the git-ignored `Facturas/` folder.

### `payroll_entries`

Added Phase 15 — a local record of every Nómina Electrónica period submitted to Dataico. **This app is not the source of truth for payroll** — every figure (salary, accruals, deductions) is already calculated elsewhere and just forwarded here; see `docs/phases/PHASE_15_PAYROLL.md`. That's why `employee_payload`/`accruals`/`deductions` are JSONB rather than normalized columns/tables — there is no employee table to join against.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `number`, `prefix` | INT / VARCHAR | What this app sent. |
| `employee_identification`, `employee_name` | VARCHAR | Promoted to real columns purely for listing/search; everything else about the employee lives in `employee_payload`. |
| `employee_payload` | JSONB | Full employee object exactly as sent to Dataico (hyphenated field names, `code` auto-set equal to `identification` — see the phase doc). |
| `salary` | NUMERIC(14,2) | |
| `periodicity` | VARCHAR | Confirmed value seen: `MENSUAL`. |
| `initial_settlement_date`, `final_settlement_date`, `issue_date`, `payment_date` | DATE | |
| `accruals`, `deductions` | JSONB | Free-form `{code, amount, days?, percentage?, description?}` line items — not a locked enum, this app doesn't validate payroll business rules. |
| `notes` | JSONB, nullable | |
| `dian_status`, `cufe`, `dataico_uuid`, `xml_url`, `pdf_url` | nullable | **Not confirmed** — no Nómina response example was ever shared; these mirror the confirmed standard-invoice response's field names as an assumption, see the phase doc. |
| `request_payload` | JSONB | The exact body sent to Dataico. |
| `response_payload` | JSONB, nullable | Dataico's response, minus the `xml` field (same convention as `invoices`/`pos_invoices`). |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at` | TIMESTAMPTZ | Mutable like `invoices`/`pos_invoices` (a future refresh updates in place), not append-only. |

**Business logic (`PayrollService.create`):** builds the confirmed payload (including the `send_dian` underscore exception amid an otherwise hyphenated payload, and `employee.code` auto-derived from `employee.identification`), submits it, and persists this row only after Dataico accepts.

**Business logic (`PayrollService.refreshStatus`):** `GET /payroll-entries/{prefix}/{number}` — **path segments, not a query string**, unlike every other confirmed Dataico resource.

### `cash_registers`

Local bookkeeping, **not a Dataico integration** — one row per caja (till) per calendar day ("apertura y cierre de caja"). The store has a fixed set of cajas (`CASH_REGISTER_NUMBERS` in `common/constants/cash-register.constant.ts`, currently 1 and 2), several can be open at once, and each keeps its own accounts. See `docs/GLOSSARY.md` ("Caja").

**What belongs to a register is an FK, not a date match:** `invoices`, `quotations`, `debit_notes` and `credit_notes` each carry a nullable `cash_register_id` (FK → `cash_registers.id`, `SET NULL`, indexed) set at creation to the open register of the caja the request came from; every total below is computed over those rows. Wherever this section still says "that day's" invoices/quotations/notes, read "that register's". Rows older than the column were backfilled by store day (migration 41) — `NULL` only for a document made on a day with no register at all.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `register_date` | DATE | Unique together with `register_number` (`cash_registers_date_number_unique`, a plain index — this table has no soft delete). |
| `register_number` | SMALLINT | `NOT NULL` default `1` — which caja. One row per caja per day; every register from before the store had two is Caja 1. Validated against `CASH_REGISTER_NUMBERS` in code, not by a DB constraint. |
| `opened_at` | TIMESTAMPTZ | `NOT NULL` |
| `opened_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `opening_amount` | NUMERIC(12,2) | `NOT NULL` — cash physically counted into the drawer at open time ("base"), always cashier-entered, no default. Correctable afterwards **only by an admin**, via `CashRegisterService.updateOpeningAmount` (`PATCH /api/cash-register/:id/opening-amount`) — on an open register or a closed one; on a closed one `expected_cash` and `cash_discrepancy` move by the same difference. |
| `closed_at` | TIMESTAMPTZ, nullable | `NULL` until closed. **State is derived from `closed_at IS NULL`** — no status enum, same reasoning as `dian_resolutions`/`invoices` not carrying a redundant status column when a timestamp already implies it. |
| `closed_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `total_amount` | NUMERIC(12,2), nullable | `NULL` until closed. **Auto-computed at close time** as the sum of that day's `invoices.total_amount` — what was actually collected ("recaudado"), never manually entered. |
| `total_owed` | NUMERIC(12,2), nullable | `NULL` until closed. **Auto-computed at close time** as the sum of that day's `quotations.total_amount` still open (not invoiced/cancelled) — what was handed out on credit and not yet collected ("adeudado"). Deliberately scoped to quotations *created that day*: a quotation opened on a prior day and still unpaid was already counted in that day's own close and never rolls forward — see `docs/GLOSSARY.md` ("Cotización"). |
| `total_cash`, `total_card`, `total_transfer` | NUMERIC(12,2), nullable | `NULL` until closed. `total_amount` broken down by that day's invoices' `payment_means` (`CASH`/`CARD`/`BANK_TRANSFER`, read out of each invoice's stored `request_payload` — not its own `invoices` column, see `InvoicesService`). An invoice with `cash_amount` set (pago mixto) adds that part to `total_cash` and the rest to `total_transfer`, whatever `payment_means` it was sent with. Debit/credit notes are deliberately excluded from this sum and from `expected_cash` — see the `notes` field on `CashRegisterResponseDto` below for how they're still surfaced. |
| `expected_cash` | NUMERIC(12,2), nullable | `NULL` until closed. `opening_amount + total_cash +` net of that day's `cash_movements` — what should physically be in the drawer at close time. |
| `counted_cash` | NUMERIC(12,2), nullable | `NULL` until closed. What the cashier actually counted. **The one field still writable after close**, via `CashRegisterService.updateCountedCash` (any authenticated staff, same roles as opening/closing) — a deliberate, narrow exception to "closed is frozen," for correcting a miscount without reopening anything else about that day. |
| `cash_discrepancy` | NUMERIC(12,2), nullable | `NULL` until closed. `counted_cash - expected_cash` — positive = surplus, negative = missing, `0` = squared. Always recomputed alongside `counted_cash`, never edited directly. |

**No generic `created_at`/`updated_at`, no `deleted_at`** — `opened_at`/`closed_at` already timestamp the row's only two events, and there's no remove endpoint (nothing references this table).

**Business logic (`CashRegisterService`):** every "today" method takes the caja number (resolved from the `X-Cash-Register` header by `@CurrentCashRegister()`, which refuses a caja the employee has no `cash_register.box_N` permission for); the by-id and list methods take the caller's allowed cajas and answer 403 / leave out the rest. `open()` rejects with 409 if that caja's register for today already exists (open or closed) — one open/close cycle per caja per day by default. `close()` rejects with 404 if nothing was opened today, 409 if already closed; otherwise computes and persists `total_amount`/`total_owed`, the `total_cash`/`total_card`/`total_transfer` breakdown, `expected_cash`, and `cash_discrepancy` against the cashier-provided `counted_cash`. `reopen()` undoes an accidental close of **today's** register: 404 if none exists, 409 if it's already open; otherwise it nulls `closed_at`/`closed_by_id` and every total `close()` had frozen (all recomputed from scratch on the next close) — `movements` and the day's invoices/quotations are untouched either way, since they're matched by FK/date range, not by `closed_at`. **`assertOpenToday()` gates `InvoicesService.create`/`QuotationsService.create`/`addMovement`** — a new invoice, quotation, or cash movement can't be created without an open register for today (400 if none). "Today" and the daily totals are computed against the **store's local calendar day (`America/Bogotá`, fixed UTC-5)**, not server time — see `common/utils/store-date.util.ts` — since Railway runs UTC and a naive UTC "today" would roll the day boundary at 7pm local time. Per-seller detail isn't tracked here; each invoice/quotation already records its own `created_by_id`. Reads `Invoice`/`Quotation` directly (not via `InvoicesService`/`QuotationsService`) for these aggregates — both of those services depend on this one for the open-register gate, so going through them here would be circular.

### `cash_movements`

Added alongside the reconciliation columns above — a manual cash-in/cash-out against a day's register that isn't a sale (e.g. bringing in change, pulling cash out for a supplier payment). See `docs/GLOSSARY.md` ("Caja").

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `cash_register_id` | UUID, FK → `cash_registers.id`, `CASCADE` | |
| `amount` | NUMERIC(12,2) | `NOT NULL`, never `0`. **Signed — positive = entrada, negative = salida** — no separate type/enum column, same convention as `inventory_movements.quantity` (there's no "why" taxonomy to justify one beyond the required `reason` text). Deliberately cash-only: these exist purely to reconcile the physical till, so there's no payment-method field. |
| `reason` | VARCHAR(255) | `NOT NULL` — required free text. |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at` | TIMESTAMPTZ | **No `updated_at`, no `deleted_at` — append-only**, same convention as `inventory_movements`/`dian_resolutions`. A mistake is corrected with an opposite-signed entry, never edited or deleted. |

**Business logic (`CashRegisterService.addMovement`):** requires an open register for today (same gate as invoicing); the net of a day's movements feeds directly into that day's `expected_cash` at close time.

**`CashRegisterResponseDto.notes`** — not a column, not persisted anywhere on `cash_registers`. `CashRegisterService.findNotesForDay()` reads `debit_notes`/`credit_notes` created that store day straight off their own tables (same day-range logic as `computeTotal`) and attaches them to every response built via the service's `buildResponse()` helper (`open`, `close`, `updateCountedCash`, `addMovement`, `getTodayStatus`, `findAll`). Purely informational — a note can move real money (a credit note returns some, a debit note adds a charge) without being a sale, so it's surfaced for visibility, but it's deliberately **not** folded into `total_cash`/`total_card`/`total_transfer`/`expected_cash`: unlike `cash_movements`, a note isn't necessarily cash (it inherits the original invoice's payment method, which may be card/transfer), so mixing it into the cash-reconciliation math would misrepresent what should physically be in the drawer.

### `quotations` / `quotation_items`

Local enhancement (not a numbered roadmap phase, and not a Dataico integration — a "cotización" is store credit: merchandise handed over before the customer pays, never sent to DIAN itself). See `docs/GLOSSARY.md`.

`quotations`:

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `number` | INT | Local sequence (`MAX(number)+1`, no DIAN resolution/prefix involved — same simplification as `invoices.number`'s fallback path), displayed client-side as `COT-0001`. Read under the same advisory lock as invoices (`withNumberingLock`, key `quotations`) held until the row is saved, so two quotations created at once (two tills, a double tap) can't share a number. No `UNIQUE` index yet — production may already hold duplicates from before the lock, which have to be resolved first. |
| `customer_identification_type`, `customer_identification`, `customer_identification_dv`, `customer_party_type`, `customer_tax_level_code`, `customer_regimen`, `customer_company_name`, `customer_first_name`, `customer_family_name`, `customer_country_code`, `customer_department`, `customer_city`, `customer_address_line`, `customer_email`, `customer_phone` | VARCHAR, mostly nullable | Same shape as `invoices`' own `customer_*` columns, denormalized the same way — plus `customer_identification_dv`/`customer_phone`, which `invoices` doesn't persist (Dataico doesn't need them) but a quotation, never sent to Dataico directly, keeps for its own record. |
| `notes` | TEXT, nullable | |
| `total_amount` | NUMERIC(12,2) | Cached — recomputed by `QuotationsService` whenever items change. |
| `invoiced_at` | TIMESTAMPTZ, nullable | |
| `invoice_id` | UUID, nullable, FK → `invoices.id`, `SET NULL` | |
| `completed_at` | TIMESTAMPTZ, nullable | "Completada": paid but closed without an invoice — see `complete()` below. |
| `cancelled_at` | TIMESTAMPTZ, nullable | |
| `merged_at` | TIMESTAMPTZ, nullable | "Unida": folded into another quotation — see `merge()` below. |
| `merged_into_id` | UUID, nullable, FK → `quotations.id`, `SET NULL` | The quotation its lines went into. |
| `created_by_id`, `updated_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard, see Conventions |

**No stored status column** — derived from `invoiced_at`/`completed_at`/`cancelled_at`/`merged_at` (`cancelled_at` set → cancelled; else `merged_at` set → merged; else `invoiced_at` set → invoiced; else `completed_at` set → completed; else open), same reasoning as `cash_registers.closed_at`.

`quotation_items`:

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `quotation_id` | UUID, FK → `quotations.id`, `CASCADE` | |
| `product_id` | UUID, nullable, FK → `products.id`, `RESTRICT` | `NULL` for a **one-off line** typed on the quotation (see "Línea libre" in `GLOSSARY.md`) — then `description` carries its name. |
| `description` | VARCHAR(255), nullable | Only set on a one-off line (`product_id IS NULL`). |
| `quantity` | INT | |
| `tax_rate` | NUMERIC(5,2) | **Server-derived** (a one-off line is always 19%), never client-supplied — `resolveTaxRate()` reads it straight off `products.tax_exempt` at the moment a line is added/edited (see the `products` table above). |
| `discount` | NUMERIC(12,2), nullable | Same "flat COP amount, not a percentage" semantics as `CreateInvoiceItemDto.discount` — see the paragraph below on how the client computes it now. |
| `unit_price` | NUMERIC(12,2) | **The locked price** — a snapshot of `products.sale_price` (the IVA-included price — the quotation's total is just the sum of these, IVA is only broken out for display) taken when the product is first added to the quotation, confirmed with the human: the customer keeps the price they were quoted, even if the product's price changes before they come back to pay. |
| `created_at`, `updated_at` | TIMESTAMPTZ | No soft delete — a row removed by an edit has no further use once the inventory movement it triggered (the real audit trail) is recorded. |

**Business logic (`QuotationsService`):**
- `create()` — gated on `CashRegisterService.assertOpenToday()` (stock is leaving today, same as a real sale), validates stock for every line up front, decrements it via `InventoryService.createMovement` (one negative movement per line, same helper `InvoicesService` uses), *then* persists the `quotations`/`quotation_items` rows — same fail-before-persisting ordering `InvoicesService.create` uses, and the same accepted partial-failure risk if a movement fails mid-loop.
- `updateItems()` — only while open. Full-replace: diffs old vs. new items by `product_id`, computes one signed inventory movement per product whose net quantity changed (a lower quantity, or a removed line, returns the difference), validates stock for every net increase up front, **a line whose product was already on the quotation keeps the `unit_price` it was quoted at** (the customer's price never moves because the product's price changed, or because someone edited the quotation); only a product added by the edit is priced at its current `sale_price`. *(Earlier versions re-snapshotted every line on each edit; changed once product prices became editable in bulk — see the purchase import.)*
- `invoice()` — only while open. Converts to a real `Invoice` via `InvoicesService.create()`, passing each item's locked `unit_price` through `CreateInvoiceItemDto.unitPriceOverride` (the same field the Venta/Cotización forms can now also set directly — see `GLOSSARY.md`'s "Editing a line's price on Venta/Cotización") and telling `create()` to skip its own stock check/decrement via an internal-only 3rd parameter — required for correctness, not just to avoid double-counting: by invoice time, `products.stock` no longer includes these reserved units at all, so re-running the normal sufficiency check would fail a legitimate sale. Bills either to the quotation's own customer columns or to a caller-supplied override (`InvoiceQuotationDto.customer`, required when `useSameCustomer` is false).
- `complete()` — only while open. Sets `completed_at` and nothing else: no invoice, no inventory movement (the stock already left), and — decided with the human, to keep it simple — **not added to the caja's "recaudado"** (no payment means, no till). It only stops counting as owed (the caja/dashboard "adeudado" sums exclude it). Same `quotations.invoice` permission as Facturar.
- `updateItems()` and abonos — the new total can't fall below what the customer already paid through `quotation_payments` (400, checked before any stock moves); bringing it down to exactly that amount completes the quotation, like a last abono would.
- `merge()` — every quotation must be open and of the same customer (`customer_identification`), at least two. The **oldest** (lowest `number`) survives, so the 30-day payment term keeps counting from the original date. In one transaction the others' `quotation_items` rows are re-pointed to it as they are (locked `unit_price` and `discount` included — same product lines are not combined), its `total_amount` is recomputed and its `notes` become every quotation's notes joined; the others get `merged_at` + `merged_into_id` and keep their old `total_amount` for history. No invoice, no inventory movement (the stock already left with each quotation). A merged quotation stops counting as open/owed — in the "Pendiente por cobrar" summary and in `cash_registers.total_owed`, where its amount now counts in the survivor's register. Its abonos (`quotation_payments`) and notes (`quotation_notes`) are re-pointed to the survivor in the same transaction. Permission `quotations.merge`.
- `cancel()` — only while open and **without abonos** (400 — an admin voids them in Cartera first, since the store has to refund them). One positive (return) movement per line, sets `cancelled_at`.
- `getOpenSummary()` ("Pendiente por cobrar") is the open quotations' total **minus** their non-voided abonos. `cash_registers.total_owed` is not: it's a frozen per-day figure.
- **Concurrency:** `updateItems()`, `invoice()`, `complete()`, `cancel()`, `merge()` and the cartera's abono writes load the quotation and check it is still open while holding a per-quotation advisory lock (key `quotation:<id>`, sorted when merging several), so a repeated request waits and then fails "ya fue facturada/anulada" instead of invoicing twice or moving stock twice. `merge()` writes inside that lock's transaction.

The shared "subtract discount from price × quantity → unwrap the IVA out of what's left" math (`InvoicesService.resolveItems()` and `QuotationsService` both need it) lives in `common/utils/invoice-math.util.ts`'s `computeLineAmounts()`: the line's `total` is exactly `price × quantity − discount`, the pre-tax base is rounded to centavos, the IVA is the remainder, and the pre-tax `unitPrice` sent to Dataico has up to 4 decimals (so an invoice's stored `total_amount` is always the plain sum of the prices).

**Discount is no longer a per-line input** — there's one "Aplicar descuento" control (% or a COP value, each deriving the other) on the invoice/quotation form, applied once to the whole sale. The client prorates it into each line's flat `discount` before it's sent (`computeItemDiscount()` in `apps/client/src/lib/invoiceMath.ts`): the discount comes off each line's final, IVA-included amount (`price × quantity`), which is the same as taking that percentage off the grand total, so `computeLineAmounts()`/the `discount` column's stored shape didn't need to change at all — only where the per-line number comes from.

### `quotation_payments` (abonos — cartera)

Local enhancement (not a numbered roadmap phase, not Dataico). Part of an open quotation's debt paid before the rest — see `GLOSSARY.md` ("Cartera"). **Never touches the cash register** (decided with the store, same as "Completar"), moves no stock, sends nothing to DIAN.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `quotation_id` | UUID, FK → `quotations.id`, `RESTRICT`, indexed | Re-pointed to the survivor when quotations are merged. |
| `amount` | NUMERIC(12,2) | `CHECK (amount > 0)`. At most the quotation's balance when registered. |
| `payment_means` | VARCHAR(20) | New abonos are only `CASH` or `BANK_TRANSFER` (decided with the store, 2026-11-22 — validated by the DTO, no DB constraint); older rows may say `CARD`. Informative only, nothing adds abonos up by means. |
| `notes` | TEXT, nullable | |
| `voided_at` | TIMESTAMPTZ, nullable | Set when an admin voids it. A voided abono stays as history and no longer counts as paid. |
| `voided_by_id`, `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard; `created_at` is the abono's date. Never soft-deleted in practice — voided instead. |

**Business logic (`PortfolioService`):** reads `quotations`/`quotation_payments` directly (entities only, like `CustomersModule`'s history). The balance of a quotation is `total_amount − SUM(amount WHERE voided_at IS NULL)`; money is compared in centavos.
- `createPayment()` — under the quotation's advisory lock (`withQuotationLock`, `quotations/quotation-lock.util.ts`, shared with `QuotationsService`): the quotation must be open, the abono can't exceed the balance; paying exactly the balance also sets `quotations.completed_at` (the quotation completes, no invoice). Permission `portfolio.payments.create`.
- `voidPayment()` — **admin only** (a role check, not a grantable permission). Allowed while the quotation is open, or when it was completed by its own abonos (non-voided abonos ≥ total) — then `completed_at` goes back to `NULL` (with `updated_at` written back unchanged, so "último cambio" doesn't restart). Refused once invoiced, cancelled, merged, or completed by hand with a balance left. 409 if a merge moved the abono to another quotation between the read and the lock.
- `getSummary()` (cartera general) / `getCustomer()` (cartera individual) — only **open** quotations, filtered by the Bogotá day they were made (`from`/`to`, inclusive, both optional; `from > to` is a 400). General groups by `customer_identification`, named after the customer's most recent quotation, biggest balance first, no pagination (one small store's debtors). Its search matches digits against the identification prefix and anything else against the name word by word.

### `quotation_notes` (notas de cotización)

Local enhancement. A history of free-text notes staff write on a quotation ("se hizo un abono de $50.000", anything) — see `GLOSSARY.md` ("Notas de cotización"). Separate from `quotations.notes`, the observation typed when the quotation is made.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `quotation_id` | UUID, FK → `quotations.id`, `RESTRICT`, indexed | Re-pointed to the survivor when quotations are merged. |
| `text` | TEXT | Up to 1000 characters (DTO). Never edited. |
| `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | Who wrote it. |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard; `deleted_at` is set when an admin removes a note. |

**Business logic (`QuotationsService`):** `addNote()` — `POST /quotations/:id/notes`, permission `quotations.view` (anyone who can see quotations; the auditor can't, the controller is admin/employee only). Any status but merged (400), under the quotation's advisory lock so it can't land on a quotation a merge is emptying. Never touches `quotations.updated_at` ("último cambio" is about items). `removeNote()` — `DELETE /quotations/notes/:noteId`, **admin only**, soft delete. `findOne()` returns the history newest first (`quotationNotes`) along with every abono (`payments`); the cartera individual shows the same notes read-only.

### `suppliers`

Added Phase 16 — a supplier, find-or-created from the supplier party of an uploaded purchase-invoice XML. See `docs/GLOSSARY.md` ("Proveedor") and `docs/phases/PHASE_16_PURCHASE_INVOICE_IMPORT.md`.

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `nit` | VARCHAR(20) | Digits only (dots/dashes stripped), **without** the check digit. Partial-unique among non-deleted rows (`UQ_suppliers_nit_active`). The supplier's identity — not editable. |
| `dv` | VARCHAR(2), nullable | Check digit, informational. |
| `name` | VARCHAR(255) | Taken from the XML **only on creation** (uppercased + trimmed); an existing supplier's name is never overwritten by a later upload, since an admin may have renamed it (`PATCH /api/suppliers/:id`, admin-only). |
| `created_by_id`, `updated_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at`, `deleted_at` | TIMESTAMPTZ | standard. There is no delete endpoint; `deleted_at` is kept only for convention/partial-index consistency. |

`GET /api/suppliers` (name/NIT search, `{ data, meta }` like the lookup catalogs) is open to any authenticated role — nothing sensitive, and the Products filter needs it.

### `purchase_imports` / `purchase_import_items`

Added Phase 16 — a **draft** built from a supplier's electronic-invoice XML. Nothing touches stock or the catalog until the whole draft is confirmed.

`purchase_imports`:

| Column | Type | Notes |
|---|---|---|
| `id` | UUID | PK |
| `supplier_id` | UUID, FK → `suppliers.id`, `RESTRICT` | `NOT NULL` |
| `invoice_number` | VARCHAR(50) | The UBL `cbc:ID` as-is (already includes the prefix), trimmed + uppercased. |
| `issue_date` | DATE | |
| `cufe` | VARCHAR(128), nullable | UBL `cbc:UUID`, lowercased. |
| `source` | VARCHAR(10) `NOT NULL` default `'xml'`, `CHECK IN ('xml','excel')` | Where the draft came from: a supplier's XML or the Excel template (see below). Drives only a chip in the list; the review/confirm flow is identical. |
| `source_filename` | VARCHAR(255) | Display only. **The raw XML is not stored** (an `AttachedDocument` can embed a multi-MB base64 PDF; nothing downstream needs it). |
| `confirmed_at`, `discarded_at` | TIMESTAMPTZ, nullable | **State is derived, no status column** (same precedent as `quotations.invoiced_at`/`cancelled_at`): both `NULL` = draft; `confirmed_at` set = confirmed; `discarded_at` set = discarded. `CHK_purchase_imports_single_outcome` forbids both. |
| `confirmed_by_id`, `discarded_by_id`, `created_by_id` | UUID, nullable, FK → `users.id`, `SET NULL` | |
| `created_at`, `updated_at` | TIMESTAMPTZ | **No `deleted_at`** — a documented exception to the `BaseEntity` convention: "discarded" *is* the removal state, so a soft delete would be a second way to say the same thing. |

**Drafts from the Excel template** (`source = 'excel'`, Phase 16 follow-up) reuse the same tables. The header has no XML to read, so it comes from the template's top block: the supplier is find-or-created by NIT (the name is only needed when the supplier is new — `422 MISSING_SUPPLIER_NAME` otherwise); `invoice_number`/`issue_date` are optional there and default to a generated unique `EXCEL-YYYYMMDD-XXXXXX` and the store's current day; `cufe` is always `NULL`. Each line carries the sale price the user typed into `new_sale_price` — the price of a product it creates, or a price *change* for a product it matches. `xml_quantity` holds the sheet's quantity, the column name being historical. Duplicate protection therefore only applies to the Excel path when the user typed an invoice number.

**Duplicate protection** is two partial unique indexes, both `WHERE discarded_at IS NULL` so a discard frees the invoice for re-upload: `(supplier_id, invoice_number)`, and `cufe` (where not null — catches the same document arriving bare vs. wrapped in an `AttachedDocument`). The upload also pre-checks both for a clean `409 PURCHASE_IMPORT_DUPLICATE` carrying `existingImportId`/`existingStatus`, and catches the DB unique violation as the race safety net (`isUniqueViolation()`).

`purchase_import_items` (working data — no soft delete; the audit trail is the inventory movement):

| Column | Type | Notes |
|---|---|---|
| `purchase_import_id` | UUID, FK → `purchase_imports.id`, `CASCADE` | `UNIQUE` with `line_number` |
| `line_number` | INT | 1-based position in the document. |
| `reference`, `description` | VARCHAR(100) / VARCHAR(255), nullable | Normalized with the same functions the product DTOs use (`products/product-normalize.util.ts`). Editable. |
| `xml_quantity` | NUMERIC(14,4) | Exactly what the XML said; never edited. The draft keeps **only reference, description and quantity** from the XML (plus the supplier and invoice header) — the XML's prices are not stored anywhere. |
| `quantity` | INT, nullable | Editable. Initialised from `xml_quantity` only when it is an integer > 0 — `products.stock` is an INT, so a fractional XML quantity leaves this `NULL` for the reviewer to type. |
| `product_id` | UUID, nullable, FK → `products.id`, `RESTRICT` | Set by the exact-reference auto-match, a manual link, or (after confirm) the created product. |
| `match_type` | VARCHAR(10), nullable, `CHECK IN ('exact','manual')` | `NULL` = "new". `CHECK`: `match_type IS NULL OR product_id IS NOT NULL`. Line chip is derived from it: `exact` → *Existe*, `manual` → *Enlazado*, `NULL` → *Nuevo*. |
| `new_department_id`, `new_group_id`, `new_brand_id` | UUID, nullable, FK → lookups, `RESTRICT` | Reviewer-supplied; only meaningful while `product_id` is `NULL` (the XML carries none of these). |
| `new_cost` | NUMERIC(12,2), nullable | Same rules as `new_sale_price`, for the product's cost: typed by the user (review screen or the Excel column "Costo"), integer ≥ 1. Required on a **new** line (the product is created with it); optional *cost change* on a linked line (blank keeps it; a different value updates `products.cost` on confirm and is noted as `Costo: $antes → $después` in the movement). |
| `new_sale_price` | NUMERIC(12,2), nullable | Typed by the user (in the review screen, or in the Excel template) — the system never suggests it. Integer ≥ 500 when present. On a **new** line it is the price the product is created with (required). On a line **linked to an existing product** it is an optional *price change*: blank keeps the product's current price; a different value updates `products.sale_price` on confirm. |
| `new_tax_exempt` | BOOLEAN `NOT NULL` default `false` | |
| `created_product` | BOOLEAN `NOT NULL` default `false` | Set at confirm when this line created its product. |
| `created_at`, `updated_at` | TIMESTAMPTZ | |

**Business logic (`PurchaseImportsService.confirm`):** one transaction — locks the header row (`pessimistic_write`, so a double tap or two reviewers can't apply twice), re-resolves every line against the catalog *as it is now* (a "new" line whose reference has appeared since upload is restocked and reported back as `relinked`; the typed price is discarded), runs the same pure `validateDraft()` the detail view uses and refuses with `400 PURCHASE_IMPORT_INVALID` + `problems[]` before writing anything, then per line in `line_number` order: creates the product if new (via `ProductsService.create(..., manager)` with **`stock: 0`**, so every unit of stock has a movement in the audit trail), adds the units through `InventoryService.createMovement(..., manager)` (`purchase`, notes `Compra proveedor … — factura … (importación XML)`), fills `products.supplier_id` if the product had none, and — on a line matched to an existing product that carries a different `new_sale_price` — updates that product's `sale_price` (stamping `updated_by_id`/`updated_at`) and records `Precio de venta: $antes → $después` in the movement's notes, since nothing else keeps a price history. The description of an existing product is never touched. Any failure rolls back everything, including the status flip. Unlike `QuotationsService`, no partial-failure risk is accepted: a half-applied 80-line import is very hard to reconcile by hand.

## Migrations (chronological)

| # | Migration | What it did |
|---|---|---|
| 1 | `CreateUsersTable` | `user_role` enum (`admin`,`employee`), `users` table, self-FK audit columns, partial unique index on `email`. |
| 2 | `CreateProductsTable` | `products` table with plain varchar `department`/`group`/`line` (pre-lookup era). |
| 3 | `CreateProductLookupTables` | `departments`, `product_groups`, `brands` tables. |
| 4 | `AddProductLookupForeignKeys` | Backfills lookups from distinct existing string values, adds/populates FK columns on `products`, sets them `NOT NULL` + `RESTRICT`, drops the old varchar columns. |
| 5 | `AddStockToProducts` | Adds `products.stock INT NOT NULL DEFAULT 0`. |
| 6 | `AddMustChangePasswordToUsers` | Adds `users.must_change_password BOOLEAN NOT NULL DEFAULT false`. |
| 7 | `AddSaleTypeToProducts` | `sale_type` enum, adds `products.sale_type` default `normal`. *(Later removed by migration 29.)* |
| 8 | `AddAuditorRole` | `ALTER TYPE user_role ADD VALUE 'auditor'` — irreversible `down()` (Postgres can't drop enum values). |
| 9 | `CreateInventoryMovements` | `movement_type` enum, `inventory_movements` table (FKs, indexes on `product_id` and `created_at DESC`), backfills one `initial` movement per pre-existing product with stock > 0. |
| 10 | `CreateDianResolutions` | Phase 8. `dian_resolution_document_type` enum (`invoice`, `support_docs`), `dian_resolutions` table (FK to `users`, indexes on `(document_type, prefix)` and `created_at DESC`). |
| 11 | `CreateInvoices` | Phase 10. `invoices` table (FK to `users`, indexes on `created_at DESC` and `customer_identification`). |
| 12 | `AddUpdatedAtToInvoices` | Phase 10 (resend/query follow-up). Adds `invoices.updated_at` — needed once resend/refresh started updating existing rows instead of only ever inserting. |
| 13 | `CreatePosInvoices` | Phase 12. `pos_invoices` table (FK to `users`, index on `created_at DESC`), including `updated_at` from the start. |
| 14 | `CreatePayrollEntries` | Phase 15. `payroll_entries` table (FK to `users`, index on `created_at DESC`), including `updated_at` from the start. |
| 15 | `CreateCustomers` | Small enhancement (not a numbered phase). `customers` table (FKs to `users` for both audit columns, partial unique index on `(identification_type, identification)`, indexes on `created_at DESC` and `identification`). Hand-written — no live database was reachable to generate/verify it against, see the note in this migration's PR/commit. |
| 16 | `DropPosInvoices` | POS Electrónico removal (see `PROJECT_ROADMAP.md`). Drops the `pos_invoices` table. Hand-written, same reason as `CreateCustomers` — no live database reachable to generate against. |
| 17 | `CreateCashRegisters` | Local enhancement (not a numbered phase). `cash_registers` table (FKs to `users` for `opened_by`/`closed_by`, plain unique index on `register_date`). Generated against a live local DB and reviewed before committing — see `DATABASE.md`'s migration workflow. |
| 18 | `AddIdentificationDvToCustomers` | Local enhancement (not a numbered phase). Adds `customers.identification_dv VARCHAR(5)`, nullable — NIT check digit, local-only (see `customers` above). Hand-written, same reason as `CreateCashRegisters`/`DropPosInvoices` — the raw `migration:generate` diff against the live local DB included unrelated drift across every other table (stale `created_at`/`updated_at` column types, FK constraint churn), discarded in favor of a minimal hand-written `ALTER TABLE`. |
| 19 | `CreateQuotations` | Local enhancement (not a numbered phase). `quotations` and `quotation_items` tables (FKs to `invoices`/`users`/`products`, index on `quotations.created_at DESC` and `quotation_items.quotation_id`). Hand-written, same reason as the two migrations above — the raw `migration:generate` diff against the live local DB included the same unrelated drift across every other table. |
| 20 | `AddTotalOwedToCashRegisters` | Local enhancement (not a numbered phase). Adds `cash_registers.total_owed NUMERIC(12,2)`, nullable — the day's still-open-quotations total, alongside the existing `total_amount` (collected). Hand-written, same reason as the migrations above. |
| 21 | `CreateDebitNotes` | Phase 10 follow-up. `debit_notes` table (FK to `invoices` `RESTRICT`, FK to `users` for the audit column, indexes on `created_at DESC` and `invoice_id`). Hand-written, same reason as the migrations above — the raw `migration:generate` diff against the live local DB included the same unrelated drift across every other table. |
| 22 | `CreateCreditNotes` | Phase 10 follow-up, alongside `debit_notes`. `credit_notes` table — identical shape (FK to `invoices` `RESTRICT`, FK to `users`, indexes on `created_at DESC` and `invoice_id`). Hand-written, same reason as the migrations above. |
| 23 | `AddCashReconciliationToCashRegisters` | Local enhancement (not a numbered phase). Adds `cash_registers.opening_amount` (`NOT NULL`, backfilled `0` then dropped as a default) and nullable `total_cash`/`total_card`/`total_transfer`/`expected_cash`/`counted_cash`/`cash_discrepancy`. Hand-written, same reason as the migrations above. |
| 24 | `CreateCashMovements` | Local enhancement, alongside migration 23. `cash_movements` table (FK to `cash_registers` `CASCADE`, FK to `users` for the audit column, index on `cash_register_id`). Hand-written, same reason as the migrations above. |
| 25 | `AddPermissionsToUsers` | Local enhancement (not a numbered phase). Adds `users.permissions text[] NOT NULL DEFAULT '{}'`, then backfills every existing `role = 'employee'` row with the full permission catalog (replicating today's coarse-employee behavior as a starting point) — see `GLOSSARY.md` ("Permisos"). Hand-written, same reason as the migrations above. |
| 26 | `AddTaxExemptToProducts` | Local enhancement (not a numbered phase). Adds `products.tax_exempt BOOLEAN NOT NULL DEFAULT false` — every pre-existing product keeps charging IVA. *(Row added retroactively in Phase 16: the migration already existed but was never listed here.)* |
| 27 | `CreateSuppliers` | Phase 16. `suppliers` table (audit FKs to `users`, partial unique index `UQ_suppliers_nit_active`), plus nullable `products.supplier_id` (FK `RESTRICT`) and `IDX_products_supplier_id`. Hand-written, same reason as the migrations above. |
| 28 | `CreatePurchaseImports` | Phase 16. `purchase_imports` (FK to `suppliers` `RESTRICT`, audit FKs, single-outcome `CHECK`, both partial unique indexes, `created_at DESC` and `supplier_id` indexes) and `purchase_import_items` (FK to `purchase_imports` `CASCADE`, FKs to `products`/lookups `RESTRICT`, `match_type` `CHECK`s, unique `(purchase_import_id, line_number)`). Hand-written, same reason as the migrations above. |
| 29 | `RemoveCostAndSaleTypeFromProducts` | Drops `products.cost`, `products.sale_type` and the `sale_type` enum — the store now enters only the sale price. **Not fully reversible:** `down()` restores the columns with `sale_type = 'normal'` and a cost recomputed at the `normal` factor, not the original values. Hand-written, same reason as the migrations above. |
| 30 | `RemoveCodeMessageFromDianResolutions` | Drops `dian_resolutions.resolution_code_message` (the optional code message: `code-msg` is still sent to Dataico, but as a fixed constant, so nothing needs storing). `down()` re-adds the empty nullable column — the old texts aren't recoverable. Hand-written, same reason as the migrations above. |
| 31 | `RemoveTechnicalKeyFromDianResolutions` | Drops `dian_resolutions.technical_key`: the resolution form no longer asks for it and the numbering sync no longer sends `technical-key` (Dataico had already accepted resolutions synced without it). `down()` re-adds the empty nullable column — stored keys aren't recoverable. Hand-written, same reason as the migrations above. |
| 32 | `AddCustomLinesToQuotationItems` | `quotation_items.product_id` becomes nullable and `description` (VARCHAR 255) is added, so a quotation line can be a one-off (description + price) instead of a catalog product. `down()` deletes the one-off lines before restoring `NOT NULL`. Hand-written, same reason as the migrations above. |
| 33 | `AddFinalConsumerCustomer` | Data-only: inserts the "Consumidor final" customer (`CC 222222222222`, the store's own address/city/email) unless one with that identification already exists. `down()` is a no-op — invoices may already point at it. See `GLOSSARY.md`'s "Consumidor final". |
| 34 | `AddInitialInventorySupplier` | Data-only: inserts the **INVENTARIO INICIAL** supplier (`nit = '0'`, a placeholder no real supplier has) unless it exists, then moves every product with `supplier_id IS NULL` to it. `down()` unlinks those products and deletes the row. |
| 35 | `AddCostAndSaleTypeToProducts` | Re-creates the `sale_type` enum, adds `products.sale_type` (default `normal`) and `products.cost` (backfilled `ROUND(sale_price / 1.65)`, i.e. every existing product as `normal`), and `purchase_import_items.new_cost`. `down()` drops them. Hand-written, same reason as the migrations above. |
| 36 | `AddImageUrlToProducts` | Adds nullable `products.image_url VARCHAR(500)`. `down()` drops it. Hand-written. |
| 37 | `ClearTransactionalDataForProduction` | Data-only, one-off before going to production: deletes every quotation, invoice (plus its credit/debit notes), purchase import, customer except "Consumidor final" (`222222222222`), DIAN resolution, cash register, payroll entry and supplier except INVENTARIO INICIAL (child rows go by `CASCADE`). Products whose supplier is removed are moved to INVENTARIO INICIAL (cost unchanged) — the only change to products. Users/permissions, lookups, inventory movements and stock are not touched. `down()` is a no-op — the rows can't be restored. |
| 38 | `CreateLegacyCustomers` | Creates `legacy_customers` (see above). Empty — the rows come from `npm run seed:legacy-customers`, never from a migration, since they're real people's data. `down()` drops the table. Hand-written. |
| 41 | `AddCashRegisterNumbers` | Several cajas with their own accounts. Adds `cash_registers.register_number` (default `1`) and swaps the unique index on `register_date` for `(register_date, register_number)`; adds nullable `cash_register_id` (FK `SET NULL`, indexed) to `invoices`, `quotations`, `debit_notes` and `credit_notes`, backfilled to the register of each row's Bogotá store day; grants `cash_register.box_1` to every user who already had `cash_register.view`. `down()` only works while no day has two registers. Hand-written, verified against a scratch DB with pre-existing data. |
| 42 | `AddQuotationCompletedAt` | Adds nullable `quotations.completed_at` — the "Completar" outcome (paid, no invoice). Hand-written. |
| 43 | `AddQuotationMerge` | Adds nullable `quotations.merged_at` and `quotations.merged_into_id` (self-FK, `SET NULL`) — the "Unir cotizaciones" outcome — and grants `quotations.merge` to every user who already had `quotations.update`. `down()` drops both and removes the permission. Hand-written. |
| 44 | `CreateQuotationPayments` | Cartera: `quotation_payments` (abonos) with `CHECK (amount > 0)`, FK to `quotations` (`RESTRICT`) and `users` (`SET NULL`), index on `quotation_id`. No permission backfill — `portfolio.*` is granted deliberately, like `purchase_imports.*`. Hand-written; checked with run → revert → run against a local DB. |
| 45 | `CreateQuotationNotes` | `quotation_notes` (notes history per quotation), FK to `quotations` (`RESTRICT`) and `users` (`SET NULL`), index on `quotation_id`. Hand-written; checked with run → revert → run against a local DB. |
| 46 | `AddWorkshopToCustomers` | Adds `customers.workshop VARCHAR(255)`, nullable (see `customers` above). Hand-written minimal `ALTER TABLE`. |
| 47 | `AddCashAmountToInvoices` | Adds `invoices.cash_amount NUMERIC(12,2)`, nullable — the cash part of a pago mixto (see `invoices` above). Hand-written minimal `ALTER TABLE`. |

Seed scripts (`database/seeds/`, not migrations — run manually via `npm run seed:*`): `seed-legacy-customers.ts` (idempotent import of the old system's customer Excel into `legacy_customers`, see above), `seed-admin.ts` (idempotent — skips if the email already exists; reads `SEED_ADMIN_*` env vars) and `seed-product-lookups.ts` (idempotent bulk-seed of the legacy SICAF department/group/brand catalog — 15 departments, 24 groups, ~260 brands — skips rows whose `code` already exists).

**Migration workflow:** `npm run migration:generate -- src/database/migrations/<Name>` after changing an entity, review the generated SQL before committing it, `npm run migration:run` locally to apply, `npm run migration:revert` to undo the last one. `synchronize: false` always — schema changes only ever happen through a migration, never TypeORM auto-sync.

## Remaining invoicing tables (Dataico)

`dian_resolutions` (Phase 8), `invoices` (Phase 10), `debit_notes`, and `credit_notes` (both Phase 10 follow-ups) are all done — see their own sections above. The only remaining Dataico collection ("6. Eventos de recepción" — a status-refresh/reception-event table, Phase 11) is **confirmed out of scope**, not pending — see `PROJECT_ROADMAP.md`.

## Related documents

- `ARCHITECTURE.md` — where the business logic operating on this data lives
- `GLOSSARY.md` — the business terms behind these tables (sale type, movement type, forced password change, etc.)
- `PROJECT_ROADMAP.md` — which phase adds the invoicing tables above
