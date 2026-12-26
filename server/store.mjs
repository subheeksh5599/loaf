import { DatabaseSync } from "node:sqlite";

/** A rebuildable index of the contract's events. The contract stays the source of truth. */
export function createStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, domain TEXT NOT NULL, sender TEXT NOT NULL, number INTEGER,
      token TEXT NOT NULL, amount TEXT NOT NULL, status TEXT NOT NULL, recipient TEXT, deadline INTEGER,
      created_at INTEGER NOT NULL, created_tx TEXT NOT NULL, settled_at INTEGER, settled_tx TEXT, problem TEXT, ref TEXT NOT NULL DEFAULT '');
    CREATE INDEX IF NOT EXISTS by_order ON payments (domain, ref);
    CREATE INDEX IF NOT EXISTS by_domain ON payments (domain, created_at);
    CREATE INDEX IF NOT EXISTS by_sender ON payments (sender, created_at);
    CREATE INDEX IF NOT EXISTS by_status ON payments (status, deadline);
    CREATE TABLE IF NOT EXISTS checks (domain TEXT PRIMARY KEY, next_at INTEGER NOT NULL, tries INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS announced (domain TEXT PRIMARY KEY, address TEXT NOT NULL, ready_at INTEGER NOT NULL, changed INTEGER NOT NULL,
      settled INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sponsored (id TEXT PRIMARY KEY, xdr TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sponsored_at ON sponsored (at);
  `);
  const heldId = (sender, number) => `${sender}:${number}`;
  const q = {
    get: db.prepare("SELECT v FROM meta WHERE k = ?"),
    set: db.prepare("INSERT INTO meta VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v"),
    add: db.prepare("INSERT OR IGNORE INTO payments (id, kind, domain, sender, number, token, amount, status, recipient, deadline, created_at, created_tx, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"),
    settle: db.prepare("UPDATE payments SET status = ?, recipient = ?, settled_at = ?, settled_tx = ?, problem = NULL WHERE id = ? AND status = 'waiting'"),
    one: db.prepare("SELECT * FROM payments WHERE id = ?"),
    domain: db.prepare("SELECT * FROM payments WHERE domain = ? ORDER BY created_at DESC LIMIT 100"),
    sender: db.prepare("SELECT * FROM payments WHERE sender = ? ORDER BY created_at DESC LIMIT 100"),
    recent: db.prepare("SELECT * FROM payments ORDER BY created_at DESC LIMIT ?"),
    order: db.prepare("SELECT * FROM payments WHERE domain = ? AND ref = ? ORDER BY created_at DESC LIMIT 100"),
    unclaimed: db.prepare("SELECT domain, token, amount, deadline FROM payments WHERE status = 'waiting' AND deadline > ? LIMIT 5000"),
    problem: db.prepare("UPDATE payments SET problem = ? WHERE id = ?"),
    overdue: db.prepare("SELECT * FROM payments WHERE status = 'waiting' AND deadline <= ? ORDER BY deadline LIMIT 20"),
    due: db.prepare(`SELECT DISTINCT p.domain, COALESCE(c.tries, 0) AS tries FROM payments p LEFT JOIN checks c USING (domain)
      WHERE p.status = 'waiting' AND p.deadline > ?1 AND COALESCE(c.next_at, 0) <= ?1 ORDER BY COALESCE(c.next_at, 0) LIMIT 20`),
    claimable: db.prepare("SELECT * FROM payments WHERE status = 'waiting' AND domain = ? AND deadline > ? ORDER BY created_at LIMIT 50"),
    check: db.prepare("INSERT INTO checks VALUES (?, ?, ?) ON CONFLICT (domain) DO UPDATE SET next_at = excluded.next_at, tries = excluded.tries"),
  };
  const sponsored = {
    get: db.prepare("SELECT xdr FROM sponsored WHERE id = ?"),
    add: db.prepare("INSERT INTO sponsored VALUES (?, ?, ?)"),
    count: db.prepare("SELECT COUNT(*) AS n FROM sponsored WHERE at > ?"),
  };
  const announced = {
    set: db.prepare("INSERT INTO announced (domain, address, ready_at, changed, next_at) VALUES (?1, ?2, ?3, ?4, ?3 + 2) ON CONFLICT (domain) DO UPDATE SET address = excluded.address, ready_at = excluded.ready_at, changed = excluded.changed, settled = 0, next_at = excluded.next_at"),
    get: db.prepare("SELECT * FROM announced WHERE domain = ?"),
    // Given up after three days: the owner took the record away.
    unsettled: db.prepare("SELECT domain FROM announced WHERE settled = 0 AND next_at <= ?1 AND ready_at > ?1 - 259200 ORDER BY next_at LIMIT 10"),
    mark: db.prepare("UPDATE announced SET settled = ?, next_at = ? WHERE domain = ?"),
  };
  return {
    announce: (domain, address, readyAt, changed) => announced.set.run(domain, address, readyAt, changed ? 1 : 0),
    announced: (domain) => announced.get.get(domain),
    unsettled: (now) => announced.unsettled.all(now),
    markSettled: (domain, settled, next) => announced.mark.run(settled ? 1 : 0, next, domain),
    byOrder: (domain, order) => q.order.all(domain, order),
    unclaimed: (now) => q.unclaimed.all(now),
    sponsored: (id) => sponsored.get.get(id)?.xdr,
    saveSponsored: (id, xdr, at) => sponsored.add.run(id, xdr, at),
    sponsoredSince: (at) => sponsored.count.get(at).n,
    meta: (k) => q.get.get(k)?.v,
    setMeta: (k, v) => q.set.run(k, String(v)),
    held: (e) => q.add.run(heldId(e.from, e.number), "held", e.domain, e.from, e.number, e.token, e.amount, "waiting", null, e.deadline, e.at, e.tx, e.order ?? ""),
    paid: (e) => q.add.run(e.id, "paid", e.domain, e.from, null, e.token, e.amount, "paid", e.to, null, e.at, e.tx, e.order ?? ""),
    settle: (e, status) => q.settle.run(status, e.to ?? e.from, e.at, e.tx, heldId(e.from, e.number)),
    payment: (sender, number) => q.one.get(heldId(sender, number)),
    byDomain: (d) => q.domain.all(d),
    bySender: (s) => q.sender.all(s),
    recent: (n) => q.recent.all(n),
    problem: (sender, number, text) => q.problem.run(text, heldId(sender, number)),
    overdue: (now) => q.overdue.all(now),
    due: (now) => q.due.all(now),
    claimable: (d, now) => q.claimable.all(d, now),
    checked: (d, next, tries) => q.check.run(d, next, tries),
    transaction(fn) {
      db.exec("BEGIN");
      try { fn(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    close: () => db.close(),
  };
}
