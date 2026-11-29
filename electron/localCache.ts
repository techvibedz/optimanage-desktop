import { app } from 'electron'
import path from 'node:path'
import Database from 'better-sqlite3'
import { effectiveOrderCogs, orderNetProfit } from './profit'
import { computeOrderBalance } from './balance'

// ─── Local SQLite database for offline cache ─────────────────────────────────
let db: Database.Database | null = null

export function getDb(): Database.Database {
  if (db) return db
  const dbPath = path.join(app.getPath('userData'), 'optimanage-cache.db')
  db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  initTables()
  return db
}

function initTables() {
  const d = db!
  d.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      firstName TEXT NOT NULL,
      lastName TEXT NOT NULL DEFAULT '',
      email TEXT,
      phone TEXT,
      dateOfBirth TEXT,
      address TEXT,
      insuranceProvider TEXT,
      insurancePolicyNumber TEXT,
      insuranceCoverageDetails TEXT,
      notes TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prescriptions (
      id TEXT PRIMARY KEY,
      customerId TEXT NOT NULL,
      examinationDate TEXT NOT NULL,
      doctorName TEXT NOT NULL DEFAULT '',
      doctorLicense TEXT NOT NULL DEFAULT '',
      pupillaryDistance REAL NOT NULL DEFAULT 0,
      readingDistance REAL,
      expirationDate TEXT NOT NULL,
      notes TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      hasVLData INTEGER DEFAULT 0,
      hasVPData INTEGER DEFAULT 0,
      vlLeftEyeAxis REAL, vlLeftEyeCylinder REAL, vlLeftEyePrism REAL, vlLeftEyeSphere REAL,
      vlRightEyeAxis REAL, vlRightEyeCylinder REAL, vlRightEyePrism REAL, vlRightEyeSphere REAL,
      vpLeftEyeAxis REAL, vpLeftEyeCylinder REAL, vpLeftEyePrism REAL, vpLeftEyeSphere REAL,
      vpRightEyeAxis REAL, vpRightEyeCylinder REAL, vpRightEyePrism REAL, vpRightEyeSphere REAL,
      vpLeftEyeAdd REAL, vpRightEyeAdd REAL,
      FOREIGN KEY (customerId) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS frames (
      id TEXT PRIMARY KEY,
      brand TEXT NOT NULL,
      model TEXT NOT NULL,
      color TEXT NOT NULL,
      size TEXT NOT NULL,
      cost REAL NOT NULL,
      sellingPrice REAL NOT NULL,
      stock INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lensTypes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      material TEXT NOT NULL,
      "index" REAL NOT NULL,
      baseCost REAL NOT NULL,
      priceRanges TEXT,
      sellingPrice REAL NOT NULL,
      stock INTEGER DEFAULT 0,
      reorderThreshold INTEGER DEFAULT 5,
      supplierName TEXT NOT NULL,
      supplierContact TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS contactLenses (
      id TEXT PRIMARY KEY,
      brand TEXT NOT NULL,
      model TEXT,
      price REAL NOT NULL,
      cost REAL NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      orderNumber TEXT NOT NULL,
      customerId TEXT NOT NULL,
      prescriptionId TEXT,
      frameId TEXT,
      lensTypeId TEXT,
      vlRightEyeLensTypeId TEXT,
      vlLeftEyeLensTypeId TEXT,
      vpRightEyeLensTypeId TEXT,
      vpLeftEyeLensTypeId TEXT,
      framePrice REAL,
      vlRightEyeLensPrice REAL,
      vlLeftEyeLensPrice REAL,
      vpRightEyeLensPrice REAL,
      vpLeftEyeLensPrice REAL,
      basePrice REAL NOT NULL DEFAULT 0,
      addonsPrice REAL NOT NULL DEFAULT 0,
      totalPrice REAL NOT NULL DEFAULT 0,
      orderCost REAL,
      contactLensItems TEXT,
      depositAmount REAL NOT NULL DEFAULT 0,
      balanceDue REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      expectedCompletionDate TEXT NOT NULL,
      actualCompletionDate TEXT,
      customerNotes TEXT,
      technicalNotes TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL,
      vlLeftEyeLensQuantity INTEGER DEFAULT 1,
      vlRightEyeLensQuantity INTEGER DEFAULT 1,
      vpLeftEyeLensQuantity INTEGER DEFAULT 1,
      vpRightEyeLensQuantity INTEGER DEFAULT 1,
      FOREIGN KEY (customerId) REFERENCES customers(id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      orderId TEXT,
      amount REAL NOT NULL,
      paymentMethod TEXT NOT NULL,
      paymentDate TEXT NOT NULL,
      receiptNumber TEXT UNIQUE,
      reference TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      description TEXT,
      type TEXT DEFAULT 'ORDER',
      userId TEXT,
      FOREIGN KEY (orderId) REFERENCES orders(id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      id TEXT PRIMARY KEY,
      userId TEXT UNIQUE,
      opticianName TEXT DEFAULT 'Optical Shop',
      opticianAddress TEXT DEFAULT '',
      opticianPhone TEXT DEFAULT '',
      opticianEmail TEXT,
      nif TEXT,
      logoUrl TEXT,
      language TEXT DEFAULT 'en',
      currency TEXT DEFAULT 'DA',
      timezone TEXT DEFAULT 'Africa/Algiers',
      showLensCosts INTEGER DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS expenses (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      category TEXT NOT NULL,
      date TEXT NOT NULL,
      notes TEXT,
      userId TEXT NOT NULL,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      name TEXT NOT NULL,
      password TEXT NOT NULL,
      role TEXT DEFAULT 'ASSISTANT',
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lensPrices (
      id TEXT PRIMARY KEY,
      lensType TEXT NOT NULL,
      power TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      notes TEXT,
      sortOrder INTEGER NOT NULL DEFAULT 0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      userId TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS localIdMappings (
      localId TEXT PRIMARY KEY,
      serverId TEXT NOT NULL,
      model TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
  `)

  // ─── Idempotent migrations for existing DBs ──────────────────────────────
  // Add columns introduced after a table's first ship. Each guarded by a
  // table_info check so re-running is a no-op.
  const addColumnIfMissing = (table: string, column: string, ddl: string) => {
    try {
      const cols = d.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
      if (!cols.some(c => c.name === column)) d.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    } catch (e) {
      // Non-fatal: column probably already exists or table missing; safe to ignore.
    }
  }
  addColumnIfMissing('settings', 'nif', 'nif TEXT')
  addColumnIfMissing('settings', 'showLensCosts', 'showLensCosts INTEGER DEFAULT 0')
  // Net-profit feature: lens cost groups, contact-lens cost, order cost snapshot.
  addColumnIfMissing('lensTypes', 'priceRanges', 'priceRanges TEXT')
  addColumnIfMissing('contactLenses', 'cost', 'cost REAL NOT NULL DEFAULT 0')
  addColumnIfMissing('orders', 'orderCost', 'orderCost REAL')
  addColumnIfMissing('orders', 'contactLensItems', 'contactLensItems TEXT')

  // Offline reads filter on these columns; without indexes every list was a
  // full table scan, which is noticeable on low-end PCs with a large cache.
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_customers_user_name ON customers(userId, lastName, firstName);
    CREATE INDEX IF NOT EXISTS idx_prescriptions_customer ON prescriptions(customerId);
    CREATE INDEX IF NOT EXISTS idx_orders_user_created ON orders(userId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customerId);
    CREATE INDEX IF NOT EXISTS idx_orders_prescription ON orders(prescriptionId);
    CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(orderId);
    CREATE INDEX IF NOT EXISTS idx_lens_prices_user ON lensPrices(userId, lensType, sortOrder);
  `)
}

// ─── Helper: convert Date fields to ISO strings for SQLite ──────────────────
function toIso(val: any): string {
  if (!val) return new Date().toISOString()
  if (val instanceof Date) return val.toISOString()
  return String(val)
}

// Store a JSON column: pass strings through (already-serialised, e.g. re-cached
// from SQLite), stringify arrays/objects (from Prisma/the frontend), null otherwise.
function toJson(val: any): string | null {
  if (val == null) return null
  if (typeof val === 'string') return val
  try { return JSON.stringify(val) } catch { return null }
}

// Parse a JSON column back to a value; tolerate already-parsed input and junk.
function fromJson(val: any): any {
  if (val == null) return null
  if (typeof val !== 'string') return val
  try { return JSON.parse(val) } catch { return null }
}

// ─── Upsert helpers ─────────────────────────────────────────────────────────

export function cacheCustomer(c: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO customers (id,firstName,lastName,email,phone,dateOfBirth,address,insuranceProvider,insurancePolicyNumber,insuranceCoverageDetails,notes,createdAt,updatedAt,userId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    c.id, c.firstName||'', c.lastName||'', c.email||null, c.phone||null,
    c.dateOfBirth ? toIso(c.dateOfBirth) : null, c.address||null,
    c.insuranceProvider||null, c.insurancePolicyNumber||null, c.insuranceCoverageDetails||null,
    c.notes||null, toIso(c.createdAt), toIso(c.updatedAt), c.userId
  )
}

// Upsert only the columns present on a partial customer (list queries select
// a subset). INSERT OR REPLACE would null out every column not selected.
export function cacheCustomerPartial(c: any) {
  if (!c?.id || !c.userId) return
  const cols = ['firstName', 'lastName', 'email', 'phone', 'createdAt', 'updatedAt', 'userId'].filter(k => k in c)
  const val = (k: string) => (k === 'createdAt' || k === 'updatedAt') ? toIso(c[k]) : (k === 'firstName' || k === 'lastName') ? (c[k] || '') : (c[k] ?? null)
  const insertCols = ['id', ...cols]
  if (!cols.includes('createdAt')) insertCols.push('createdAt')
  if (!cols.includes('updatedAt')) insertCols.push('updatedAt')
  if (!cols.includes('firstName')) insertCols.push('firstName')
  const values = insertCols.map(k => k === 'id' ? c.id : (k in c ? val(k) : (k === 'firstName' ? '' : toIso(null))))
  const updates = cols.map(k => `${k}=excluded.${k}`).join(', ')
  getDb().prepare(`INSERT INTO customers (${insertCols.join(',')}) VALUES (${insertCols.map(() => '?').join(',')})
    ON CONFLICT(id) DO UPDATE SET ${updates}`).run(...values)
}

export function cacheOrder(o: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO orders (id,orderNumber,customerId,prescriptionId,frameId,lensTypeId,
    vlRightEyeLensTypeId,vlLeftEyeLensTypeId,vpRightEyeLensTypeId,vpLeftEyeLensTypeId,
    framePrice,vlRightEyeLensPrice,vlLeftEyeLensPrice,vpRightEyeLensPrice,vpLeftEyeLensPrice,
    basePrice,addonsPrice,totalPrice,orderCost,contactLensItems,depositAmount,balanceDue,status,
    expectedCompletionDate,actualCompletionDate,customerNotes,technicalNotes,
    createdAt,updatedAt,userId,
    vlLeftEyeLensQuantity,vlRightEyeLensQuantity,vpLeftEyeLensQuantity,vpRightEyeLensQuantity)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    o.id, o.orderNumber, o.customerId, o.prescriptionId||null, o.frameId||null, o.lensTypeId||null,
    o.vlRightEyeLensTypeId||null, o.vlLeftEyeLensTypeId||null, o.vpRightEyeLensTypeId||null, o.vpLeftEyeLensTypeId||null,
    o.framePrice??null, o.vlRightEyeLensPrice??null, o.vlLeftEyeLensPrice??null, o.vpRightEyeLensPrice??null, o.vpLeftEyeLensPrice??null,
    o.basePrice||0, o.addonsPrice||0, o.totalPrice||0, o.orderCost??null, toJson(o.contactLensItems), o.depositAmount||0, o.balanceDue||0, o.status,
    toIso(o.expectedCompletionDate), o.actualCompletionDate ? toIso(o.actualCompletionDate) : null,
    o.customerNotes||null, o.technicalNotes||null,
    toIso(o.createdAt), toIso(o.updatedAt), o.userId,
    o.vlLeftEyeLensQuantity??1, o.vlRightEyeLensQuantity??1, o.vpLeftEyeLensQuantity??1, o.vpRightEyeLensQuantity??1,
  )
}

export function cachePayment(p: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO payments (id,orderId,amount,paymentMethod,paymentDate,receiptNumber,reference,createdAt,updatedAt,description,type,userId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    p.id, p.orderId||null, p.amount, p.paymentMethod, toIso(p.paymentDate),
    p.receiptNumber||null, p.reference||null, toIso(p.createdAt), toIso(p.updatedAt),
    p.description||null, p.type||'ORDER', p.userId||null
  )
}

export function cachePrescription(rx: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO prescriptions (id,customerId,examinationDate,doctorName,doctorLicense,
    pupillaryDistance,readingDistance,expirationDate,notes,createdAt,updatedAt,
    hasVLData,hasVPData,
    vlLeftEyeAxis,vlLeftEyeCylinder,vlLeftEyePrism,vlLeftEyeSphere,
    vlRightEyeAxis,vlRightEyeCylinder,vlRightEyePrism,vlRightEyeSphere,
    vpLeftEyeAxis,vpLeftEyeCylinder,vpLeftEyePrism,vpLeftEyeSphere,
    vpRightEyeAxis,vpRightEyeCylinder,vpRightEyePrism,vpRightEyeSphere,
    vpLeftEyeAdd,vpRightEyeAdd)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    rx.id, rx.customerId, toIso(rx.examinationDate), rx.doctorName||'', rx.doctorLicense||'',
    rx.pupillaryDistance||0, rx.readingDistance??null, toIso(rx.expirationDate),
    rx.notes||null, toIso(rx.createdAt), toIso(rx.updatedAt),
    rx.hasVLData ? 1 : 0, rx.hasVPData ? 1 : 0,
    rx.vlLeftEyeAxis??null, rx.vlLeftEyeCylinder??null, rx.vlLeftEyePrism??null, rx.vlLeftEyeSphere??null,
    rx.vlRightEyeAxis??null, rx.vlRightEyeCylinder??null, rx.vlRightEyePrism??null, rx.vlRightEyeSphere??null,
    rx.vpLeftEyeAxis??null, rx.vpLeftEyeCylinder??null, rx.vpLeftEyePrism??null, rx.vpLeftEyeSphere??null,
    rx.vpRightEyeAxis??null, rx.vpRightEyeCylinder??null, rx.vpRightEyePrism??null, rx.vpRightEyeSphere??null,
    rx.vpLeftEyeAdd??null, rx.vpRightEyeAdd??null,
  )
}

export function cacheFrame(f: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO frames (id,brand,model,color,size,cost,sellingPrice,stock,createdAt,updatedAt,userId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    f.id, f.brand, f.model, f.color, f.size, f.cost, f.sellingPrice, f.stock,
    toIso(f.createdAt), toIso(f.updatedAt), f.userId
  )
}

export function cacheLensType(lt: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO lensTypes (id,name,category,material,"index",baseCost,priceRanges,sellingPrice,stock,reorderThreshold,supplierName,supplierContact,createdAt,updatedAt,userId)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    lt.id, lt.name, lt.category, lt.material, lt.index, lt.baseCost, toJson(lt.priceRanges), lt.sellingPrice,
    lt.stock||0, lt.reorderThreshold||5, lt.supplierName, lt.supplierContact,
    toIso(lt.createdAt), toIso(lt.updatedAt), lt.userId
  )
}

export function cacheSetting(s: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO settings (id,userId,opticianName,opticianAddress,opticianPhone,opticianEmail,nif,logoUrl,language,currency,timezone,showLensCosts,createdAt,updatedAt)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    s.id, s.userId||null, s.opticianName||'', s.opticianAddress||'', s.opticianPhone||'',
    s.opticianEmail||null, s.nif||null, s.logoUrl||null, s.language||'en', s.currency||'DA', s.timezone||'Africa/Algiers',
    s.showLensCosts ? 1 : 0,
    toIso(s.createdAt), toIso(s.updatedAt)
  )
}

export function cacheExpense(e: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO expenses (id,description,amount,category,date,notes,userId,createdAt,updatedAt)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    e.id, e.description, e.amount, e.category, toIso(e.date),
    e.notes||null, e.userId, toIso(e.createdAt), toIso(e.updatedAt)
  )
}

export function cacheUser(u: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO users (id,email,name,password,role,createdAt,updatedAt)
    VALUES (?,?,?,?,?,?,?)`).run(
    u.id, u.email, u.name, u.password, u.role||'ASSISTANT',
    toIso(u.createdAt), toIso(u.updatedAt)
  )
}

export function getLocalUser(email: string): any {
  return getDb().prepare('SELECT * FROM users WHERE email=?').get(email) || null
}

export function getLocalUserById(id: string): any {
  return getDb().prepare('SELECT * FROM users WHERE id=?').get(id) || null
}

// Apply a partial user update (name/email/role/hashed password) to the local
// copy, so offline logins and the Users page reflect the change immediately.
export function updateLocalUser(id: string, updates: { name?: string; email?: string; role?: string; password?: string }) {
  const existing = getLocalUserById(id)
  if (!existing) return null
  const merged = { ...existing, ...Object.fromEntries(Object.entries(updates).filter(([, v]) => v !== undefined)), updatedAt: new Date().toISOString() }
  cacheUser(merged)
  return merged
}

export function deleteLocalUser(id: string) {
  getDb().prepare('DELETE FROM users WHERE id=?').run(id)
}

// ─── Order balance — single source of truth ────────────────────────────────
// An order's paid amount is the sum of its payment rows; balanceDue is the
// stored copy the Orders table reads. It used to drift: deleting a payment
// never restored the balance, so the table said "Paid" while the order details
// (which sums the payments) said "Unpaid". Every write that touches an order's
// payments or total now recomputes balanceDue from the rows.
//  • fromPayments=true  → after a payment was added/removed: payments are the truth,
//    even when none are left (balance goes back to the full total).
//  • fromPayments=false → after a total change: legacy orders that never had
//    payment rows keep their stored depositAmount as the paid amount.
// depositAmount keeps its meaning and is only adjusted by depositDelta.
export function recalcLocalOrderBalance(orderId: string, fromPayments = true, depositDelta = 0): any {
  if (!orderId) return null
  const d = getDb()
  const o = d.prepare('SELECT id, totalPrice, depositAmount FROM orders WHERE id=?').get(orderId) as any
  if (!o) return null
  const agg = d.prepare('SELECT COUNT(*) as c, COALESCE(SUM(amount),0) as s FROM payments WHERE orderId=?').get(orderId) as any
  const { paid, balanceDue, depositAmount } = computeOrderBalance({
    totalPrice: o.totalPrice, depositAmount: o.depositAmount,
    paidSum: Number(agg?.s || 0), paymentCount: agg?.c || 0, fromPayments, depositDelta,
  })
  d.prepare('UPDATE orders SET depositAmount=?, balanceDue=?, updatedAt=? WHERE id=?')
    .run(depositAmount, balanceDue, new Date().toISOString(), orderId)
  return { depositAmount, balanceDue, paid }
}

export function getLocalPayment(id: string): any {
  return getDb().prepare('SELECT * FROM payments WHERE id=?').get(id) || null
}

// ─── Lens price list (reference prices, separate from inventory) ───────────
export function cacheLensPrice(lp: any) {
  getDb().prepare(`INSERT OR REPLACE INTO lensPrices (id,lensType,power,price,notes,sortOrder,createdAt,updatedAt,userId)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(
    lp.id, String(lp.lensType ?? '').trim(), String(lp.power ?? '').trim(), Number(lp.price) || 0,
    lp.notes || null, Number.isFinite(Number(lp.sortOrder)) ? Math.trunc(Number(lp.sortOrder)) : 0,
    toIso(lp.createdAt), toIso(lp.updatedAt), lp.userId,
  )
}

export function getLocalLensPrices(userId: string, search?: string): any[] {
  const d = getDb()
  if (search?.trim()) {
    const s = `%${search.trim()}%`
    return d.prepare(`SELECT * FROM lensPrices WHERE userId=? AND (lensType LIKE ? OR power LIKE ? OR notes LIKE ?)
      ORDER BY lensType COLLATE NOCASE ASC, sortOrder ASC, createdAt ASC`).all(userId, s, s, s)
  }
  return d.prepare('SELECT * FROM lensPrices WHERE userId=? ORDER BY lensType COLLATE NOCASE ASC, sortOrder ASC, createdAt ASC').all(userId)
}

export function getLocalLensPrice(id: string): any {
  return getDb().prepare('SELECT * FROM lensPrices WHERE id=?').get(id) || null
}

export function deleteLocalLensPrice(id: string) {
  getDb().prepare('DELETE FROM lensPrices WHERE id=?').run(id)
}

export function renameLocalLensPriceGroup(userId: string, from: string, to: string) {
  getDb().prepare('UPDATE lensPrices SET lensType=?, updatedAt=? WHERE userId=? AND lensType=?')
    .run(to, new Date().toISOString(), userId, from)
}

export function cacheLocalIdMapping(localId: string, serverId: string, model: string) {
  getDb().prepare(`INSERT OR REPLACE INTO localIdMappings (localId,serverId,model,createdAt) VALUES (?,?,?,?)`)
    .run(localId, serverId, model, new Date().toISOString())
}

export function getLocalIdMapping(localId: string): string | null {
  const row = getDb().prepare('SELECT serverId FROM localIdMappings WHERE localId=?').get(localId) as any
  return row?.serverId || null
}

export function getAllLocalIdMappings(): Record<string, string> {
  const rows = getDb().prepare('SELECT localId, serverId FROM localIdMappings').all() as any[]
  const map: Record<string, string> = {}
  for (const r of rows) map[r.localId] = r.serverId
  return map
}

export function deleteLocalIdMapping(localId: string) {
  getDb().prepare('DELETE FROM localIdMappings WHERE localId=?').run(localId)
}

export function deleteSyncedLocalCustomer(id: string) {
  const d = getDb()
  const dependents = d.prepare(`SELECT COUNT(*) as c FROM orders WHERE customerId=?`).get(id) as any
  if ((dependents?.c || 0) === 0) {
    deleteLocalCustomer(id)
  }
}

export function deleteSyncedLocalPrescription(id: string) {
  const d = getDb()
  const dependents = d.prepare(`SELECT COUNT(*) as c FROM orders WHERE prescriptionId=?`).get(id) as any
  if ((dependents?.c || 0) === 0) {
    deleteLocalPrescription(id)
  }
}

export function deleteLocalCustomer(id: string) {
  const d = getDb()
  d.prepare('DELETE FROM prescriptions WHERE customerId=?').run(id)
  d.prepare('DELETE FROM customers WHERE id=?').run(id)
}

export function deleteLocalOrder(id: string) {
  const d = getDb()
  d.prepare('DELETE FROM payments WHERE orderId=?').run(id)
  d.prepare('DELETE FROM orders WHERE id=?').run(id)
}

export function deleteLocalPayment(id: string) {
  getDb().prepare('DELETE FROM payments WHERE id=?').run(id)
}

export function deleteLocalPrescription(id: string) {
  getDb().prepare('DELETE FROM prescriptions WHERE id=?').run(id)
}

export function deleteLocalFrame(id: string) {
  // Null out frameId on local orders so the local state matches the server
  // post-sync (the frame relation is detached before delete). Keeps offline
  // order display consistent and prevents a dangling reference after hydrate.
  getDb().prepare('UPDATE orders SET frameId=NULL WHERE frameId=?').run(id)
  getDb().prepare('DELETE FROM frames WHERE id=?').run(id)
}

// When a local frame syncs to the server, repoint all local orders that
// referenced the local_ frameId to the real server ID — NOT null. Unlike
// deleteLocalFrame (which nulls the FK because the frame is being removed),
// this preserves the frame→order link so the synced order carries the frame.
export function replaceLocalFrame(localId: string, serverId: string) {
  const d = getDb()
  d.prepare('UPDATE orders SET frameId=? WHERE frameId=?').run(serverId, localId)
  d.prepare('DELETE FROM frames WHERE id=?').run(localId)
}

export function deleteLocalLensType(id: string) {
  getDb().prepare('DELETE FROM lensTypes WHERE id=?').run(id)
}

// When a local lens type syncs to the server, repoint all local orders that
// referenced the local_ lensTypeId (and per-eye variants) to the real server ID.
export function replaceLocalLensType(localId: string, serverId: string) {
  const d = getDb()
  d.prepare('UPDATE orders SET lensTypeId=? WHERE lensTypeId=?').run(serverId, localId)
  d.prepare('UPDATE orders SET vlRightEyeLensTypeId=? WHERE vlRightEyeLensTypeId=?').run(serverId, localId)
  d.prepare('UPDATE orders SET vlLeftEyeLensTypeId=? WHERE vlLeftEyeLensTypeId=?').run(serverId, localId)
  d.prepare('UPDATE orders SET vpRightEyeLensTypeId=? WHERE vpRightEyeLensTypeId=?').run(serverId, localId)
  d.prepare('UPDATE orders SET vpLeftEyeLensTypeId=? WHERE vpLeftEyeLensTypeId=?').run(serverId, localId)
  d.prepare('DELETE FROM lensTypes WHERE id=?').run(localId)
}

export function cacheContactLens(c: any) {
  const d = getDb()
  d.prepare(`INSERT OR REPLACE INTO contactLenses (id,brand,model,price,cost,createdAt,updatedAt,userId)
    VALUES (?,?,?,?,?,?,?,?)`).run(
    c.id, c.brand, c.model || null, c.price, c.cost ?? 0,
    toIso(c.createdAt), toIso(c.updatedAt), c.userId
  )
}

export function deleteLocalContactLens(id: string) {
  getDb().prepare('DELETE FROM contactLenses WHERE id=?').run(id)
}

export function deleteLocalExpense(id: string) {
  getDb().prepare('DELETE FROM expenses WHERE id=?').run(id)
}

// ─── Bulk hydrate: download all data for a user and store locally ───────────
export interface HydrateOptions {
  // Records with pending (not yet synced) local changes. The server copy is
  // older than the local one, so the hydrate must neither overwrite them nor
  // resurrect ones deleted offline.
  skipIds?: Set<string>
  // Orders whose balance has a pending local payment change. Their order row
  // is still refreshed, then the balance is recomputed from local payments.
  recalcOrderIds?: Set<string>
  // Called with the downloaded orders + payments before they are written, so
  // the caller can fix drifted server balances (see main.ts).
  beforeWrite?: (orders: any[], payments: any[]) => Promise<void>
}

// Rows the server no longer has were deleted elsewhere (another device, the
// web/mobile app) — remove them so offline views don't show ghosts such as a
// deleted payment still counting as paid. Never touches local_ (unsynced)
// rows, rows with pending local changes, or rows changed in the last few
// minutes (they may have been written while this hydrate was downloading).
function pruneMissing(table: string, scopeSql: string, scopeArgs: any[], serverIds: Set<string>, skipIds: Set<string>, cutoffIso: string, onDelete?: (id: string) => void) {
  const d = getDb()
  const rows = d.prepare(`SELECT id FROM ${table} WHERE id NOT LIKE 'local_%' AND updatedAt < ? AND ${scopeSql}`).all(cutoffIso, ...scopeArgs) as any[]
  let removed = 0
  for (const r of rows) {
    if (serverIds.has(r.id) || skipIds.has(r.id)) continue
    try {
      // One transaction per row so a cascading helper rolls back as a whole
      // if the final delete hits a foreign key.
      d.transaction(() => {
        if (onDelete) onDelete(r.id)
        else d.prepare(`DELETE FROM ${table} WHERE id=?`).run(r.id)
      })()
      removed++
    } catch { /* still referenced by an unsynced local row — keep it */ }
  }
  if (removed > 0) console.log(`[LocalCache] Pruned ${removed} ${table} row(s) deleted on the server`)
}

export async function hydrateCache(prisma: any, userId: string, opts: HydrateOptions = {}) {
  console.log('[LocalCache] Hydrating local cache for user', userId)
  const skipIds = opts.skipIds || new Set<string>()
  const startedAt = Date.now()
  try {
    const [customers, orders, payments, prescriptions, frames, lensTypes, contactLenses, settings, expenses, lensPrices] = await Promise.all([
      prisma.customer.findMany({ where: { userId } }),
      prisma.order.findMany({ where: { userId } }),
      prisma.payment.findMany({ where: { OR: [{ userId }, { order: { userId } }] } }),
      prisma.prescription.findMany({ where: { customer: { userId } } }),
      prisma.frame.findMany({ where: { userId } }),
      prisma.lensType.findMany({ where: { userId } }),
      prisma.contactLens.findMany({ where: { userId } }),
      prisma.setting.findMany({ where: { userId } }),
      prisma.expense.findMany({ where: { userId } }),
      // Table added in v1.9 — tolerate a DB that doesn't have it yet.
      prisma.lensPrice ? prisma.lensPrice.findMany({ where: { userId } }).catch(() => null) : Promise.resolve(null),
    ])

    if (opts.beforeWrite) {
      try { await opts.beforeWrite(orders, payments) } catch (e: any) { console.warn('[LocalCache] beforeWrite failed (continuing):', e?.message || e) }
    }

    // Write in small transactions and yield to the event loop between them.
    // One giant synchronous transaction over the whole dataset blocked the
    // Electron main process (and with it every IPC call → the whole UI) for
    // the duration of the rewrite.
    const d = getDb()
    const CHUNK = 200
    const writeChunked = async (rows: any[], cacheFn: (row: any) => void) => {
      const keep = skipIds.size ? rows.filter(r => !skipIds.has(r.id)) : rows
      for (let i = 0; i < keep.length; i += CHUNK) {
        const chunk = keep.slice(i, i + CHUNK)
        d.transaction(() => { for (const row of chunk) cacheFn(row) })()
        if (i + CHUNK < keep.length) await new Promise<void>(resolve => setImmediate(resolve))
      }
    }
    await writeChunked(customers, cacheCustomer)
    await writeChunked(orders, cacheOrder)
    await writeChunked(payments, cachePayment)
    await writeChunked(prescriptions, cachePrescription)
    await writeChunked(frames, cacheFrame)
    await writeChunked(lensTypes, cacheLensType)
    await writeChunked(contactLenses, cacheContactLens)
    await writeChunked(settings, cacheSetting)
    await writeChunked(expenses, cacheExpense)
    if (lensPrices) await writeChunked(lensPrices, cacheLensPrice)

    // Remove what the server no longer has (deleted on another device).
    const cutoffIso = new Date(startedAt - 5 * 60_000).toISOString()
    const ids = (rows: any[]) => new Set<string>(rows.map(r => r.id))
    pruneMissing('payments', '(userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?))', [userId, userId], ids(payments), skipIds, cutoffIso)
    pruneMissing('orders', 'userId=?', [userId], ids(orders), skipIds, cutoffIso, deleteLocalOrder)
    pruneMissing('prescriptions', 'customerId IN (SELECT id FROM customers WHERE userId=?)', [userId], ids(prescriptions), skipIds, cutoffIso)
    pruneMissing('customers', 'userId=?', [userId], ids(customers), skipIds, cutoffIso, deleteLocalCustomer)
    pruneMissing('frames', 'userId=?', [userId], ids(frames), skipIds, cutoffIso, deleteLocalFrame)
    pruneMissing('lensTypes', 'userId=?', [userId], ids(lensTypes), skipIds, cutoffIso)
    pruneMissing('contactLenses', 'userId=?', [userId], ids(contactLenses), skipIds, cutoffIso)
    pruneMissing('expenses', 'userId=?', [userId], ids(expenses), skipIds, cutoffIso)
    if (lensPrices) pruneMissing('lensPrices', 'userId=?', [userId], ids(lensPrices), skipIds, cutoffIso)

    // Orders with pending offline payment changes: the server row doesn't
    // know about them yet, so recompute from the local payment rows.
    if (opts.recalcOrderIds?.size) {
      d.transaction(() => { for (const oid of opts.recalcOrderIds!) recalcLocalOrderBalance(oid, true) })()
    }

    console.log(`[LocalCache] Hydrated: ${customers.length} customers, ${orders.length} orders, ${payments.length} payments, ${prescriptions.length} prescriptions, ${frames.length} frames, ${lensTypes.length} lensTypes, ${contactLenses.length} contactLenses, ${lensPrices?.length ?? 0} lensPrices`)
  } catch (err: any) {
    console.error('[LocalCache] Hydration failed:', err.message)
  }
}

// ─── Offline READ helpers ───────────────────────────────────────────────────

export function getLocalCustomers(userId: string, search?: string, limit = 5000): any[] {
  const d = getDb()
  if (search) {
    const s = `%${search}%`
    return d.prepare(`SELECT * FROM customers WHERE userId=? AND (firstName LIKE ? OR lastName LIKE ? OR (firstName || ' ' || lastName) LIKE ? OR phone LIKE ? OR email LIKE ?) ORDER BY lastName ASC, firstName ASC LIMIT ?`)
      .all(userId, s, s, s, s, s, limit)
  }
  return d.prepare('SELECT * FROM customers WHERE userId=? ORDER BY lastName ASC, firstName ASC LIMIT ?').all(userId, limit)
}

export function getLocalCustomer(id: string): any {
  return getDb().prepare('SELECT * FROM customers WHERE id=?').get(id)
}

export function getLocalOrders(userId: string, params: any = {}): { orders: any[]; total: number } {
  const d = getDb()
  const from = 'FROM orders o LEFT JOIN customers c ON o.customerId = c.id'
  let where = 'WHERE o.userId=?'
  const args: any[] = [userId]

  if (params.status) {
    const statuses = params.status.split(',').map((s: string) => s.trim().toLowerCase())
    const expanded: string[] = []
    statuses.forEach((s: string) => {
      if (s === 'in_progress') expanded.push('in_progress', 'pending')
      else if (s === 'completed') expanded.push('completed', 'done', 'finished', 'delivered')
      else expanded.push(s)
    })
    where += ` AND o.status IN (${expanded.map(() => '?').join(',')})`
    args.push(...expanded)
  }

  if (params.search) {
    const s = `%${params.search}%`
    where += ` AND (o.orderNumber LIKE ? OR o.customerNotes LIKE ? OR o.technicalNotes LIKE ? OR c.firstName LIKE ? OR c.lastName LIKE ? OR (c.firstName || ' ' || c.lastName) LIKE ?)`
    args.push(s, s, s, s, s, s)
  }

  if (params.startDate) {
    where += ' AND o.createdAt >= ?'
    args.push(new Date(params.startDate).toISOString())
  }
  if (params.endDate) {
    where += ' AND o.createdAt <= ?'
    args.push(new Date(params.endDate).toISOString())
  }

  // Same rule as the table badge: paid / partial (something paid) / unpaid.
  if (params.paymentStatus === 'paid') where += ' AND o.balanceDue <= 0.01'
  else if (params.paymentStatus === 'partial') where += ' AND o.balanceDue > 0.01 AND o.balanceDue < o.totalPrice'
  else if (params.paymentStatus === 'unpaid') where += ' AND o.balanceDue > 0.01 AND o.balanceDue >= o.totalPrice'

  if (params.hasBalance === 'true') where += ' AND o.balanceDue > 0'

  const total = (d.prepare(`SELECT COUNT(*) as cnt ${from} ${where}`).get(...args) as any).cnt
  const page = params.page || 1
  const limit = params.limit || 10
  const offset = (page - 1) * limit

  const orders = d.prepare(`SELECT o.* ${from} ${where} ORDER BY o.createdAt DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)

  for (const o of orders) {
    (o as any).customer = d.prepare('SELECT id, firstName, lastName, email FROM customers WHERE id=?').get((o as any).customerId) || null
  }

  return { orders, total }
}

export function getLocalOrder(id: string): any {
  const d = getDb()
  const order = d.prepare('SELECT * FROM orders WHERE id=?').get(id) as any
  if (!order) return null
  order.customer = d.prepare('SELECT * FROM customers WHERE id=?').get(order.customerId) || null
  order.prescription = order.prescriptionId ? d.prepare('SELECT * FROM prescriptions WHERE id=?').get(order.prescriptionId) : null
  order.frame = order.frameId ? d.prepare('SELECT * FROM frames WHERE id=?').get(order.frameId) : null
  order.lensType = order.lensTypeId ? d.prepare('SELECT * FROM lensTypes WHERE id=?').get(order.lensTypeId) : null
  order.vlRightEyeLensType = order.vlRightEyeLensTypeId ? d.prepare('SELECT * FROM lensTypes WHERE id=?').get(order.vlRightEyeLensTypeId) : null
  order.vlLeftEyeLensType = order.vlLeftEyeLensTypeId ? d.prepare('SELECT * FROM lensTypes WHERE id=?').get(order.vlLeftEyeLensTypeId) : null
  order.vpRightEyeLensType = order.vpRightEyeLensTypeId ? d.prepare('SELECT * FROM lensTypes WHERE id=?').get(order.vpRightEyeLensTypeId) : null
  order.vpLeftEyeLensType = order.vpLeftEyeLensTypeId ? d.prepare('SELECT * FROM lensTypes WHERE id=?').get(order.vpLeftEyeLensTypeId) : null
  for (const lt of [order.lensType, order.vlRightEyeLensType, order.vlLeftEyeLensType, order.vpRightEyeLensType, order.vpLeftEyeLensType]) {
    if (lt) lt.priceRanges = fromJson(lt.priceRanges)
  }
  order.contactLensItems = fromJson(order.contactLensItems)
  order.payments = d.prepare('SELECT * FROM payments WHERE orderId=? ORDER BY createdAt DESC').all(order.id)
  // Cost of goods + net profit (snapshot when present, lens-estimate otherwise).
  order._cogs = Math.round(effectiveOrderCogs(order))
  order._netProfit = Math.round(orderNetProfit(order))
  return order
}

export function getLocalPrescription(id: string): any {
  return getDb().prepare('SELECT * FROM prescriptions WHERE id=?').get(id) || null
}

export function getLocalPrescriptions(customerId: string): any[] {
  return getDb().prepare('SELECT * FROM prescriptions WHERE customerId=? ORDER BY createdAt DESC').all(customerId)
}

// Offline twin of the online `prescriptions:list` (no customerId): every
// prescription of the user's customers, same search fields, same paging and
// the same `customer` sub-object the Prescriptions page renders.
export function getLocalPrescriptionsForUser(userId: string, params: { search?: string; page?: number; limit?: number } = {}): { prescriptions: any[]; total: number } {
  const d = getDb()
  const from = 'FROM prescriptions p JOIN customers c ON c.id = p.customerId'
  let where = 'WHERE c.userId=?'
  const args: any[] = [userId]
  const s = params.search?.trim()
  if (s) {
    const like = `%${s}%`
    where += ` AND (p.doctorName LIKE ? OR c.firstName LIKE ? OR c.lastName LIKE ? OR (c.firstName || ' ' || c.lastName) LIKE ?)`
    args.push(like, like, like, like)
  }
  const total = (d.prepare(`SELECT COUNT(*) as cnt ${from} ${where}`).get(...args) as any).cnt
  const page = params.page || 1
  const limit = params.limit || 10
  const rows = d.prepare(`SELECT p.*, c.firstName AS _cFirstName, c.lastName AS _cLastName, c.email AS _cEmail
    ${from} ${where} ORDER BY p.examinationDate DESC LIMIT ? OFFSET ?`).all(...args, limit, (page - 1) * limit) as any[]
  const prescriptions = rows.map(({ _cFirstName, _cLastName, _cEmail, ...rx }) => ({
    ...rx,
    customer: { id: rx.customerId, firstName: _cFirstName, lastName: _cLastName, email: _cEmail },
  }))
  return { prescriptions, total }
}

// Offline twin of `prescriptions:get`: the prescription plus its customer and
// linked orders, shaped like the Prisma include the details page expects.
export function getLocalPrescriptionDetails(id: string): any {
  const d = getDb()
  const rx = d.prepare('SELECT * FROM prescriptions WHERE id=?').get(id) as any
  if (!rx) return null
  rx.hasVLData = Boolean(rx.hasVLData)
  rx.hasVPData = Boolean(rx.hasVPData)
  rx.customer = d.prepare('SELECT id, firstName, lastName, email, phone FROM customers WHERE id=?').get(rx.customerId) || null
  rx.orders = d.prepare('SELECT id, orderNumber, createdAt, status FROM orders WHERE prescriptionId=? ORDER BY createdAt DESC').all(id)
  return rx
}

export function getLocalPayments(userId: string, params: any = {}): { payments: any[]; total: number } {
  const d = getDb()
  let where = `WHERE (userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?))`
  const args: any[] = [userId, userId]

  if (params.orderId) {
    where += ' AND orderId=?'
    args.push(params.orderId)
  }
  if (params.paymentMethod && params.paymentMethod !== 'all') {
    where += ' AND paymentMethod=?'
    args.push(params.paymentMethod)
  }
  if (params.startDate) {
    where += ' AND paymentDate >= ?'
    args.push(new Date(params.startDate).toISOString())
  }
  if (params.endDate) {
    const end = new Date(params.endDate)
    end.setDate(end.getDate() + 1)
    where += ' AND paymentDate < ?'
    args.push(end.toISOString())
  }
  if (params.search) {
    const s = `%${params.search}%`
    where += ' AND (receiptNumber LIKE ? OR reference LIKE ? OR description LIKE ?)'
    args.push(s, s, s)
  }

  const page = params.page || 1
  const limit = params.limit || 10
  const offset = (page - 1) * limit

  const total = (d.prepare(`SELECT COUNT(*) as c FROM payments ${where}`).get(...args) as any).c
  const payments = d.prepare(`SELECT * FROM payments ${where} ORDER BY paymentDate DESC, createdAt DESC LIMIT ? OFFSET ?`)
    .all(...args, limit, offset)

  // Attach order info + customer
  for (const p of payments) {
    if ((p as any).orderId) {
      (p as any).order = d.prepare('SELECT id, orderNumber, customerId FROM orders WHERE id=?').get((p as any).orderId)
      if ((p as any).order?.customerId) {
          (p as any).order.customer = d.prepare('SELECT id, firstName, lastName FROM customers WHERE id=?').get((p as any).order.customerId)
      }
    }
  }
  return { payments, total }
}

export function getLocalFrames(userId: string, search?: string): any[] {
  const d = getDb()
  if (search) {
    const s = `%${search}%`
    return d.prepare(`SELECT * FROM frames WHERE userId=? AND (brand LIKE ? OR model LIKE ? OR color LIKE ? OR size LIKE ?) ORDER BY brand ASC`).all(userId, s, s, s, s)
  }
  return d.prepare('SELECT * FROM frames WHERE userId=? ORDER BY brand ASC').all(userId)
}

export function getLocalContactLenses(userId: string, search?: string): any[] {
  const d = getDb()
  if (search) {
    const s = `%${search}%`
    return d.prepare(`SELECT * FROM contactLenses WHERE userId=? AND (brand LIKE ? OR model LIKE ?) ORDER BY brand ASC`).all(userId, s, s)
  }
  return d.prepare('SELECT * FROM contactLenses WHERE userId=? ORDER BY brand ASC').all(userId)
}

export function getLocalLensTypes(userId: string): any[] {
  const rows = getDb().prepare('SELECT * FROM lensTypes WHERE userId=? ORDER BY name ASC').all(userId) as any[]
  for (const r of rows) r.priceRanges = fromJson(r.priceRanges)
  return rows
}

export function getLocalSettings(userId: string): any {
  return getDb().prepare('SELECT * FROM settings WHERE userId=?').get(userId) || null
}

export function getLocalExpenses(userId: string, params: any = {}): { expenses: any[]; total: number } {
  const d = getDb()
  let where = 'WHERE userId=?'
  const args: any[] = [userId]
  if (params.category && params.category !== 'all') { where += ' AND category=?'; args.push(params.category) }
  if (params.date) {
    // Filter expenses for a specific day
    const start = new Date(params.date)
    start.setHours(0, 0, 0, 0)
    const end = new Date(params.date)
    end.setHours(0, 0, 0, 0)
    end.setDate(end.getDate() + 1)
    where += ' AND date >= ? AND date < ?'
    args.push(start.toISOString(), end.toISOString())
  }

  const page = params.page || 1
  const limit = params.limit || 10
  const offset = (page - 1) * limit
  const total = (d.prepare(`SELECT COUNT(*) as c FROM expenses ${where}`).get(...args) as any).c
  const expenses = d.prepare(`SELECT * FROM expenses ${where} ORDER BY date DESC LIMIT ? OFFSET ?`).all(...args, limit, offset)
  return { expenses, total }
}

// ─── Offline WRITE helpers (returns data shaped like Prisma responses) ───────

export function createLocalCustomer(data: any): any {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  const row = { ...data, id, createdAt: now, updatedAt: now }
  cacheCustomer(row)
  return row
}

// Highest ORD-NNN currently in the local cache for a user. The local cache
// mirrors every server order we've seen PLUS any not-yet-synced offline orders,
// so it is the single authority for the next order number — online and offline.
export function getMaxOrderNumber(userId: string): number {
  const d = getDb()
  const rows = d.prepare(`SELECT orderNumber FROM orders WHERE userId=?`).all(userId) as any[]
  let maxNum = 0
  for (const o of rows) {
    const match = o.orderNumber?.match(/ORD-(\d+)/)
    if (match) {
      const num = parseInt(match[1], 10)
      if (num > maxNum) maxNum = num
    }
  }
  return maxNum
}

export function createLocalOrder(data: any, userId: string): any {
  const d = getDb()
  // Compute order number from local cache — scan ALL orders to find the real max number
  const orderNumber = `ORD-${String(getMaxOrderNumber(userId) + 1).padStart(3, '0')}`
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()

  const row = { ...data, id, orderNumber, createdAt: now, updatedAt: now }
  cacheOrder(row)

  // Create deposit payment record locally — but do NOT update the order's
  // balanceDue/depositAmount since the frontend already computed them correctly.
  if (data.depositAmount && data.depositAmount > 0) {
    const paymentId = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const receiptNumber = `RCT-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    cachePayment({
      id: paymentId,
      orderId: id,
      amount: data.depositAmount,
      paymentMethod: 'cash',
      receiptNumber,
      reference: 'Initial deposit',
      paymentDate: now,
      userId,
      createdAt: now,
      updatedAt: now,
      type: 'ORDER',
    })
  }

  // Decrement frame stock locally
  if (data.frameId) {
    d.prepare('UPDATE frames SET stock = MAX(0, stock - 1) WHERE id=?').run(data.frameId)
  }

  // Return with customer/prescription attached
  row.customer = data.customerId ? d.prepare('SELECT id,firstName,lastName,email FROM customers WHERE id=?').get(data.customerId) : null
  row.prescription = data.prescriptionId ? d.prepare('SELECT * FROM prescriptions WHERE id=?').get(data.prescriptionId) : null
  return row
}

export function createLocalPayment(data: any): any {
  const d = getDb()
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  if (!data.receiptNumber) {
    data.receiptNumber = `RCT-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }
  const row = { ...data, id, createdAt: now, updatedAt: now }
  d.transaction(() => {
    cachePayment(row)
    // Order balance = total − Σ payments (same rule as online and sync).
    if (data.orderId) recalcLocalOrderBalance(data.orderId, true, Number(data.amount) || 0)
  })()
  return row
}

export function createLocalPrescription(data: any): any {
  const id = `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const now = new Date().toISOString()
  const row = { ...data, id, createdAt: now, updatedAt: now }
  cachePrescription(row)
  return row
}

// ─── Dashboard stats from local cache ───────────────────────────────────────

export function getLocalDashboardStats(userId: string, filter: string = 'all'): any {
  const d = getDb()
  const now = new Date()

  // Build payment date range matching online: gte start, lte now
  let paymentDateFilter = ''
  const payArgs: any[] = [userId, userId]
  if (filter === 'today') {
    paymentDateFilter = ' AND paymentDate >= ? AND paymentDate <= ?'
    payArgs.push(new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString(), now.toISOString())
  } else if (filter === 'week') {
    const start = new Date(now)
    start.setDate(now.getDate() - now.getDay())
    start.setHours(0, 0, 0, 0)
    paymentDateFilter = ' AND paymentDate >= ? AND paymentDate <= ?'
    payArgs.push(start.toISOString(), now.toISOString())
  } else if (filter === 'month') {
    paymentDateFilter = ' AND paymentDate >= ? AND paymentDate <= ?'
    payArgs.push(new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), now.toISOString())
  }

  // Build order date range matching online: gte start, lte now
  let orderDateFilter = ''
  const orderArgs: any[] = [userId]
  if (filter === 'today') {
    orderDateFilter = ' AND createdAt >= ? AND createdAt <= ?'
    orderArgs.push(new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString(), now.toISOString())
  } else if (filter === 'week') {
    const start = new Date(now)
    start.setDate(now.getDate() - now.getDay())
    start.setHours(0, 0, 0, 0)
    orderDateFilter = ' AND createdAt >= ? AND createdAt <= ?'
    orderArgs.push(start.toISOString(), now.toISOString())
  } else if (filter === 'month') {
    orderDateFilter = ' AND createdAt >= ? AND createdAt <= ?'
    orderArgs.push(new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), now.toISOString())
  }

  // Build expense date range matching online: gte start, lte now
  let expenseDateFilter = ''
  const expenseArgs: any[] = [userId]
  if (filter === 'today') {
    expenseDateFilter = ' AND date >= ? AND date <= ?'
    expenseArgs.push(new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString(), now.toISOString())
  } else if (filter === 'week') {
    const start = new Date(now)
    start.setDate(now.getDate() - now.getDay())
    start.setHours(0, 0, 0, 0)
    expenseDateFilter = ' AND date >= ? AND date <= ?'
    expenseArgs.push(start.toISOString(), now.toISOString())
  } else if (filter === 'month') {
    expenseDateFilter = ' AND date >= ? AND date <= ?'
    expenseArgs.push(new Date(now.getFullYear(), now.getMonth(), 1).toISOString(), now.toISOString())
  }

  const totalCustomers = (d.prepare('SELECT COUNT(*) as c FROM customers WHERE userId=?').get(userId) as any).c
  const ordersCount = (d.prepare(`SELECT COUNT(*) as c FROM orders WHERE userId=?${orderDateFilter}`).get(...orderArgs) as any).c
  const totalPrescriptions = (d.prepare('SELECT COUNT(*) as c FROM prescriptions WHERE customerId IN (SELECT id FROM customers WHERE userId=?)').get(userId) as any).c

  const paymentsQuery = `SELECT COALESCE(SUM(amount),0) as s FROM payments WHERE (userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?))${paymentDateFilter}`
  const totalPayments = (d.prepare(paymentsQuery).get(...payArgs) as any).s

  const expensesQuery = `SELECT COALESCE(SUM(amount),0) as s FROM expenses WHERE userId=?${expenseDateFilter}`
  const totalExpenses = (d.prepare(expensesQuery).get(...expenseArgs) as any).s

  const formattedPayments = Math.round(totalPayments)
  const netRevenue = Math.round(totalPayments - totalExpenses)
  const totalOrderAmount = (d.prepare(`SELECT COALESCE(SUM(totalPrice),0) as s FROM orders WHERE userId=?${orderDateFilter}`).get(...orderArgs) as any).s
  const totalDeposits = (d.prepare(`SELECT COALESCE(SUM(depositAmount),0) as s FROM orders WHERE userId=?${orderDateFilter}`).get(...orderArgs) as any).s

  const breakdown = d.prepare(`SELECT paymentMethod, COALESCE(SUM(amount),0) as amount FROM payments WHERE (userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?))${paymentDateFilter} GROUP BY paymentMethod`).all(...payArgs) as any[]
  const paymentMethodBreakdown = breakdown.map((item: any) => ({
    method: item.paymentMethod || 'Unknown',
    amount: Math.round(item.amount),
    percentage: formattedPayments > 0 ? Math.round((item.amount / formattedPayments) * 100) : 0,
  }))

  return {
    totalCustomers,
    ordersThisMonth: ordersCount,
    totalPrescriptions,
    totalRevenue: netRevenue,
    totalPayments: formattedPayments,
    totalOrderAmount: Math.round(totalOrderAmount),
    customerGrowth: 0,
    orderGrowth: 0,
    prescriptionGrowth: 0,
    revenueGrowth: 0,
    paymentMethodBreakdown,
    revenueAnalytics: {
      deposits: Math.round(totalDeposits),
      payments: formattedPayments,
      outstanding: Math.max(0, Math.round(totalOrderAmount) - formattedPayments),
      collectionRate: totalOrderAmount > 0 ? Math.round((formattedPayments / totalOrderAmount) * 100) : 0,
    },
    lastUpdated: new Date().toISOString(),
    filter,
    currency: 'DA',
  }
}

