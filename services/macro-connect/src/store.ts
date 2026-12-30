// Durable state. Tokens are stored as digests. Sealed envelopes, link secrets
// and device tokens are never written.
import { Database } from 'bun:sqlite';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { ensure, iso, same, type Device } from './protocol';

const APPLICATION_ID = 0x4d434e54; // MCNT
const MIGRATIONS = [`
CREATE TABLE service(id INTEGER PRIMARY KEY CHECK (id = 1), origin TEXT NOT NULL, account_origin TEXT NOT NULL) STRICT;
CREATE TABLE machines(machine_id TEXT PRIMARY KEY, signing_key TEXT NOT NULL UNIQUE) STRICT;
-- Rows are never deleted: a revoked identifier or key stays revoked.
CREATE TABLE instances(
  instance_id TEXT PRIMARY KEY, association_id TEXT NOT NULL UNIQUE, account_id TEXT NOT NULL,
  machine_id TEXT NOT NULL REFERENCES machines, space_id TEXT NOT NULL,
  signing_key TEXT NOT NULL UNIQUE, encryption_key TEXT NOT NULL UNIQUE,
  binding TEXT NOT NULL, associated_at INTEGER NOT NULL, revoked_at INTEGER) STRICT;
CREATE UNIQUE INDEX active_space ON instances(space_id) WHERE revoked_at IS NULL;
CREATE INDEX instance_machine ON instances(machine_id);
-- A used offer keeps its receipt, which a device may ask for again much later.
CREATE TABLE offers(
  association_id TEXT PRIMARY KEY, offer TEXT NOT NULL, digest TEXT NOT NULL, token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL, refusals INTEGER NOT NULL DEFAULT 0,
  instance_id TEXT REFERENCES instances, receipt TEXT, delivery_id TEXT, request TEXT,
  CHECK ((instance_id IS NULL) = (receipt IS NULL))) STRICT;
CREATE INDEX offer_expiry ON offers(expires_at);
CREATE TABLE device_rights(
  instance_id TEXT NOT NULL REFERENCES instances, session_id TEXT NOT NULL, device_id TEXT NOT NULL,
  rights TEXT NOT NULL, PRIMARY KEY (instance_id, session_id, device_id)) STRICT;
CREATE TABLE service_sessions(
  token_hash TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances,
  generation TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE INDEX session_instance ON service_sessions(instance_id);
CREATE TABLE receipts(
  instance_id TEXT NOT NULL REFERENCES instances, operation_id TEXT NOT NULL,
  receipt TEXT NOT NULL, PRIMARY KEY (instance_id, operation_id)) STRICT;
CREATE TABLE revocations(
  instance_id TEXT NOT NULL REFERENCES instances, sequence INTEGER NOT NULL, mandate_id TEXT NOT NULL,
  item TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (instance_id, sequence)) STRICT;
CREATE INDEX revoked_mandate ON revocations(instance_id, mandate_id);
CREATE TABLE withdrawn_accounts(account_id TEXT PRIMARY KEY, withdrawn_at INTEGER NOT NULL) STRICT;
`, `
ALTER TABLE instances ADD COLUMN acknowledged_at INTEGER
  CHECK (acknowledged_at IS NULL OR (revoked_at IS NOT NULL AND acknowledged_at >= revoked_at));
`, `ALTER TABLE offers ADD COLUMN previous TEXT REFERENCES instances(instance_id);`, `
CREATE TABLE account_deletions(
  account_id TEXT PRIMARY KEY REFERENCES withdrawn_accounts(account_id),
  confirmed_at INTEGER NOT NULL CHECK (confirmed_at > 0)) STRICT;`];

export interface Instance { binding: Wire; associatedAt: number; revokedAt: number | null; acknowledgedAt: number | null }
export interface Offer {
  previous: string | null;
  offer: Wire; digest: string; tokenHash: string; expiresAt: number; refusals: number;
  receipt: Wire | null; deliveryId: string | null; request: Wire | null;
}
/** Instances of the account, with what each server confirmed. */
export interface Withdrawal { withdrawnAt: number; instances: Instance[] }
type Row = Record<string, any>;
const json = (value: string | null) => value === null ? null : JSON.parse(value) as Wire;
const instance = (row: Row): Instance => ({ binding: json(row.binding)!, associatedAt: row.associated_at, revokedAt: row.revoked_at, acknowledgedAt: row.acknowledged_at });

export class Store {
  private readonly db: Database;
  private lock?: Database;

