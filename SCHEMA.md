# SunoDeal — Database Schema & Contract (`sunodeal_db`)

PostgreSQL 16 (Cloud SQL) database backing the SunoDeal voice agent.  
All queries in `main.py` use raw SQL via SQLAlchemy Core (`text()`). This document is synced with `schema.sql` (exported via `pg_dump --schema-only`) and serves as the human- and LLM-readable contract for tables, constraints, and indexes.

## Required Extensions
- **`pg_trgm`** (`public` schema): Enables trigram similarity (`similarity()`, `word_similarity()`) and GIN trigram indexing for fuzzy SKU search.

---

## Tables

### 1. `product_master`
Canonical Mondelēz SKU catalog used for voice search, pricing, and order validation.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `sku_id` | `varchar(32)` | **PK**, `NOT NULL` | Referenced by `trade_schemes`, `order_items`, `store_recommendations`, `recommendation_logs`. |
| `sku_name` | `text` | **UNIQUE**, `NOT NULL` | Canonical product name read aloud and searched by `main.py`. |
| `category` | `text` | `NOT NULL` | Product category. |
| `brand` | `text` | `NOT NULL` | Indexed via partial B-tree (`idx_product_master_brand` where `is_active = true`). |
| `variant` | `text` | `NOT NULL` | Flavor/variant descriptor. |
| `pack_size` | `text` | `NOT NULL` | Pack weight or size label. |
| `mrp_inr` | `numeric(8,2)` | `NOT NULL`, `CHECK (mrp_inr > 0)` | Unit MRP in INR. Case MRP = `mrp_inr * units_per_case`. |
| `order_unit` | `text` | `NOT NULL` | e.g., `Case`, `Box`, `Jar`. |
| `units_per_case` | `integer` | `NOT NULL`, `CHECK (units_per_case > 0)` | Retail units per orderable unit. |
| `vernacular_aliases` | `text[]` | `NOT NULL`, `DEFAULT '{}'` | Hinglish/local aliases for search enrichment. |
| `search_text` | `text` | `NOT NULL` | Indexed with **GIN `gin_trgm_ops`** (`idx_product_master_search_trgm`). |
| `is_active` | `boolean` | `NOT NULL`, `DEFAULT true` | Checked in `/api/health`. *(Note: `search_catalog` and `confirm_order` do not currently filter on `is_active`.)* |
| `created_at` | `timestamptz` | `NOT NULL`, `DEFAULT now()` | Row creation timestamp. |

> **Search Optimization Note:** The `pg_trgm` GIN index (`idx_product_master_search_trgm`) is built on `search_text`, whereas `/api/tools/search-catalog` currently matches against `sku_name`.

---

### 2. `trade_schemes`
Active promotional schemes and quantity slabs. Acts as the deterministic anti-hallucination guardrail.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `scheme_id` | `varchar(64)` | **PK**, `NOT NULL` | Referenced by `order_items.applied_scheme_id`. |
| `sku_id` | `varchar(64)` | **FK** -> `product_master(sku_id)`, `NOT NULL` | Target SKU. |
| `store_id` | `varchar(32)` | Nullable | `NULL` = applies to all stores; non-null = restricted to that specific `store_id`. |
| `min_qty` | `integer` | `NOT NULL`, `CHECK (min_qty > 0)` | Minimum order quantity required (`quantity >= min_qty`). |
| `benefit_text` | `text` | `NOT NULL` | Human-readable scheme benefit read aloud by the agent. |
| `valid_from` | `date` | `NOT NULL` | Inclusive start date. |
| `valid_to` | `date` | `NOT NULL`, `CHECK (valid_to >= valid_from)` | Inclusive end date. |
| `is_active` | `boolean` | `NOT NULL`, `DEFAULT true` | Must be `true` to be eligible. |

**Indexes:** `idx_trade_schemes_sku_active` B-tree on `(sku_id, is_active, valid_from, valid_to)`.

---

### 3. `orders`
Order header table. Enforces session-level idempotency.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `order_id` | `uuid` | **PK**, `NOT NULL`, `DEFAULT gen_random_uuid()` | Cast to `::text` in queries; first 8 chars uppercased = `short_ref`. |
| `session_id` | `text` | **UNIQUE**, `NOT NULL` | Frontend `crypto.randomUUID()` per call. Prevents duplicate orders on retries. |
| `status` | `text` | `NOT NULL`, `DEFAULT 'CONFIRMED'` | Order status. |
| `created_at` | `timestamptz` | `NOT NULL`, `DEFAULT now()` | Used for Ops Dashboard sorting. |

> **Schema Invariant:** `orders` does **not** have a `store_id` column. Do not select or insert `store_id` on this table unless a migration is explicitly run.

---

### 4. `order_items`
Line items belonging to an order.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `item_id` | `bigint` | **PK**, `NOT NULL`, sequence `order_items_item_id_seq` | Auto-incrementing line item ID. |
| `order_id` | `uuid` | **FK** -> `orders(order_id) ON DELETE CASCADE`, `NOT NULL` | Parent order. |
| `sku_id` | `varchar(32)` | **FK** -> `product_master(sku_id)`, `NOT NULL` | Ordered SKU. |
| `sku_name` | `text` | `NOT NULL` | Denormalized snapshot from `product_master` at order time. |
| `quantity` | `integer` | `NOT NULL`, `CHECK (quantity > 0)` | Quantity in `order_unit`s. |
| `applied_scheme_id` | `varchar(64)` | **FK** -> `trade_schemes(scheme_id)`, Nullable | Deterministically validated before insert. |