// Net profit summary from local cache — mirrors the online orders:profitSummary
// handler so the figure is identical offline. Net profit = Σ(order total −
// order cost) − expenses over the period.
export function getLocalOrderProfitSummary(userId: string, filter: string = 'all', startParam?: string, endParam?: string): any {
  const d = getDb()
  const now = new Date()
  let startDate: Date | null = null
  let endDate = new Date(now)
  if (filter === 'today') startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  else if (filter === 'week') { const s = new Date(now); s.setDate(now.getDate() - now.getDay()); s.setHours(0, 0, 0, 0); startDate = s }
  else if (filter === 'month') startDate = new Date(now.getFullYear(), now.getMonth(), 1)
  else if (filter === 'custom') {
    if (startParam) startDate = new Date(startParam)
    if (endParam) { endDate = new Date(endParam); if (String(endParam).indexOf('T') === -1) endDate.setHours(23, 59, 59, 999) }
  }

  const orderArgs: any[] = [userId]
  const expenseArgs: any[] = [userId]
  const payArgs: any[] = [userId]
  let orderDateFilter = ''
  let expenseDateFilter = ''
  let payDateFilter = ''
  if (startDate) {
    const startIso = startDate.toISOString()
    const endIso = endDate.toISOString()
    orderDateFilter = ' AND createdAt >= ? AND createdAt <= ?'; orderArgs.push(startIso, endIso)
    expenseDateFilter = ' AND date >= ? AND date <= ?'; expenseArgs.push(startIso, endIso)
    payDateFilter = ' AND paymentDate >= ? AND paymentDate <= ?'; payArgs.push(startIso, endIso)
  }

  // Revenue = money actually received on orders (by payment date). Unpaid
  // balances are excluded. Cost = full cost of orders created in the period.
  const orderRevenue = (d.prepare(
    `SELECT COALESCE(SUM(amount),0) as s FROM payments WHERE orderId IN (SELECT id FROM orders WHERE userId=?)${payDateFilter}`
  ).get(...payArgs) as any).s

  const orders = d.prepare(`SELECT * FROM orders WHERE userId=?${orderDateFilter}`).all(...orderArgs) as any[]
  const rxStmt = d.prepare('SELECT * FROM prescriptions WHERE id=?')
  const ltStmt = d.prepare('SELECT baseCost, priceRanges FROM lensTypes WHERE id=?')
  let cogs = 0
  for (const o of orders) {
    if (o.orderCost != null) { cogs += Number(o.orderCost) || 0; continue }
    // Legacy order (no snapshot): estimate lens cost from stored types + rx.
    o.prescription = o.prescriptionId ? rxStmt.get(o.prescriptionId) : null
    o.lensType = o.lensTypeId ? ltStmt.get(o.lensTypeId) : null
    o.vlRightEyeLensType = o.vlRightEyeLensTypeId ? ltStmt.get(o.vlRightEyeLensTypeId) : null
    o.vlLeftEyeLensType = o.vlLeftEyeLensTypeId ? ltStmt.get(o.vlLeftEyeLensTypeId) : null
    o.vpRightEyeLensType = o.vpRightEyeLensTypeId ? ltStmt.get(o.vpRightEyeLensTypeId) : null
    o.vpLeftEyeLensType = o.vpLeftEyeLensTypeId ? ltStmt.get(o.vpLeftEyeLensTypeId) : null
    cogs += effectiveOrderCogs(o)
  }
  const expRow = d.prepare(`SELECT COALESCE(SUM(amount),0) as s FROM expenses WHERE userId=?${expenseDateFilter}`).get(...expenseArgs) as any
  const expenses = expRow?.s || 0
  const grossProfit = orderRevenue - cogs
  return {
    orderRevenue: Math.round(orderRevenue),
    cogs: Math.round(cogs),
    grossProfit: Math.round(grossProfit),
    expenses: Math.round(expenses),
    netProfit: Math.round(grossProfit - expenses),
    orderCount: orders.length,
    filter,
    currency: 'DA',
  }
}

