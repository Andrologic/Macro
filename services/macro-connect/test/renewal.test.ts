// Renewal of the rights of a space while Desktop is away. The clock is
// controlled, the exchanges are real HTTPS, and the side of the instance applies
// the rules of the contract, as the Rust producer does.
import { afterEach, expect, test } from 'bun:test';
import type { Wire } from '../../../contracts/macro-pilot/v2/macro-server/rules.mjs';
import { macroServerContract as rules } from '../../../contracts/macro-pilot/v2/macro-server/validate.mjs';
import { Store } from '../src/store';
import { contract, Harness, id, iso, type Associated } from './support';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let connect: Harness;
afterEach(async () => {
  await connect.stop();
  expect(connect.failures).toEqual([]);
});

/** What the instance keeps in its own database. */
class Space {
  token = '';
  sequence = 0;
  readonly mandate: Wire;
  readonly rights;
  constructor(readonly target: Associated) {
    const { account_id, instance_id, space_id } = target.binding;
    const validated = Date.parse(target.receipt.recorded_at);
    this.mandate = { mandate_id: id('mandate'), revision: 1, account_id, instance_id, space_id, deployment_id: id('deployment'), deployment_revision: 1,
      plan_sha256: 'a'.repeat(64), state: 'active', validated_at: iso(validated), expires_at: iso(validated + DAY), revoked_at: null, applied_through_sequence: 0 };
    this.rights = { relay_origin: connect.origin, account_id, instance_id, space_id, rights_generation: 1, rights_validated_at_ms: validated };
  }
  async open() { this.token = await connect.open(this.target); }
  body(change: Wire = {}): Wire {
    const { mandate_id, revision, deployment_id, deployment_revision, plan_sha256 } = this.mandate;
    return { mandate_id, mandate_revision: revision, deployment_id, deployment_revision, plan_sha256, applied_through_sequence: this.sequence,
      space_rights: { space_id: this.rights.space_id, rights_generation: 1 }, ...change };
  }
  send(operation: string, body: Wire) { return connect.send(`${this.target.path}/messages`, connect.request(this.target, operation, body), this.token); }
  async validate(change: Wire = {}) { return this.send('mandate.validate', this.body(change)); }
  /** Revocations, then one renewal. Only an admitted answer changes a date. */
  async renew(): Promise<string | null> {
    await this.open();
    const page = (await this.send('mandate.sync', { after_sequence: this.sequence, applied_through_sequence: this.sequence })).body.result;
    this.sequence = page.through_sequence;
    if (page.revocations.some((item: Wire) => item.mandate_id === this.mandate.mandate_id)) this.mandate.state = 'revoked';
    const request = connect.request(this.target, 'mandate.validate', this.body());
    const requestStartedAt = connect.now();
    const response = (await connect.send(`${this.target.path}/messages`, request, this.token)).body;
    if (response.type !== 'response') return response.code;
    const state = { requestStartedAt, now: connect.now(), appliedThroughSequence: this.sequence };
    const mandate = rules.admitMandateValidation(this.mandate, request, response, state);
    const rights = rules.admitSpaceRightsValidation(this.rights, request, response, { ...state, relayOrigin: connect.origin, lastObservedAt: requestStartedAt });
    if (!mandate.valid || !rights.valid) return mandate.code ?? rights.code;
    Object.assign(this.mandate, mandate.mandate);
    this.rights.rights_validated_at_ms = rights.rights_validated_at_ms;
    return null;
  }
  /** The space alone, without any mandate. */
  alone(change: Wire = {}) {
    return connect.send(`${this.target.path}/space-rights`, { contract, applied_through_sequence: this.sequence,
      space_rights: { space_id: this.rights.space_id, rights_generation: 1 }, ...change }, this.token);
  }
  /** Both authorizations of a departure, at a time given to the millisecond. */
  departs(now: number) {
    const { mandate_id, revision, state, validated_at, expires_at, revoked_at, applied_through_sequence, ...scope } = this.mandate;
    return rules.evaluateDeparture(this.mandate, { scope, now, lastObservedAt: now }).valid && now < this.rights.rights_validated_at_ms + DAY;
  }
}

