-- Koncept Print PostgreSQL Relational + Hybrid Schema
-- Idempotent: safe to run on every server boot.

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  is_system BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS permissions (
  id TEXT PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  module TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS role_permissions (
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_id TEXT NOT NULL REFERENCES permissions(id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  login_id TEXT,
  phone TEXT DEFAULT '',
  account_type TEXT NOT NULL DEFAULT 'personal',
  company TEXT DEFAULT '',
  gstin TEXT DEFAULT '',
  role_id TEXT REFERENCES roles(id) ON DELETE SET NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  credit_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  credit_days INT NOT NULL DEFAULT 30,
  password_hash TEXT NOT NULL,
  last_login_at TIMESTAMPTZ,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  role_id TEXT NOT NULL REFERENCES roles(id) ON DELETE RESTRICT DEFAULT 'owner',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  password_hash TEXT NOT NULL,
  last_login_at TIMESTAMPTZ,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS categories (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  category_id TEXT REFERENCES categories(id) ON DELETE SET NULL,
  sku TEXT DEFAULT '',
  track_stock BOOLEAN NOT NULL DEFAULT TRUE,
  stock INT NOT NULL DEFAULT 0,
  low_stock INT NOT NULL DEFAULT 100,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  featured BOOLEAN NOT NULL DEFAULT FALSE,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT NOT NULL,
  invoice_no TEXT DEFAULT '',
  idempotency_key TEXT,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  customer_email TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'placed',
  payment_status TEXT NOT NULL DEFAULT 'pending',
  total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  source TEXT DEFAULT 'web',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS payments (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'payment',
  status TEXT NOT NULL DEFAULT 'pending',
  amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  txn_id TEXT,
  idempotency_key TEXT,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stock_moves (
  id TEXT PRIMARY KEY,
  product_id TEXT,
  ref TEXT DEFAULT '',
  move_type TEXT DEFAULT '',
  delta INT NOT NULL DEFAULT 0,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  request_hash TEXT NOT NULL DEFAULT '',
  status_code INT NOT NULL DEFAULT 200,
  response_body JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS error_logs (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  level TEXT NOT NULL DEFAULT 'error',
  method TEXT DEFAULT '',
  path TEXT DEFAULT '',
  status_code INT DEFAULT 500,
  message TEXT NOT NULL,
  stack TEXT DEFAULT '',
  request_id TEXT DEFAULT '',
  user_id TEXT DEFAULT '',
  ip TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor_id TEXT DEFAULT '',
  actor_name TEXT DEFAULT '',
  action TEXT NOT NULL,
  entity TEXT DEFAULT '',
  entity_id TEXT DEFAULT '',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS collections (
  col_name TEXT NOT NULL,
  id TEXT NOT NULL,
  slug TEXT DEFAULT '',
  status TEXT DEFAULT '',
  owner_id TEXT DEFAULT '',
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (col_name, id)
);

CREATE TABLE IF NOT EXISTS outbox_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  aggregate_id TEXT DEFAULT '',
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  correlation_id TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at TIMESTAMPTZ
);

-- Indexes for fast lookups & minimal DB CPU/IO bill
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_login_id ON users (LOWER(login_id)) WHERE login_id IS NOT NULL AND login_id <> '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_admins_email ON admins (LOWER(email));
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_slug ON categories (slug);
CREATE UNIQUE INDEX IF NOT EXISTS idx_products_slug ON products (slug);
CREATE INDEX IF NOT EXISTS idx_products_category ON products (category_id, active);
CREATE INDEX IF NOT EXISTS idx_products_cat_created_id ON products (category_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_products_active_created_id ON products (active, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_products_featured ON products (featured, active);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_number ON orders (order_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idem ON orders (idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> '';
CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status_created ON orders (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_payment_status_created ON orders (payment_status, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_email ON orders (LOWER(customer_email));
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_txn ON payments (txn_id) WHERE txn_id IS NOT NULL AND txn_id <> '';
CREATE INDEX IF NOT EXISTS idx_stock_moves_product ON stock_moves (product_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_keys (expires_at);
CREATE INDEX IF NOT EXISTS idx_error_logs_created ON error_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_collections_name_created ON collections (col_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_collections_name_slug ON collections (col_name, slug) WHERE slug <> '';
CREATE INDEX IF NOT EXISTS idx_collections_name_status ON collections (col_name, status) WHERE status <> '';
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, next_attempt_at, created_at) WHERE status IN ('pending', 'failed');

-- Seed Koncept Print RBAC Roles & Granular Permissions
INSERT INTO roles (id, name, description) VALUES
  ('owner', 'Owner', 'Full system access including billing, staff, and security settings'),
  ('manager', 'Manager', 'Operations, storefront, catalogue, orders, quotes, and reporting'),
  ('sales', 'Sales', 'Quotes, proposal board links, CRM leads, WhatsApp desk, and orders'),
  ('production', 'Production', 'Mockup proofs, print queue, purchase orders, and inventory'),
  ('dispatch', 'Dispatch', 'Packing, dispatches, tracking numbers, and sample pickups'),
  ('viewer', 'Viewer', 'Read-only access to dashboards, analytics, and reports')
ON CONFLICT (id) DO NOTHING;

INSERT INTO permissions (id, key, description, module) VALUES
  ('perm_view_dashboard', 'view_dashboard', 'View dashboard overview', 'analytics'),
  ('perm_view_analytics', 'view_analytics', 'View sales and conversion analytics', 'analytics'),
  ('perm_view_reports', 'view_reports', 'View stock ledger and activity reports', 'reports'),
  ('perm_view_audit', 'view_audit', 'View audit and error logs', 'security'),
  ('perm_create_order', 'create_order', 'Create manual or showcase orders', 'orders'),
  ('perm_manage_orders', 'manage_orders', 'Update order statuses and dispatch details', 'orders'),
  ('perm_view_billing', 'view_billing', 'View invoices and payment ledger', 'billing'),
  ('perm_record_payment', 'record_payment', 'Record manual payments and reconcile transactions', 'billing'),
  ('perm_refund_payment', 'refund_payment', 'Issue customer refunds', 'billing'),
  ('perm_manage_quotes', 'manage_quotes', 'Create and manage bulk quotes and RFQs', 'quotes'),
  ('perm_manage_leads', 'manage_leads', 'Manage CRM leads pipeline and follow-ups', 'crm'),
  ('perm_manage_showcases', 'manage_showcases', 'Create and share client proposal boards', 'showcases'),
  ('perm_manage_customers', 'manage_customers', 'View and update customer/reseller profiles', 'crm'),
  ('perm_manage_catalogue', 'manage_catalogue', 'Manage products, categories, coupons and gift boxes', 'catalogue'),
  ('perm_manage_inventory', 'manage_inventory', 'Adjust inventory stock and sample loans', 'inventory'),
  ('perm_manage_suppliers', 'manage_suppliers', 'Manage supplier directory', 'procurement'),
  ('perm_manage_po', 'manage_po', 'Create and receive purchase orders', 'procurement'),
  ('perm_manage_storefront', 'manage_storefront', 'Manage storefront hero and CMS pages', 'cms'),
  ('perm_manage_settings', 'manage_settings', 'Modify store, tax, and channel settings', 'settings'),
  ('perm_manage_whatsapp', 'manage_whatsapp', 'Use WhatsApp Cloud API inbox and campaigns', 'whatsapp'),
  ('perm_manage_staff', 'manage_staff', 'Create, edit and deactivate staff accounts', 'rbac'),
  ('perm_delete_user', 'delete_user', 'Delete staff or customer accounts', 'rbac')
ON CONFLICT (id) DO NOTHING;

-- Owner gets every permission
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'owner', id FROM permissions ON CONFLICT DO NOTHING;

-- Manager gets everything except deleting users or managing staff owners
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'manager', id FROM permissions WHERE key NOT IN ('manage_staff', 'delete_user') ON CONFLICT DO NOTHING;

-- Sales permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'sales', id FROM permissions WHERE key IN (
  'view_dashboard', 'view_billing', 'create_order', 'manage_orders', 'manage_quotes',
  'manage_leads', 'manage_showcases', 'manage_customers', 'manage_whatsapp'
) ON CONFLICT DO NOTHING;

-- Production permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'production', id FROM permissions WHERE key IN (
  'view_dashboard', 'manage_orders', 'manage_quotes', 'manage_catalogue', 'manage_inventory', 'manage_suppliers', 'manage_po'
) ON CONFLICT DO NOTHING;

-- Dispatch permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'dispatch', id FROM permissions WHERE key IN (
  'view_dashboard', 'manage_orders', 'manage_inventory', 'view_reports'
) ON CONFLICT DO NOTHING;

-- Viewer permissions
INSERT INTO role_permissions (role_id, permission_id)
SELECT 'viewer', id FROM permissions WHERE key IN (
  'view_dashboard', 'view_analytics', 'view_reports', 'view_billing'
) ON CONFLICT DO NOTHING;