export function getLocalRevenueTimeline(userId: string, filter: string = 'month', startParam?: string, endParam?: string): any[] {
  const d = getDb()
  const now = new Date()

  let startDate: Date
  let endDate = new Date(now)

  switch (filter) {
    case 'today':
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
      break
    case 'week': {
      const day = now.getDay()
      startDate = new Date(now)
      startDate.setDate(now.getDate() - day)
      startDate.setHours(0, 0, 0, 0)
      break
    }
    case 'month':
      startDate = new Date(now.getFullYear(), now.getMonth(), 1)
      break
    case 'custom':
      startDate = startParam ? new Date(startParam) : new Date(now.getFullYear(), now.getMonth(), 1)
      if (endParam) { endDate = new Date(endParam); endDate.setHours(23, 59, 59, 999) }
      break
    default:
      startDate = new Date(now.getFullYear(), now.getMonth() - 2, 1)
      break
  }

  const startIso = startDate.toISOString()
  const endIso = endDate.toISOString()

  const payments = d.prepare(
    `SELECT amount, paymentDate FROM payments
     WHERE (userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?))
       AND paymentDate >= ? AND paymentDate <= ?
     ORDER BY paymentDate ASC`
  ).all(userId, userId, startIso, endIso) as any[]

  const expenses = d.prepare(
    `SELECT amount, date FROM expenses
     WHERE userId=? AND date >= ? AND date <= ?
     ORDER BY date ASC`
  ).all(userId, startIso, endIso) as any[]

  const dayMap = new Map<string, { revenue: number; expenses: number }>()
  const cursor = new Date(startDate)
  while (cursor <= endDate) {
    dayMap.set(cursor.toISOString().slice(0, 10), { revenue: 0, expenses: 0 })
    cursor.setDate(cursor.getDate() + 1)
  }

  for (const p of payments) {
    const key = new Date(p.paymentDate).toISOString().slice(0, 10)
    const entry = dayMap.get(key)
    if (entry) entry.revenue += p.amount
    else dayMap.set(key, { revenue: p.amount, expenses: 0 })
  }
  for (const e of expenses) {
    const key = new Date(e.date).toISOString().slice(0, 10)
    const entry = dayMap.get(key)
    if (entry) entry.expenses += e.amount
    else dayMap.set(key, { revenue: 0, expenses: e.amount })
  }

  return Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, vals]) => ({
      date,
      revenue: Math.round(vals.revenue),
      expenses: Math.round(vals.expenses),
      net: Math.round(vals.revenue - vals.expenses),
    }))
}