  /** With `origins`, open for the service: create or migrate, and hold the
   * database alone. Without, open an existing database for administration. */
  constructor(path: string, origins?: { origin: string; accountOrigin: string }) {
    if (origins) {
      // Deliveries live in the memory of one process, so a second one would lose
      // them. SQLite drops this lock with the process, even after a crash.
      this.lock = new Database(`${path}.lock`);
      try { this.lock.run('BEGIN EXCLUSIVE'); } catch {
        this.lock.close();
        throw new Error('This database is already used by another Macro Connect process');
      }
    }
    try {
      this.db = new Database(path, { create: !!origins, readwrite: true, strict: true });
    } catch (error) { this.lock?.close(); throw error; }
    try {
      this.db.run('PRAGMA busy_timeout = 5000');
      this.db.run('PRAGMA foreign_keys = ON');
      const pragma = (name: string) => Object.values(this.get(`PRAGMA ${name}`)!)[0] as number;
      const application = pragma('application_id');
      const version = pragma('user_version');
      const empty = application === 0 && version === 0 && !this.get('SELECT 1 FROM sqlite_schema');
      if (!(application === APPLICATION_ID || (origins && empty))) throw new Error('Not a Macro Connect database');
      if (version > MIGRATIONS.length || (!origins && version !== MIGRATIONS.length)) throw new Error('Unsupported database version');
      if (origins) {
        this.db.run('PRAGMA journal_mode = WAL');
        this.write(() => {
          for (const migration of MIGRATIONS.slice(version)) this.db.run(migration);
          this.db.run(`PRAGMA application_id = ${APPLICATION_ID}`);
          this.db.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
          this.run('INSERT OR IGNORE INTO service VALUES (1, ?, ?)', origins.origin, origins.accountOrigin);
          // Bindings, proofs and account identifiers only mean something there.
          const known = this.get('SELECT origin, account_origin FROM service')!;
          if (known.origin !== origins.origin || known.account_origin !== origins.accountOrigin) {
            throw new Error('This database belongs to another relay or account origin');
          }
          this.revokeWithdrawn();
        });
      }
      this.db.run('PRAGMA synchronous = FULL');
    } catch (error) { this.close(); throw error; }
  }

  close() {
    this.db.close();
    this.lock?.close();
  }

  /** One immediate transaction. `work` must stay synchronous. */
  write<T>(work: () => T): T { return this.db.transaction(work).immediate(); }

  private get(sql: string, ...values: any[]) { return this.db.query(sql).get(...values) as Row | null; }
  private all(sql: string, ...values: any[]) { return this.db.query(sql).all(...values) as Row[]; }
  private run(sql: string, ...values: any[]) { return this.db.query(sql).run(...values).changes; }

  // Offers

  offer(id: string): Offer | null {
    const row = this.get('SELECT * FROM offers WHERE association_id = ?', id);
    return row && { previous: row.previous, offer: json(row.offer)!, digest: row.digest, tokenHash: row.token_hash, expiresAt: row.expires_at, refusals: row.refusals,
      receipt: json(row.receipt), deliveryId: row.delivery_id, request: json(row.request) };
  }
  /** Forget what an expired offer no longer needs. */
  purgeOffers(now: number) {
    this.run('DELETE FROM offers WHERE expires_at <= ? AND instance_id IS NULL', now);
    this.run('UPDATE offers SET request = NULL, delivery_id = NULL WHERE expires_at <= ? AND request IS NOT NULL', now);
  }
  openOffers() { return this.get('SELECT count(*) AS total FROM offers WHERE instance_id IS NULL')!.total as number; }
  saveOffer(offer: Wire, digest: string, hash: string, previous: string | null) {
    this.run(`INSERT INTO offers(association_id, offer, digest, token_hash, expires_at, previous) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(association_id) DO UPDATE SET token_hash = excluded.token_hash`,
    offer.association_id, JSON.stringify(offer), digest, hash, Date.parse(offer.expires_at), previous);
  }
  refuseOffer(id: string) { this.run('UPDATE offers SET refusals = refusals + 1 WHERE association_id = ?', id); }

  // Instances

