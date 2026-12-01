const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'orders.db');
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS customers (
  id TEXT PRIMARY KEY,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  last_seen_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  order_number TEXT UNIQUE NOT NULL,      -- YYYYMMDD + running 5 digits, e.g. 2026090600001
  customer_id TEXT NOT NULL REFERENCES customers(id),
  store_id TEXT NOT NULL,
  store_name TEXT NOT NULL,
  total REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | slip_uploaded | paid | picked_up | cancelled
  note TEXT DEFAULT '',
  slip_path TEXT DEFAULT '',
  slip_hash TEXT DEFAULT '',
  slip_ref TEXT DEFAULT '',
  slip_amount REAL,
  slip_reason TEXT DEFAULT '',
  slip_verified INTEGER DEFAULT 0,        -- 1 = SlipOK passed, 0 = manual / not verified
  created_at TEXT DEFAULT (datetime('now','localtime')),
  paid_at TEXT,
  picked_up_at TEXT,
  cancelled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_store ON orders(store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  drink_id TEXT DEFAULT '',
  drink_name TEXT DEFAULT '',
  dessert_id TEXT DEFAULT '',
  dessert_name TEXT DEFAULT '',
  quantity INTEGER NOT NULL,
  unit_price REAL NOT NULL,
  line_total REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS order_counters (
  day TEXT PRIMARY KEY,                   -- YYYYMMDD
  seq INTEGER NOT NULL DEFAULT 0
);

-- Back-office accounts. role: it_admin (everything) | admin (marketing, view orders) | finance (approve slips)
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('it_admin', 'admin', 'finance')),
  display_name TEXT DEFAULT '',
  department TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);

