import { expect, it } from 'bun:test';
import expired from '../../contracts/macro-pilot/v2/macro-server/fixtures/valid/response-mandate-read-expired.json';
import scenario from '../../src-tauri/tests/fixtures/macro-server/scenario.json';
import { observed, serverExample } from './operateServerInbox.testSupport';
import { selectOperateServerRows } from './operateServerInbox';

const select = (inbox: ReturnType<typeof serverExample>, now = observed) => selectOperateServerRows(inbox, {}, now);

it('distinguishes a future departure from the last known time and a retained schedule', () => {
  const inbox = serverExample();
  const [read] = inbox.reads;
  const [item] = read.snapshot.deployments;
  // The fixture is observed one second before its grant expires.
  item.schedule = { nextAtMs: observed + 500, timeZone: 'Europe/Paris' };
  const departure = (now = observed) => {
    const [row] = select(inbox, now);
    return row.kind === 'deployment' && row.departure;
  };
  expect(departure()).toBe('next');
  expect(departure(item.schedule.nextAtMs)).toBe('unconfirmed');
  expect(departure(observed + 1_000)).toBe('held');
  read.online = false;
  expect(departure()).toBe('unconfirmed');
  read.refreshing = true;
  expect(departure()).toBe('next');
  read.refreshing = false;
  read.online = true;
  item.localRevocation = 'pending';
  expect(departure()).toBe('unconfirmed');
  item.localRevocation = 'applied';
  expect(departure()).toBe('held');
  delete item.localRevocation;
  item.state = 'suspended';
  expect(departure()).toBe('held');
});

it('keeps the F3 deployment separate from the F4 report and open requests', () => {
  const inbox = serverExample();
  const [deployment, report, run, question, approval] = select(inbox);
  expect(deployment).toMatchObject({ version: 3, mandate: 'allowed', canLaunch: true, canSchedule: true, canRevoke: true });
  expect(report).toMatchObject({ status: scenario.expected.verdict, reportSummary: scenario.expected.report, canStop: false });
  expect(run).toMatchObject({ canStop: true });
  expect(question).toMatchObject({ canRespond: true, canApprove: false });
  expect(approval).toMatchObject({ canRespond: false, canApprove: true });
  expect(selectOperateServerRows(inbox, { query: 'orders' }, observed)).toEqual([report]);
  expect(selectOperateServerRows(inbox, { runKey: 'one' }, observed)).toEqual([]);
});

it('does not infer permissions from read, response or approval rights', () => {
  const restricted = serverExample(['deployments.read']);
  restricted.reads[0].snapshot.deployments[0].activeRunId = 'two';
  const [deployment] = select(restricted);
  expect(deployment).toMatchObject({ activeRun: undefined });
  expect(deployment).toMatchObject({ canLaunch: false, canSchedule: false, canRevoke: false, lastResult: undefined });
  const rows = select(serverExample(['runs.read', 'decisions.respond']));
  expect(rows).toHaveLength(4);
  expect(rows[1]).toMatchObject({ canStop: false });
  expect(rows[3]).toMatchObject({ canApprove: false });
  expect(select(serverExample(['runs.read', 'tools.approve']))[2]).toMatchObject({ canRespond: false });
  expect(select(serverExample(['runs.launch', 'tools.approve']))).toEqual([]);
});

it('separates identical resource IDs and drops stale reads before search on session changes', () => {
  for (const change of [{ origin: 'https://other.example' }, { account_id: 'other' }, { instance_id: 'other' },
    { space_id: 'other' }, { session_id: 'other' }, { device_id: 'other' }, { generation: 2 }]) {
    const inbox = serverExample();
    Object.assign(inbox.current[0], change);
    expect(selectOperateServerRows(inbox, { query: 'server' }, observed)).toEqual([]);
  }
  const inbox = serverExample();
  for (const change of [{ origin: 'https://other.example' }, { account_id: 'other' }, { instance_id: 'other' }]) {
    const other = serverExample();
    Object.assign(other.current[0], change);
    const snapshot = other.reads[0].snapshot;
    if (change.origin) snapshot.origin = change.origin;
    else Object.assign(snapshot.rights, change);
    inbox.current.push(...other.current);
    inbox.reads.push(...other.reads);
  }
  expect(new Set(select(inbox).map(row => row.key)).size).toBe(20);
  inbox.current = [];
  expect(select(inbox)).toEqual([]);
});

it('retains the last observation offline without allowing commands', () => {
  const inbox = serverExample();
  inbox.reads[0].online = false;
  const [deployment, , run, question, approval] = select(inbox);
  expect(deployment).toMatchObject({ offline: true, observedAtMs: observed, canLaunch: false, canSchedule: false, canRevoke: false });
  expect(run).toMatchObject({ canStop: false });
  expect(question).toMatchObject({ canRespond: false });
  expect(approval).toMatchObject({ canApprove: false });
});