  machineKey(id: string) { return this.get('SELECT signing_key FROM machines WHERE machine_id = ?', id)?.signing_key as string | undefined; }
  instance(id: string): Instance | null {
    const row = this.get('SELECT * FROM instances WHERE instance_id = ?', id);
    return row && instance(row);
  }
  instances(): Instance[] { return this.all('SELECT * FROM instances ORDER BY associated_at').map(instance); }
  /** Every active binding that could conflict with this one. */
  relatedBindings(binding: Wire): Wire[] {
    const ids = [binding.machine_id, binding.space_id, binding.instance_id];
    const keys = [binding.machine_signing_public_key, binding.instance_signing_public_key, binding.instance_encryption_public_key];
    return this.all(`SELECT binding FROM instances JOIN machines USING (machine_id) WHERE revoked_at IS NULL AND (
      machine_id IN (?1, ?2, ?3) OR space_id IN (?1, ?2, ?3) OR instance_id IN (?1, ?2, ?3)
      OR machines.signing_key IN (?4, ?5, ?6) OR instances.signing_key IN (?4, ?5, ?6) OR encryption_key IN (?4, ?5, ?6))`, ...ids, ...keys)
      .map(row => json(row.binding)!);
  }
  /** With the keys of a revoked server, its owner could open the new one. */
  retiredKey(keys: string[]) {
    return keys.some(key => this.get('SELECT 1 FROM instances WHERE revoked_at IS NOT NULL AND ? IN (signing_key, encryption_key)', key));
  }
  associate(binding: Wire, rights: Wire, receipt: Wire, delivery: { id: string; request: Wire }, now: number) {
    // Another process may have withdrawn the account since the session was checked.
    ensure(!this.isWithdrawn(binding.account_id), 'forbidden');
    this.run('INSERT OR IGNORE INTO machines VALUES (?, ?)', binding.machine_id, binding.machine_signing_public_key);
    ensure(this.machineKey(binding.machine_id) === binding.machine_signing_public_key, 'identity_mismatch');
    this.run('INSERT INTO instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)', binding.instance_id, binding.association_id, binding.account_id,
      binding.machine_id, binding.space_id, binding.instance_signing_public_key, binding.instance_encryption_public_key, JSON.stringify(binding), now);
    this.saveRights(rights);
    this.run('UPDATE offers SET instance_id = ?, receipt = ?, delivery_id = ?, request = ? WHERE association_id = ?',
      binding.instance_id, JSON.stringify(receipt), delivery.id, JSON.stringify(delivery.request), binding.association_id);
  }
  /** Final. Keeps the first date. */
  revokeInstance(id: string, now: number) {
    return this.write(() => {
      this.run('UPDATE instances SET revoked_at = ? WHERE instance_id = ? AND revoked_at IS NULL', now, id);
      this.run('DELETE FROM service_sessions WHERE instance_id = ?', id);
      return this.instance(id)?.revokedAt ?? null;
    });
  }

  /** Called after checking the signed withdrawal in the same transaction. */
  acknowledge(id: string, now: number) {
    this.run('UPDATE instances SET acknowledged_at = ? WHERE instance_id = ? AND revoked_at IS NOT NULL AND acknowledged_at IS NULL', now, id);
  }

  // Rights of the devices, as last published by the instance

  rights(instanceId: string, device: Pick<Device, 'session_id' | 'device_id'>): Wire | null {
    return json(this.get('SELECT rights FROM device_rights WHERE instance_id = ? AND session_id = ? AND device_id = ?',
      instanceId, device.session_id, device.device_id)?.rights ?? null);
  }
  private saveRights(rights: Wire) {
    this.run('INSERT OR REPLACE INTO device_rights VALUES (?, ?, ?, ?)', rights.instance_id, rights.session_id, rights.device_id, JSON.stringify(rights));
  }
  publishRights(rights: Wire) {
    const known = this.rights(rights.instance_id, rights as Device);
    ensure(!known || rights.generation > known.generation || same(rights, known), 'stale_rights');
    this.saveRights(rights);
  }

  // Service sessions

  session(hash: string) {
    return this.get(`SELECT instance_id, generation, expires_at FROM service_sessions JOIN instances USING (instance_id)
      WHERE token_hash = ? AND revoked_at IS NULL`, hash) as { instance_id: string; generation: string; expires_at: number } | null;
  }
  /** A renewal keeps the session of the same generation until it expires. */
  openSession(instanceId: string, generation: string, hash: string, now: number, expires: number) {
    this.run('DELETE FROM service_sessions WHERE expires_at <= ? OR (instance_id = ? AND generation <> ?)', now, instanceId, generation);
    this.run('INSERT INTO service_sessions VALUES (?, ?, ?, ?)', hash, instanceId, generation, expires);
  }