async function associated(options: ConstructorParameters<typeof Harness>[0] = { status: true }) {
  connect = new Harness(options);
  const target = await connect.associate();
  connect.status.states.set(target.binding.account_id, 'active');
  // Desktop goes away: from here, no device session of the account exists.
  connect.accounts.sessions.clear();
  connect.accounts.requests.length = 0;
  const space = new Space(target);
  await space.open();
  return space;
}

test('without a source of account status, nothing is announced nor dated', async () => {
  const space = await associated({});
  expect((await connect.send('')).body).toEqual({ contracts: [contract], extensions: ['macro-server-account-deletion-1', 'macro-server-device-rights-1'] });
  expect((await space.validate()).body.code).toBe('forbidden');
  expect((await space.alone()).status).toBe(403);
  const alone = (await space.validate({ space_rights: undefined })).body;
  expect(alone.type).toBe('response');
  expect(alone.result.space_rights).toBeUndefined();
  expect(connect.status.questions).toEqual([]);
});

test('three weeks without Desktop, then exactly 24 hours without the source', async () => {
  const space = await associated();
  expect((await connect.send('')).body).toEqual({ contracts: [contract], extensions: ['macro-server-account-deletion-1', 'macro-server-device-rights-1', 'macro-server-space-rights-1', 'macro-server-space-renewal-1'] });
  const start = connect.now();
  let renewals = 0;
  for (; connect.now() < start + 21 * DAY; connect.skew += 3 * HOUR) {
    const before = connect.now();
    expect(space.departs(before)).toBe(true);
    expect(await space.renew()).toBeNull();
    expect(space.rights.rights_validated_at_ms).toBeGreaterThanOrEqual(before);
    if (++renewals % 40 === 0) await connect.restart();
  }
  expect(connect.accounts.requests).toEqual([]);
  expect(connect.status.questions).toHaveLength(renewals);

  const last = space.rights.rights_validated_at_ms;
  expect(last).toBeGreaterThan(start + 20 * DAY);
  connect.status.override = () => new Response(null, { status: 503 });
  for (const elapsed of [HOUR, 12 * HOUR, 23 * HOUR]) {
    connect.skew += last + elapsed - connect.now();
    expect(await space.renew()).toBe('unavailable');
    expect(space.rights.rights_validated_at_ms).toBe(last);
  }
  expect(space.departs(last + DAY - 1)).toBe(true);
  expect(space.departs(last + DAY)).toBe(false);
  // Neither a session, nor a synchronization, nor a restart gives time back.
  connect.skew += last + DAY - connect.now();
  await connect.restart();
  expect(await space.renew()).toBe('unavailable');
  expect(space.departs(connect.now())).toBe(false);
  connect.status.override = null;
  expect(await space.renew()).toBeNull();
  expect(space.departs(connect.now())).toBe(true);
}, 60_000);

test('no proof, no renewal: any other answer of the source is a refusal', async () => {
  const space = await associated();
  const answers: Record<string, (answer: Wire) => Response | Promise<Response>> = {
    status: () => new Response(null, { status: 500 }), refused: () => new Response(null, { status: 401 }), unknown: () => new Response(null, { status: 404 }),
    text: () => new Response('active'), large: answer => Response.json({ ...answer, padding: 'x'.repeat(70_000) }),
    redirect: () => Response.redirect(`${connect.status.origin}/other`, 307),
    account: answer => Response.json({ ...answer, account_id: id('account') }), replay: answer => Response.json({ ...answer, request_id: id('request') }),
    contract: answer => Response.json({ ...answer, contract: 'macro-account-status-2' }), state: answer => Response.json({ ...answer, state: 'suspended' }),
    boolean: answer => Response.json({ ...answer, state: true }), field: answer => Response.json({ ...answer, note: 'x' }),
    undated: answer => Response.json({ ...answer, observed_at: undefined }), invalid: answer => Response.json({ ...answer, observed_at: '2026-99-99T00:00:00Z' }),
    old: answer => Response.json({ ...answer, observed_at: iso(connect.now() - 2 * MINUTE) }),
    future: answer => Response.json({ ...answer, observed_at: iso(connect.now() + 2 * MINUTE) }),
  };
  for (const [name, answer] of Object.entries(answers)) {
    connect.status.override = answer;
    expect([name, (await space.validate()).body]).toMatchObject([name, { type: 'error', code: 'unavailable', retryable: true }]);
    // The mandate alone needs the same proof.
    expect([name, (await space.validate({ space_rights: undefined })).body.code]).toEqual([name, 'unavailable']);
  }
  connect.status.override = null;
  connect.status.states.set(space.target.binding.account_id, 'inactive');
  expect((await space.validate()).body).toMatchObject({ type: 'error', code: 'forbidden', retryable: false });
  // The refusal is not remembered: the source decides each time.
  connect.status.states.set(space.target.binding.account_id, 'active');
  expect((await space.validate()).body.type).toBe('response');
  expect(connect.dump()).not.toContain(connect.status.credential);
});