---

### 5. `store_recommendations`
Pre-computed, ranked new SKU recommendations per kirana store for `RECOMMENDATION` mode.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `recommendation_id` | `uuid` | **PK**, `NOT NULL`, `DEFAULT gen_random_uuid()` | Unique recommendation row ID. |
| `store_id` | `varchar(32)` | `NOT NULL` | e.g., `STR-101`, `STR-102`, `STR-103`. Part of **UNIQUE `(store_id, sku_id)`**. |
| `store_name` | `varchar(120)` | `NOT NULL` | Display name of the kirana store. |
| `sku_id` | `varchar(64)` | **FK** -> `product_master(sku_id)`, `NOT NULL` | Part of **UNIQUE `(store_id, sku_id)`**. |
| `priority_rank` | `smallint` | `NOT NULL`, `CHECK (priority_rank BETWEEN 1 AND 3)` | Ascending pitch order (`1` = top pitch). |
| `recommendation_reason` | `text` | `NOT NULL` | Tailored pitch rationale spoken by the agent. |
| `is_active` | `boolean` | `NOT NULL`, `DEFAULT true` | Filtered by `is_active = TRUE`. |
| `created_at` | `timestamptz` | `NOT NULL`, `DEFAULT now()` | Row creation timestamp. |

**Indexes:** `idx_store_recs_store_rank` partial B-tree on `(store_id, priority_rank)` where `is_active = true`.

---

### 6. `recommendation_logs`
Tracks shopkeeper acceptance/rejection of pitched SKUs and structured rejection reasons.

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `log_id` | `uuid` | **PK**, `NOT NULL`, `DEFAULT gen_random_uuid()` | Cast to `::text` in queries. |
| `session_id` | `varchar(64)` | `NOT NULL` | Part of **UNIQUE `(session_id, sku_id)`** (used by `ON CONFLICT DO UPDATE`). |
| `store_id` | `varchar(32)` | `NOT NULL` | Store identifier. |
| `sku_id` | `varchar(64)` | **FK** -> `product_master(sku_id)`, `NOT NULL` | Part of **UNIQUE `(session_id, sku_id)`**. |
| `was_accepted` | `boolean` | `NOT NULL` | `true` if accepted; `false` if declined. |
| `conversation_synopsis` | `text` | `NOT NULL` | Brief LLM-generated summary of the pitch outcome. |
| `rejection_reason_code` | `varchar(40)` | Nullable, `CHECK` enum | Required by API when `was_accepted = false`. Allowed: `LOW_LOCAL_DEMAND`, `HIGH_STOCK_ON_HAND`, `LOW_RETAILER_MARGIN`, `PRICE_POINT_MISMATCH`, `CREDIT_LIMIT_CONCERN`, `OTHER`. |
| `rejection_details` | `text` | Nullable | Optional free-text context when declined. |
| `created_at` | `timestamptz` | `NOT NULL`, `DEFAULT now()` | Row creation timestamp. |

**Indexes:** `idx_rec_logs_session` B-tree on `(session_id)`.

---

### 7. `human_escalations`
Callback queue for issues outside the AI agent's authority (credit/udhaar, scheme disputes, damaged stock, unlisted items).

| Column | Type | Constraints / Defaults | Notes |
| :--- | :--- | :--- | :--- |
| `escalation_id` | `uuid` | **PK**, `NOT NULL`, `DEFAULT gen_random_uuid()` | Cast to `::text`; first 8 chars uppercased = `short_ref`. |
| `session_id` | `varchar(64)` | `NOT NULL` | Call session ID. |
| `store_id` | `varchar(32)` | Nullable | Store identifier. |
| `escalation_category` | `varchar(40)` | `NOT NULL`, `CHECK` enum | Allowed: `SCHEME_DISPUTE`, `CREDIT_OR_BILLING`, `DAMAGED_OR_MISSING_STOCK`, `UNLISTED_PRODUCT_INQUIRY`, `AGENT_UNCERTAINTY`, `OTHER`. |
| `assigned_team` | `varchar(40)` | `NOT NULL`, `CHECK` enum | Allowed: `SALES_SUPERVISOR`, `CREDIT_DESK`, `DELIVERY_OPS`, `DISTRIBUTOR_SUPPORT`. |
| `topic_summary` | `text` | `NOT NULL` | Concise summary of the escalation. |
| `shopkeeper_utterance` | `text` | Nullable | Relevant verbatim quote from the shopkeeper. |
| `status` | `varchar(24)` | `NOT NULL`, `DEFAULT 'CALLBACK_SCHEDULED'`, `CHECK` enum | Allowed: `CALLBACK_SCHEDULED`, `IN_PROGRESS`, `RESOLVED`. |
| `created_at` | `timestamptz` | `NOT NULL`, `DEFAULT now()` | Row creation timestamp. |

**Indexes:** `idx_escalations_session` B-tree on `(session_id)`.