-- A campaign is what the customer site sells. Exactly one is active at a time.
CREATE TABLE IF NOT EXISTS campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 0,
  stock_total INTEGER,                    -- NULL = unlimited
  stock_drink INTEGER,
  stock_dessert INTEGER,
  promo_from INTEGER NOT NULL DEFAULT 2026090001,
  promo_to INTEGER NOT NULL DEFAULT 2026092000,
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
`);

// orders.phone: เบอร์ติดต่อของผู้รับขนม (กรอกที่หน้า Cart)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'phone'").get()) db.exec("ALTER TABLE orders ADD COLUMN phone TEXT DEFAULT ''");
// orders.email: อีเมลผู้สั่ง (กรอกที่หน้า Order Summary; ใช้ส่งอีเมลยืนยัน + รหัสโปรโมชัน)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'email'").get()) db.exec("ALTER TABLE orders ADD COLUMN email TEXT DEFAULT ''");

// orders.pickup_date: วันที่รับของที่ลูกค้าเลือก (YYYY-MM-DD จากรายการ pickup_dates ของแคมเปญ)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'pickup_date'").get()) db.exec("ALTER TABLE orders ADD COLUMN pickup_date TEXT DEFAULT ''");
// orders.pickup_time: ช่วงเวลารับของที่ลูกค้าเลือก (ข้อความจากรายการ pickup_times ของแคมเปญ เช่น 13:00-15:00 น.)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'pickup_time'").get()) db.exec("ALTER TABLE orders ADD COLUMN pickup_time TEXT DEFAULT ''");
// orders.order_day: วันที่สั่ง (YYYY-MM-DD เวลาไทย) ใช้นับโควตาออเดอร์ต่อวัน
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'order_day'").get()) { db.exec("ALTER TABLE orders ADD COLUMN order_day TEXT DEFAULT ''"); db.exec("UPDATE orders SET order_day = substr(created_at, 1, 10) WHERE order_day = '' OR order_day IS NULL"); }
// orders.pdpa_accepted_at: เวลาที่ลูกค้ากดยอมรับ PDPA (คัดลอกจากบัญชีลูกค้าตอนสั่งซื้อ เป็นหลักฐานความยินยอม)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'pdpa_accepted_at'").get()) db.exec("ALTER TABLE orders ADD COLUMN pdpa_accepted_at TEXT DEFAULT ''");

// customers: Google account (migration for databases created before Google login) + pdpa_accepted_at (เวลาที่กดยอมรับ PDPA)
for (const [col, ddl] of [['google_sub', 'TEXT'], ['email', 'TEXT'], ['name', 'TEXT'], ['picture', 'TEXT'], ['last_login_at', 'TEXT'], ['pdpa_accepted_at', 'TEXT']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('customers') WHERE name = ?").get(col)) db.exec(`ALTER TABLE customers ADD COLUMN ${col} ${ddl}`);
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_google ON customers(google_sub) WHERE google_sub IS NOT NULL');
// ลูกค้าคนหนึ่งผูกกับแคมเปญที่เคยล็อกอิน/สั่งซื้อ (เช่น /jianchaxnavori/) ใช้แยกรายชื่อลูกค้าตามแคมเปญในหลังบ้าน
// meta: one-off migration flags
db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
// จองคิว: กด Confirm → รอชำระเงิน = หักโควตา/สต๊อกทันที (หมดอายุอัตโนมัติ HOLD_MINUTES; ถูกใช้เมื่อส่งสลิป)
db.exec(`CREATE TABLE IF NOT EXISTS holds (
  id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, campaign_id TEXT NOT NULL, order_day TEXT NOT NULL,
  sets INTEGER NOT NULL DEFAULT 0, drink INTEGER NOT NULL DEFAULT 0, dessert INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now','localtime')), expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_holds_day ON holds(campaign_id, order_day, expires_at);
CREATE INDEX IF NOT EXISTS idx_holds_customer ON holds(customer_id, campaign_id);`);
// สมาชิกจากหน้าแรกแบบ Membership (ฟอร์ม ชื่อ/นามสกุล/เบอร์/เวลา/สาขา) — 1 เบอร์ต่อ 1 แคมเปญ (ส่งซ้ำ = อัปเดตข้อมูลเดิม)
db.exec(`CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  campaign_id TEXT NOT NULL,
  customer_id TEXT,
  first_name TEXT NOT NULL DEFAULT '', last_name TEXT NOT NULL DEFAULT '', phone TEXT NOT NULL,
  pickup_time TEXT DEFAULT '', store_id TEXT DEFAULT '', store_name TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime')),
  updated_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_members_phone ON members(campaign_id, phone);
CREATE INDEX IF NOT EXISTS idx_members_created ON members(campaign_id, created_at DESC);`);
// รายชื่อสมาชิก ELITE (อัปโหลดจากหลังบ้าน → Customer → ELITE list; อัปโหลดใหม่ = แทนที่ทั้งหมด) ใช้ตรวจเบอร์ที่หน้าสมัครสมาชิก
db.exec(`CREATE TABLE IF NOT EXISTS member_list (
  phone TEXT PRIMARY KEY, name TEXT DEFAULT '', tier TEXT DEFAULT '', email TEXT DEFAULT '', data_json TEXT DEFAULT '{}',
  imported_at TEXT DEFAULT (datetime('now','localtime'))
)`);
if (!db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name = 'pickup_code'").get()) db.exec("ALTER TABLE members ADD COLUMN pickup_code TEXT; ALTER TABLE members ADD COLUMN mail_status TEXT DEFAULT ''; ALTER TABLE members ADD COLUMN mail_at TEXT DEFAULT ''; CREATE UNIQUE INDEX IF NOT EXISTS idx_members_code ON members(pickup_code) WHERE pickup_code IS NOT NULL");   // รหัสรับของ + สถานะอีเมล
if (!db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name = 'date_changes'").get()) db.exec("ALTER TABLE members ADD COLUMN date_changes INTEGER DEFAULT 0; ALTER TABLE members ADD COLUMN first_pickup_date TEXT DEFAULT ''");   // เปลี่ยนวันที่รับของได้ 1 ครั้ง
if (!db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name = 'pickup_date'").get()) db.exec("ALTER TABLE members ADD COLUMN pickup_date TEXT DEFAULT ''");   // วันที่รับของ (YYYY-MM-DD)
if (!db.prepare("SELECT 1 FROM pragma_table_info('members') WHERE name = 'email'").get()) db.exec("ALTER TABLE members ADD COLUMN email TEXT DEFAULT ''");   // อีเมลสมาชิก (เติมจากรายชื่อ ELITE ได้)
db.exec(`CREATE TABLE IF NOT EXISTS customer_campaigns (
  customer_id TEXT NOT NULL REFERENCES customers(id),
  campaign_id TEXT NOT NULL,
  first_seen_at TEXT DEFAULT (datetime('now','localtime')),
  last_seen_at TEXT DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (customer_id, campaign_id)
)`);

// ออเดอร์เดิมที่สั่งไว้ก่อนมี Google login (ไม่ผูกกับบัญชี Google) → ย้ายไปอยู่กับบัญชีเจ้าของ (LEGACY_ORDERS_OWNER, ค่าเริ่มต้น whenwendy.yake@gmail.com)
// ทำครั้งเดียว: สร้างแถวลูกค้าแบบรอยืนยัน (email ตั้งไว้, google_sub ว่าง) แล้วเมื่อเจ้าของล็อกอินด้วย Google อีเมลนี้ server.js จะผูกบัญชีให้อัตโนมัติ
const LEGACY_ORDERS_OWNER = (process.env.LEGACY_ORDERS_OWNER || 'whenwendy.yake@gmail.com').trim().toLowerCase();
if (LEGACY_ORDERS_OWNER && !db.prepare("SELECT 1 FROM meta WHERE key = 'legacy_orders_owner'").get()) {
  db.transaction(() => {
    let owner = db.prepare('SELECT id FROM customers WHERE lower(email) = ? ORDER BY google_sub IS NULL LIMIT 1').get(LEGACY_ORDERS_OWNER);
    const orphan = db.prepare('SELECT COUNT(*) AS n FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE google_sub IS NULL) OR customer_id NOT IN (SELECT id FROM customers)').get().n;
    if (orphan > 0) {
      if (!owner) { owner = { id: require('crypto').randomUUID() }; db.prepare('INSERT INTO customers(id, email, name) VALUES (?, ?, ?)').run(owner.id, LEGACY_ORDERS_OWNER, LEGACY_ORDERS_OWNER.split('@')[0]); }
      db.prepare('UPDATE orders SET customer_id = ? WHERE customer_id IN (SELECT id FROM customers WHERE google_sub IS NULL AND id <> ?) OR customer_id NOT IN (SELECT id FROM customers)').run(owner.id, owner.id);
      for (const r of db.prepare('SELECT DISTINCT campaign_id FROM orders WHERE customer_id = ? AND campaign_id IS NOT NULL').all(owner.id)) db.prepare('INSERT OR IGNORE INTO customer_campaigns(customer_id, campaign_id) VALUES (?, ?)').run(owner.id, r.campaign_id);
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('legacy_orders_owner', ?)").run(LEGACY_ORDERS_OWNER);
  })();
}

// order_lines: Match Set columns (migration for databases created before sets existed)
for (const [col, ddl] of [['set_id', "TEXT DEFAULT ''"], ['set_label', "TEXT DEFAULT ''"], ['set_name', "TEXT DEFAULT ''"], ['items_json', "TEXT DEFAULT ''"], ['pieces', 'INTEGER'], ['drink_pieces', 'INTEGER'], ['dessert_pieces', 'INTEGER']]) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('order_lines') WHERE name = ?").get(col)) db.exec(`ALTER TABLE order_lines ADD COLUMN ${col} ${ddl}`);
}
db.exec("UPDATE order_lines SET pieces = (drink_id <> '') + (dessert_id <> ''), drink_pieces = (drink_id <> ''), dessert_pieces = (dessert_id <> '') WHERE pieces IS NULL");

// อีเมลที่ระบบส่งถึงลูกค้า (เช่น ยืนยันการอนุมัติคำสั่งซื้อ) เก็บผลไว้ให้หลังบ้านดู
db.exec(`CREATE TABLE IF NOT EXISTS mail_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT,
  kind TEXT NOT NULL,                     -- approved
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  status TEXT NOT NULL,                   -- sent | logged | failed
  error TEXT DEFAULT '',
  created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_mail_log_order ON mail_log(order_id, id DESC);`);

// campaigns.slug: the campaign's own customer URL (order.jianchatea.com/<slug>/), letters+digits from the name, e.g. jianchaxnavori
if (!db.prepare("SELECT 1 FROM pragma_table_info('campaigns') WHERE name = 'slug'").get()) {
  db.exec('ALTER TABLE campaigns ADD COLUMN slug TEXT');
  db.exec("UPDATE campaigns SET slug = lower(replace(id, '-', '')) WHERE slug IS NULL OR slug = ''");
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_campaigns_slug ON campaigns(slug)');
// campaigns.orders_open: 0 = the campaign page is visible but no longer takes orders
if (!db.prepare("SELECT 1 FROM pragma_table_info('campaigns') WHERE name = 'orders_open'").get()) {
  db.exec('ALTER TABLE campaigns ADD COLUMN orders_open INTEGER NOT NULL DEFAULT 1');
}

// campaigns.design_json: what the customer homepage shows for this campaign (promote images + Match Sets), edited on the IT-Admin Design page
// campaigns.promo_prefix: คำนำหน้ารหัสโปรโมชัน POS (เช่น NVR26 → NVR260001..NVR262000)
if (!db.prepare("SELECT 1 FROM pragma_table_info('campaigns') WHERE name = 'promo_prefix'").get()) db.exec("ALTER TABLE campaigns ADD COLUMN promo_prefix TEXT DEFAULT ''");
if (!db.prepare("SELECT 1 FROM pragma_table_info('campaigns') WHERE name = 'design_json'").get()) {
  db.exec('ALTER TABLE campaigns ADD COLUMN design_json TEXT');
}

// orders.campaign_id (migration for databases created before campaigns existed)
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'campaign_id'").get()) {
  db.exec('ALTER TABLE orders ADD COLUMN campaign_id TEXT');
}
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_campaign ON orders(campaign_id, created_at DESC)');
db.exec('CREATE INDEX IF NOT EXISTS idx_orders_day ON orders(campaign_id, order_day)');  // นับโควตาออเดอร์ต่อวัน

// promo_code: 10-digit POS promotion code handed to the customer once the order is paid
if (!db.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'promo_code'").get()) {
  db.exec('ALTER TABLE orders ADD COLUMN promo_code TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_promo_code ON orders(promo_code) WHERE promo_code IS NOT NULL');

const ROLES = ['it_admin', 'admin', 'finance'];
const hashPassword = (p) => bcrypt.hashSync(String(p), 10);
const checkPassword = (p, hash) => { try { return bcrypt.compareSync(String(p), hash); } catch (e) { return false; } };

/** First-run seed: the three back-office accounts and the first campaign. */
function seedDefaults({ campaign } = {}) {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) {
    const ins = db.prepare('INSERT INTO users(id, username, password_hash, role, display_name, department) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run(crypto.randomUUID(), 'it-admin', hashPassword('jiancha2026'), 'it_admin', 'IT - Admin', 'IT');
    ins.run(crypto.randomUUID(), 'admin', hashPassword('marketing'), 'admin', 'Admin', 'Marketing');
    ins.run(crypto.randomUUID(), 'finance', hashPassword('jiancha'), 'finance', 'Finance', 'Finance');
  }
  if (db.prepare('SELECT COUNT(*) AS n FROM campaigns').get().n === 0) {
    const c = campaign || {};
    db.prepare('INSERT INTO campaigns(id, slug, name, active, stock_total, stock_drink, stock_dessert, promo_from, promo_to, promo_prefix) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)')
      .run(c.id || 'jiancha-x-navori', c.slug || 'jianchaxnavori', c.name || 'JIANCHA x NAVORI', c.stock_total ?? 1000, c.stock_drink ?? null, c.stock_dessert ?? null, c.promo_from || 2026090001, c.promo_to || 2026092000, c.promo_prefix || '');
  }
  // แคมเปญแรกที่ยังใช้ช่วงรหัสเริ่มต้นเดิม (2026090001–2026092000) และยังไม่เคยออกรหัส → เปลี่ยนเป็นช่วงของแม่แบบ (NVR260001–NVR262000) ครั้งเดียว
  if (campaign && campaign.promo_prefix && !db.prepare("SELECT 1 FROM meta WHERE key = 'promo_range_v2'").get()) {
    db.prepare("UPDATE campaigns SET promo_prefix = ?, promo_from = ?, promo_to = ? WHERE id = 'jiancha-x-navori' AND promo_prefix = '' AND promo_from = 2026090001 AND promo_to = 2026092000 AND NOT EXISTS (SELECT 1 FROM orders WHERE campaign_id = 'jiancha-x-navori' AND promo_code IS NOT NULL)").run(campaign.promo_prefix, campaign.promo_from || 1, campaign.promo_to || 2000);
    db.prepare("INSERT INTO meta(key, value) VALUES ('promo_range_v2', ?)").run(campaign.promo_prefix);
  }
  // ชื่อขนมในเซ็ตเปลี่ยน (Golden Mung Snow Mooncake / Taro Mochi Mooncake) → แก้ใน design ที่บันทึกไว้ครั้งเดียว
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'set_names_v3'").get()) {
    const { renameDesignItems } = require('./lib/menu');
    for (const row of db.prepare("SELECT id, design_json FROM campaigns WHERE design_json IS NOT NULL AND design_json <> ''").all()) {
      const next = renameDesignItems(row.design_json); if (next) db.prepare('UPDATE campaigns SET design_json = ? WHERE id = ?').run(next, row.id);
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('set_names_v3', '1')").run();
  }
  // แคมเปญ Membership (celebrateeverymomentwithjiancha) → หน้าแรกเป็นฟอร์มสมัครสมาชิก ครั้งเดียว
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'membership_home_v1'").get()) {
    const { MEMBERSHIP_HOME_SLUGS, membershipDesignJson } = require('./lib/menu');
    for (const slug of MEMBERSHIP_HOME_SLUGS) {
      const row = db.prepare('SELECT id, design_json FROM campaigns WHERE slug = ?').get(slug);
      if (row) db.prepare("UPDATE campaigns SET design_json = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(membershipDesignJson(row.design_json), row.id);
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('membership_home_v1', '1')").run();
  }
  // ปกแคมเปญ Membership → รูป JIANCHA Membership + ต้นคริสต์มาส ครั้งเดียว (เปลี่ยนได้ที่ Design)
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'membership_cover_v1'").get()) {
    const { MEMBERSHIP_HOME_SLUGS, membershipCoverDesignJson } = require('./lib/menu');
    for (const slug of MEMBERSHIP_HOME_SLUGS) {
      const row = db.prepare('SELECT id, design_json FROM campaigns WHERE slug = ?').get(slug);
      if (row) db.prepare("UPDATE campaigns SET design_json = ?, updated_at = datetime('now','localtime') WHERE id = ?").run(membershipCoverDesignJson(row.design_json), row.id);
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('membership_cover_v1', '1')").run();
  }
  // ลบรายการลงทะเบียนของบัญชีทดสอบ (demo) ครั้งเดียวก่อนรับข้อมูลจริง — รหัส JCMB กลับไปให้ลูกค้าใช้ได้; บัญชีทดสอบยังอยู่ในรายชื่อ ELITE
  if (!db.prepare("SELECT 1 FROM meta WHERE key = 'demo_members_purge_v1'").get()) {
    const del = db.prepare('DELETE FROM members WHERE phone = ?'); for (const t of require('./lib/menu').TEST_MEMBERS) del.run(t.phone);
    db.prepare("INSERT INTO meta(key, value) VALUES ('demo_members_purge_v1', '1')").run();
  }
  // บัญชีทดสอบ 3 เบอร์ → รายชื่อ ELITE (ทุกครั้งที่เริ่มระบบ; มีอยู่แล้ว = ไม่แตะ)
  { const keep = db.prepare("INSERT OR IGNORE INTO member_list(phone, name, tier, email, data_json) VALUES (?, ?, ?, ?, ?)"); for (const r of require('./lib/menu').testMemberRows()) keep.run(r.phone, r.name, r.tier, r.email, r.data_json); }
  // orders created before campaigns existed belong to the active campaign
  const active = db.prepare('SELECT id FROM campaigns WHERE active = 1 ORDER BY created_at LIMIT 1').get();
  if (active) db.prepare('UPDATE orders SET campaign_id = ? WHERE campaign_id IS NULL').run(active.id);
}

/** Next order number for today (YYYYMMDD + 5 digits), atomic. */
const nextOrderNumber = db.transaction(() => {
  const d = new Date();
  const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  db.prepare('INSERT INTO order_counters(day, seq) VALUES (?, 0) ON CONFLICT(day) DO NOTHING').run(day);
  db.prepare('UPDATE order_counters SET seq = seq + 1 WHERE day = ?').run(day);
  const { seq } = db.prepare('SELECT seq FROM order_counters WHERE day = ?').get(day);
  return `${day}${String(seq).padStart(5, '0')}`;
});

module.exports = { db, nextOrderNumber, DB_PATH, ROLES, hashPassword, checkPassword, seedDefaults };