test('the delay starts at the state that the source read, never after the question', async () => {
  const space = await associated();
  connect.skew += HOUR;
  await space.open();
  const observed = connect.now() - 30_000;
  connect.status.override = answer => Response.json({ ...answer, observed_at: iso(observed) });
  const { result } = (await space.validate()).body;
  expect(result.validated_at).toBe(iso(observed));
  expect(result.expires_at).toBe(iso(observed + DAY));
  expect(result.space_rights).toEqual({ account_id: space.rights.account_id, instance_id: space.rights.instance_id, space_id: space.rights.space_id,
    rights_generation: 1, validated_at: iso(observed), applied_through_sequence: 0 });
  // A slow source, or one with a clock ahead, gives no additional time.
  const asked = connect.now();
  connect.status.override = answer => { connect.skew += 10_000; return Response.json({ ...answer, observed_at: iso(connect.now() + 20_000) }); };
  const slow = Date.parse((await space.validate()).body.result.validated_at);
  expect(slow).toBeGreaterThanOrEqual(asked);
  expect(slow).toBeLessThan(asked + 5_000);
});

test('known revocations come before the source, and one recorded meanwhile wins', async () => {
  const space = await associated();
  const { target } = space;
  const login = connect.accounts.open(target.binding.account_id);
  // The rights belong to the first session, so the revocation comes from it.
  const session = connect.accounts.sessions.get(login.token)!;
  Object.assign(session.device_session, { device_id: target.device.device_id, ref: { ...session.device_session.ref, session_id: target.device.session_id } });
  const revoke = async (mandate_id: string) => {
    const answer = await connect.message(login, connect.command(target, 'mandate.revoke',
      { operation_id: id('operation'), mandate_id, mandate_revision: 1, deployment_id: space.mandate.deployment_id }));
    expect(answer.body.type).toBe('response');
  };
  await revoke(id('mandate'));
  expect((await space.validate()).body.code).toBe('revocations_pending');
  expect(connect.status.questions).toEqual([]);
  expect(await space.renew()).toBeNull();
  expect(space.sequence).toBe(1);

  const before = { ...space.rights };
  connect.status.override = async answer => { await revoke(space.mandate.mandate_id); return Response.json(answer); };
  expect((await space.validate()).body.code).toBe('revocations_pending');
  connect.status.override = null;
  const asked = connect.status.questions.length;
  expect(await space.renew()).toBe('mandate_revoked');
  expect(connect.status.questions).toHaveLength(asked);
  expect(space.rights).toEqual(before);
  expect(space.departs(connect.now())).toBe(false);
});

test('a withdrawal or a revoked instance during the question refuses the renewal', async () => {
  const space = await associated();
  const other = await connect.associate();
  connect.status.states.set(other.binding.account_id, 'active');
  const second = new Space(other);
  await second.open();
  const admin = new Store(connect.database);
  try {
    connect.status.override = answer => { admin.revokeInstance(other.binding.instance_id, connect.now()); return Response.json(answer); };
    expect((await second.validate()).status).toBe(401);
    connect.status.override = answer => { admin.withdrawAccount(space.target.binding.account_id, connect.now()); return Response.json(answer); };
    expect((await space.validate()).status).toBe(401);
  } finally { admin.close(); }
  connect.status.override = null;
  // A local withdrawal is final, even if the source still says active.
  const asked = connect.status.questions.length;
  expect((await space.validate()).status).toBe(401);
  expect(connect.status.questions).toHaveLength(asked);
});

