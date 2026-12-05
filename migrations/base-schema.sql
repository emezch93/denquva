-- Denquva base schema (core tables) for a NEW D1 database and for the tests.
-- Rebuilt from the columns the Worker reads and writes. The production
-- database was created earlier and is the source of truth: do NOT run this
-- against it. For a new database run, in order: this file, pos.sql (below in
-- this folder's README), 20261017_delivery.sql, then the hardware-pos files.
-- The x_* tables are created by the Worker itself the first time it needs them.
CREATE TABLE IF NOT EXISTS shops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  subscription_status TEXT NOT NULL DEFAULT 'trial',
  trial_ends_at TEXT,
  security_question TEXT,
  security_answer_hash TEXT,
  security_answer_salt TEXT,
  terms_accepted_at TEXT,
  terms_version TEXT,
  owner_shop_id INTEGER,
  last_active_at TEXT,
  lapsed_at TEXT,
  paystack_customer_code TEXT,
  paystack_subscription_code TEXT,
  paystack_email_token TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS business_settings (
  shop_id INTEGER PRIMARY KEY,
  business_name TEXT,
  business_description TEXT,
  currency_symbol TEXT DEFAULT '₦',
  currency_code TEXT DEFAULT 'NGN',
  default_low_stock_threshold INTEGER DEFAULT 5,
  logo_url TEXT
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  category TEXT,
  sku TEXT,
  selling_price REAL NOT NULL DEFAULT 0,
  cost_price REAL NOT NULL DEFAULT 0,
  quantity REAL NOT NULL DEFAULT 0,
  reserved_quantity REAL NOT NULL DEFAULT 0,
  low_stock_threshold INTEGER DEFAULT 5,
  image_url TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_products_shop ON products(shop_id);
CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  product_id INTEGER,
  product_name TEXT,
  quantity REAL NOT NULL,
  unit_price REAL NOT NULL,
  unit_cost REAL NOT NULL DEFAULT 0,
  total_amount REAL NOT NULL,
  estimated_profit REAL NOT NULL DEFAULT 0,
  sold_at TEXT DEFAULT (datetime('now')),
  delivery_order_id TEXT,
  terminal_id TEXT,
  subtotal_amount REAL,
  discount_amount REAL,
  payment_method TEXT
);
CREATE INDEX IF NOT EXISTS idx_sales_shop ON sales(shop_id);
CREATE TABLE IF NOT EXISTS sale_reversals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  sale_id INTEGER,
  product_id INTEGER,
  product_name TEXT,
  quantity REAL,
  unit_price REAL,
  unit_cost REAL,
  total_amount REAL,
  estimated_profit REAL,
  sold_at TEXT,
  restocked INTEGER DEFAULT 1,
  reason TEXT,
  subtotal_amount REAL,
  discount_amount REAL,
  terminal_id TEXT,
  payment_method TEXT,
  reversed_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  change_type TEXT,
  quantity_change REAL,
  resulting_quantity REAL,
  cost_per_unit REAL,
  supplier TEXT,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS stock_movements_archive (
  id INTEGER,
  shop_id INTEGER,
  product_id INTEGER,
  change_type TEXT,
  quantity_change REAL,
  resulting_quantity REAL,
  cost_per_unit REAL,
  supplier TEXT,
  note TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS credit_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  customer_name TEXT NOT NULL,
  discount REAL DEFAULT 0,
  total_price REAL NOT NULL,
  outstanding_amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  purchase_date TEXT DEFAULT (datetime('now')),
  paid_at TEXT
);
CREATE TABLE IF NOT EXISTS credit_sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  credit_sale_id INTEGER NOT NULL,
  product_id INTEGER,
  product_name TEXT,
  quantity REAL NOT NULL,
  unit_price REAL NOT NULL,
  line_total REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  creditor_name TEXT NOT NULL,
  note TEXT,
  total_amount REAL NOT NULL,
  amount_paid REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'owing',
  debt_date TEXT,
  due_date TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS debt_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  debt_id INTEGER NOT NULL,
  shop_id INTEGER NOT NULL,
  amount REAL NOT NULL,
  note TEXT,
  paid_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS business_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  document_type TEXT,
  vendor TEXT,
  amount REAL,
  document_date TEXT,
  summary TEXT,
  label TEXT,
  direction TEXT,
  line_items TEXT,
  uploaded_at TEXT DEFAULT (datetime('now')),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS pos_integrations (
  shop_id INTEGER PRIMARY KEY,
  provider TEXT DEFAULT 'none',
  webhook_token TEXT,
  config TEXT,
  terminals TEXT,
  mp_api_key TEXT DEFAULT '',
  mp_base TEXT DEFAULT '',
  opay_head_id TEXT DEFAULT '',
  opay_branch_id TEXT DEFAULT '',
  opay_client_key TEXT DEFAULT '',
  opay_sub_scene TEXT DEFAULT '',
  opay_private_key TEXT DEFAULT '',
  opay_public_key TEXT DEFAULT '',
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS pending_sales (
  id TEXT PRIMARY KEY,
  shop_id INTEGER NOT NULL,
  method TEXT,
  total_kobo INTEGER,
  items TEXT,
  status TEXT,
  terminal_serial TEXT,
  provider TEXT,
  provider_ref TEXT,
  attempts INTEGER DEFAULT 0,
  push_note TEXT,
  source TEXT,
  created_at INTEGER,
  expires_at INTEGER,
  last_check INTEGER,
  device_terminal_id TEXT,
  discount_kobo INTEGER DEFAULT 0,
  discount_percent REAL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS payment_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  shop_id INTEGER NOT NULL,
  kind TEXT,
  summary TEXT,
  detail TEXT,
  created_at INTEGER
);