  // Mandates

  receipt(instanceId: string, operationId: string) {
    return json(this.get('SELECT receipt FROM receipts WHERE instance_id = ? AND operation_id = ?', instanceId, operationId)?.receipt ?? null);
  }
  private saveReceipt(receipt: Wire) {
    this.run('INSERT OR REPLACE INTO receipts VALUES (?, ?, ?)', receipt.instance_id, receipt.operation_id, JSON.stringify(receipt));
  }
  lastSequence(instanceId: string) {
    return this.get('SELECT coalesce(max(sequence), 0) AS last FROM revocations WHERE instance_id = ?', instanceId)!.last as number;
  }
  revocations(instanceId: string, after: number, limit: number): Wire[] {
    return this.all('SELECT item FROM revocations WHERE instance_id = ? AND sequence > ? ORDER BY sequence LIMIT ?', instanceId, after, limit)
      .map(row => json(row.item)!);
  }
  isRevoked(instanceId: string, mandateId: string) {
    return !!this.get('SELECT 1 FROM revocations WHERE instance_id = ? AND mandate_id = ?', instanceId, mandateId);
  }
  revokeMandate(mandate: Wire, receipt: Wire) {
    const sequence = this.lastSequence(receipt.instance_id) + 1;
    const item = { sequence, operation_id: receipt.operation_id, ...mandate, revoked_at: receipt.recorded_at };
    this.run('INSERT INTO revocations(instance_id, sequence, mandate_id, item) VALUES (?, ?, ?, ?)',
      receipt.instance_id, sequence, mandate.mandate_id, JSON.stringify(item));
    this.saveReceipt(receipt);
  }
  /** Only the instance, through `applied_through_sequence`, confirms an effect. */
  confirmRevocations(instanceId: string, through: number, now: number) {
    const applied = iso(now);
    for (const row of this.all('SELECT item FROM revocations WHERE instance_id = ? AND applied = 0 AND sequence <= ?', instanceId, through)) {
      const { sequence, operation_id, mandate_id, mandate_revision, deployment_id } = json(row.item)!;
      this.saveReceipt({ ...this.receipt(instanceId, operation_id)!, state: 'applied', completed_at: applied,
        result: { mandate_id, mandate_revision, deployment_id, revocation_sequence: sequence, applied_at: applied } });
      this.run('UPDATE revocations SET applied = 1 WHERE instance_id = ? AND sequence = ?', instanceId, sequence);
    }
  }

  // Accounts

  /** Final. Keeps the first dates. Each personal server learns it through the
   * signed `/revocation` of its own instance, which outlives its sessions. */
  withdrawAccount(id: string, now: number, reason: 'withdrawal' | 'confirmed-deletion' = 'withdrawal'): Withdrawal {
    return this.write(() => {
      this.run('INSERT OR IGNORE INTO withdrawn_accounts VALUES (?, ?)', id, now);
      // A withdrawal alone never authorizes purging data, even after migration.
      if (reason === 'confirmed-deletion') this.run('INSERT OR IGNORE INTO account_deletions VALUES (?, ?)', id, now);
      this.revokeWithdrawn();
      return {
        withdrawnAt: this.get('SELECT withdrawn_at FROM withdrawn_accounts WHERE account_id = ?', id)!.withdrawn_at,
        instances: this.all('SELECT * FROM instances WHERE account_id = ? ORDER BY associated_at, instance_id', id).map(instance),
      };
    });
  }
  /** A withdrawn account keeps no active instance. Also run at startup, for the
   * accounts withdrawn before this rule. The date is that of the withdrawal, but
   * never earlier than the association. */
  private revokeWithdrawn() {
    this.run(`UPDATE instances SET revoked_at = max(associated_at, (SELECT withdrawn_at FROM withdrawn_accounts WHERE account_id = instances.account_id))
      WHERE revoked_at IS NULL AND account_id IN (SELECT account_id FROM withdrawn_accounts)`);
    this.run(`DELETE FROM service_sessions WHERE instance_id IN
      (SELECT instance_id FROM instances JOIN withdrawn_accounts USING (account_id))`);
  }
  deletionConfirmedAt(id: string): number | null {
    return this.get('SELECT confirmed_at FROM account_deletions WHERE account_id = ?', id)?.confirmed_at ?? null;
  }
  isWithdrawn(id: string) { return !!this.get('SELECT 1 FROM withdrawn_accounts WHERE account_id = ?', id); }
}