it('blocks departures at expiry, on scope mismatch, suspension and pending revocation', () => {
  const inbox = serverExample();
  const item = inbox.reads[0].snapshot.deployments[0];
  expect(select(inbox, Date.parse(expired.result.observed_at))[0]).toMatchObject({ mandate: 'expired', canLaunch: false });
  item.state = 'suspended';
  expect(select(inbox)[0]).toMatchObject({ canLaunch: false });
  item.state = 'active';
  item.revocation = 'pending';
  expect(select(inbox)[0]).toMatchObject({ mandate: 'pending', canLaunch: false, canRevoke: false });
  item.revocation = 'applied';
  expect(select(inbox)[0]).toMatchObject({ mandate: 'revoked', canLaunch: false });
  item.revision++;
  expect(select(inbox)[0]).toMatchObject({ mandate: 'unknown', canLaunch: false });
});

it('replaces a whole snapshot before search and gives a simultaneous revocation precedence', () => {
  const inbox = serverExample();
  const newer = structuredClone(inbox.reads[0]);
  newer.snapshot.observedAtMs++;
  newer.snapshot.runs = [];
  inbox.reads.unshift(newer);
  expect(selectOperateServerRows(inbox, { query: 'orders' }, observed)).toEqual([]);
  expect(select(inbox)).toHaveLength(1);
  inbox.reads.reverse();
  newer.snapshot.serverLabel = 'Résumé';
  expect(selectOperateServerRows(inbox, { query: 'resume' }, observed)).toHaveLength(1);
  expect(select(inbox)).toHaveLength(1);
  const revoked = structuredClone(newer);
  revoked.snapshot.rights.state = 'revoked';
  inbox.reads.unshift(revoked);
  expect(select(inbox)).toEqual([]);
  inbox.reads.reverse();
  expect(select(inbox)).toEqual([]);
});

it('caps an offline mandate at exactly 24 elapsed hours from validation even with a later advertised expiry', () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  read.online = false;
  const mandate = read.snapshot.deployments[0].mandateRead.mandate;
  const deadline = Date.parse(mandate.validated_at) + 86_400_000;
  mandate.expires_at = new Date(deadline + 60_000).toISOString();
  expect(select(inbox, deadline - 1)[0]).toMatchObject({ mandate: 'allowed', canLaunch: false });
  expect(select(inbox, deadline)[0]).toMatchObject({ mandate: 'expired', canLaunch: false });
  read.snapshot.observedAtMs = deadline;
  expect(select(inbox, deadline - 1)[0]).toMatchObject({ mandate: 'expired' });
  mandate.validated_at = 'invalid';
  expect(select(inbox)[0]).toMatchObject({ mandate: 'unknown', canLaunch: false });
});

it('offers a receipt check instead of creation only while scheduling is allowed', () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  const item = read.snapshot.deployments[0];
  item.schedulePending = true;
  expect(select(inbox)[0]).toMatchObject({ canSchedule: false, canReadScheduleReceipt: true });
  const hidden = { canSchedule: false, canReadScheduleReceipt: false };
  for (const pending of [true, false]) {
    item.schedulePending = pending;
    expect(select({ ...inbox, reads: [{ ...read, online: false }] })[0]).toMatchObject(hidden);
    expect(select({ ...inbox, reads: [{ ...read, instanceCanSchedule: false }] })[0]).toMatchObject(hidden);
    expect(select(inbox, Date.parse(item.mandateRead.mandate.expires_at))[0]).toMatchObject(hidden);
    const limited = serverExample(['deployments.read']);
    limited.reads[0].snapshot.deployments[0].schedulePending = pending;
    expect(select(limited)[0]).toMatchObject(hidden);
  }
});

it('keeps a pending receipt check separate from retrying a daily creation', () => {
  const inbox = serverExample();
  const item = inbox.reads[0].snapshot.deployments[0];
  item.schedulePending = true;
  item.missingSchedule = { requestId: 'original', firstAtMs: observed + 60000,
    timeZone: 'Europe/Paris', sameGrantAndRevision: true };
  expect(select(inbox)[0]).toMatchObject({ canReadScheduleReceipt: true, scheduleRecovery: { action: 'resend' } });

  item.schedule = { nextAtMs: observed + 30000, timeZone: 'Europe/Paris', scheduleId: 'existing' };
  expect(select(inbox)[0]).toMatchObject({ canReadScheduleReceipt: true, scheduleRecovery: undefined });
  item.state = 'suspended';
  expect(select(inbox)[0]).toMatchObject({ canReadScheduleReceipt: false, scheduleRecovery: undefined });
});

it('requires a local operation, relay receipt capability and revocation rights for receipt checks', () => {
  const inbox = serverExample();
  const read = inbox.reads[0];
  const item = read.snapshot.deployments[0];
  read.online = false;
  read.relayCanReadRevocation = true;
  item.revocation = 'pending';
  expect(select(inbox)[0]).toMatchObject({ mandate: 'pending', canReadRevocationReceipt: false });
  item.localRevocation = 'pending';
  expect(select(inbox)[0]).toMatchObject({ canReadRevocationReceipt: true, canRevoke: false });
  read.relayCanReadRevocation = false;
  expect(select(inbox)[0]).toMatchObject({ canReadRevocationReceipt: false });
  read.relayCanReadRevocation = true;
  read.snapshot.rights.permissions = ['deployments.read'];
  expect(select(inbox)[0]).toMatchObject({ canReadRevocationReceipt: false });
});