export function getLocalRecentActivity(userId: string, limit: number = 10): any[] {
  const d = getDb()
  const orders = d.prepare(
    `SELECT o.*, c.firstName, c.lastName FROM orders o
     LEFT JOIN customers c ON c.id = o.customerId
     WHERE o.userId=? ORDER BY o.createdAt DESC LIMIT ?`
  ).all(userId, limit) as any[]

  const payments = d.prepare(
    `SELECT p.*, o.orderNumber, c.firstName as custFirst, c.lastName as custLast
     FROM payments p
     LEFT JOIN orders o ON o.id = p.orderId
     LEFT JOIN customers c ON c.id = o.customerId
     WHERE p.userId=? OR p.orderId IN (SELECT id FROM orders WHERE userId=?)
     ORDER BY p.createdAt DESC LIMIT ?`
  ).all(userId, userId, limit) as any[]

  const customers = d.prepare(
    `SELECT * FROM customers WHERE userId=? ORDER BY createdAt DESC LIMIT ?`
  ).all(userId, limit) as any[]

  const activities: any[] = []
  for (const o of orders) {
    activities.push({
      type: 'order', date: o.createdAt, data: {
        orderNumber: o.orderNumber, status: o.status,
        customer: `${o.firstName || ''} ${o.lastName || ''}`.trim(),
        amount: o.totalPrice,
      },
    })
  }
  for (const c of customers) {
    activities.push({
      type: 'customer', date: c.createdAt, data: {
        name: `${c.firstName || ''} ${c.lastName || ''}`.trim(),
        phone: c.phone,
      },
    })
  }
  for (const p of payments) {
    activities.push({
      type: 'payment', date: p.createdAt, data: {
        amount: p.amount, method: p.paymentMethod,
        orderNumber: p.orderNumber,
        customer: `${p.custFirst || ''} ${p.custLast || ''}`.trim(),
      },
    })
  }

  activities.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
  return activities.slice(0, limit)
}