test('the proof covers the space and generation of this association only', async () => {
  const space = await associated();
  const other = await connect.associate();
  const asked = connect.status.questions.length;
  expect((await space.validate({ space_rights: { space_id: other.binding.space_id, rights_generation: 1 } })).status).toBe(404);
  expect((await space.validate({ space_rights: { space_id: space.rights.space_id, rights_generation: 2 } })).body.code).toBe('stale_rights');
  expect(connect.status.questions).toHaveLength(asked);
  // The rights of a device have their own generation, and dating the space leaves them alone.
  await connect.publish(space.target, space.token, { generation: 2, state: 'revoked', permissions: [] });
  expect(await space.renew()).toBeNull();
});

test('a space without a mandate is dated by the same authority, even after more than 24 hours', async () => {
  const space = await associated();
  const { account_id, instance_id, space_id } = space.rights;
  connect.skew += 3 * DAY;
  await connect.restart();
  await space.open();
  const asked = connect.now();
  const { status, body } = await space.alone();
  expect(status).toBe(200);
  expect(body).toEqual({ contract, space_rights: { account_id, instance_id, space_id, rights_generation: 1, validated_at: expect.any(String), applied_through_sequence: 0 } });
  expect(Date.parse(body.space_rights.validated_at)).toBeGreaterThanOrEqual(asked);
  expect(connect.status.questions).toEqual([account_id]);
  // The mandate keeps its own date: the space alone allows no departure.
  space.rights.rights_validated_at_ms = Date.parse(body.space_rights.validated_at);
  expect(space.departs(connect.now())).toBe(false);

  const observed = connect.now() - 30_000;
  connect.status.override = answer => Response.json({ ...answer, observed_at: iso(observed) });
  expect((await space.alone()).body.space_rights.validated_at).toBe(iso(observed));
  connect.status.override = () => new Response(null, { status: 503 });
  expect((await space.alone()).status).toBe(503);
  connect.status.override = null;
  connect.status.states.set(account_id, 'inactive');
  expect((await space.alone()).status).toBe(403);
  // An inactive answer is not a withdrawal.
  connect.status.states.set(account_id, 'active');
  expect((await space.alone()).status).toBe(200);
  expect(connect.accounts.requests).toEqual([]);
});

test('the proof of a space alone keeps every other refusal, before and after the question', async () => {
  const space = await associated();
  const other = await connect.associate();
  const { space_id } = space.rights;
  const code = async (change: Wire) => (await space.alone(change)).body.code;
  expect(await code({ space_rights: { space_id: other.binding.space_id, rights_generation: 1 } })).toBe('not_found');
  expect(await code({ space_rights: { space_id, rights_generation: 2 } })).toBe('stale_rights');
  expect(await code({ applied_through_sequence: 1 })).toBe('revocations_pending');
  for (const change of [{ applied_through_sequence: '0' }, { space_rights: { space_id, rights_generation: 1.5 } }, { space_rights: { space_id } },
    { space_rights: null }, { note: 'x' }]) expect(await code(change)).toBe('validation_failed');
  expect((await connect.send(`${other.path}/space-rights`, { contract }, space.token)).status).toBe(401);
  expect(connect.status.questions).toEqual([]);

  const admin = new Store(connect.database);
  try {
    connect.status.override = answer => { admin.withdrawAccount(space.rights.account_id, connect.now()); return Response.json(answer); };
    expect((await space.alone()).status).toBe(401);
  } finally { admin.close(); }
  connect.status.override = null;
  // Final, even if the source still says active.
  expect((await space.alone()).status).toBe(401);
  expect(connect.status.questions).toHaveLength(1);
});
