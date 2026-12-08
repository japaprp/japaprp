import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { test } from 'node:test';
import { openMockDispatcher } from './council-mock-dispatcher.mjs';

const scope = { project_id: 'central-council', repository: 'fixture/central',
  revision: 'a'.repeat(40), branch: 'mock' };
const initial = '2026-12-09T12:00:00Z';
const buildTask = (id, base = scope, fields = {}) => ({ ...base, task_id: id,
  parent_task_id: 'parent', role_id: 'agent-evaluator', tier: 2,
  required_capabilities: ['reasoning'], data_classification: 'synthetic',
  minimum_quality: 5, budget_ceiling_cents: 3000, ...fields });
const grantsFor = (ids, base = scope, max = 3000, expiry = '2027-03-01T00:00:00Z') =>
  ids.map(task_id => ({ ...base, task_id, max_cents: max, expires_at: expiry }));
const dbFile = t => {
  const dir = mkdtempSync(join(tmpdir(), 'council-mock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'simulation.sqlite3');
};
const fixture = (t, ids = [], fields = {}) => {
  const dbPath = fields.dbPath ?? dbFile(t);
  const db = openMockDispatcher({ dbPath, scope, grants: grantsFor(ids),
    now: () => new Date(initial), ...fields });
  t.after(() => db.close());
  return db;
};
const noSpend = receipt => assert.equal(receipt.actual_spend_cents, 0);

if (!isMainThread) {
  const { dbPath, id, gate, amount, sharedTask, free } = workerData;
  const db = openMockDispatcher({ dbPath, scope,
    grants: free ? [] : grantsFor([id]), simulateFree: free,
    now: () => new Date(initial) });
  parentPort.postMessage('ready');
  if (Atomics.wait(new Int32Array(gate), 0, 0, 5000) === 'timed-out') throw new Error('test barrier timed out');
  parentPort.postMessage(db.dispatch(buildTask(id), { estimate_cents: amount,
    scenario: sharedTask ? 'accept' : 'lost_reply' }));
  db.close();
} else {
  test('charges simulated actual once, releases the unused remainder and never spends real money', t => {
    const db = fixture(t, ['one','two']);
    const args = { estimate_cents: 2100, simulated_cost_cents: 900 };
    const a = db.dispatch(buildTask('one'), args);
    assert.equal(a.status, 'settled');
    assert.equal(a.charged_simulated_cents, 900);
    noSpend(a);
    assert.ok(db.dispatch(buildTask('one'), args).replayed);
    assert.equal(db.dispatch(buildTask('one'), { ...args, estimate_cents: 2000 }).reason, 'idempotency_conflict');
    assert.equal(db.dispatch(buildTask('two'), { estimate_cents: 2100, scenario: 'reject' }).status, 'released');
    assert.deepEqual({ ...db.totals().project }, { held: 0, settled: 900, disputed: 0 });
  });

  test('honors local/free-first and refuses classification outside the synthetic fixture', t => {
    const db = fixture(t, [], { simulateFree: true });
    const local = db.dispatch(buildTask('local', scope, { tier: 0, local_sufficient: true }));
    assert.equal(local.route, 'local');
    assert.equal(db.dispatch(buildTask('free')).route, 'free');
    assert.equal(db.dispatch(buildTask('private', scope, { data_classification:'private' })).status,'blocked');
    noSpend(local);
  });

  test('rejects caller-supplied approval, cross-project scope, expired or oversized grants', t => {
    const db = fixture(t, [], { grants: [
      ...grantsFor(['expired'], scope, 2000, '2026-12-01T00:00:00Z'),
      ...grantsFor(['too-big','tier-3'], scope, 1000),
    ] });
    const args = { estimate_cents: 1300 };
    assert.equal(db.dispatch(buildTask('unapproved', scope, { paid_authorized: true,
      hard_stop_enforced: true }), args).reason, 'explicit_paid_authorization_missing');
    assert.equal(db.dispatch(buildTask('expired'), args).status, 'blocked');
    assert.equal(db.dispatch(buildTask('too-big'), args).status, 'blocked');
    assert.equal(db.dispatch(buildTask('too-big', scope, { budget_ceiling_cents: 500 }),
      { estimate_cents: 800 }).status, 'blocked');
    assert.equal(db.dispatch(buildTask('tier-3', scope, { tier: 3 }),
      { estimate_cents: 800 }).reason, 'tier_3_requires_independent_validation');
    assert.equal(db.dispatch(buildTask('cross', { ...scope, revision: 'b'.repeat(40) }), args).reason,
      'task_outside_verified_scope');
    assert.equal(db.totals().project.held, 0);
  });

  test('Radar stays at zero even with a mock grant and does not consume the common balance', t => {
    const dbPath = dbFile(t);
    const radarScope = { ...scope, project_id: 'radar-necessidades-locais', repository: 'fixture/radar' };
    const radar = fixture(t, [], { dbPath, scope: radarScope, grants: grantsFor(['radar'], radarScope) });
    const council = fixture(t, ['council'], { dbPath });
    assert.equal(radar.dispatch(buildTask('radar', radarScope), { estimate_cents: 1 }).reason,
      'project_monthly_cap_would_be_exceeded');
    assert.equal(radar.totals().project.held, 0);
    assert.equal(council.dispatch(buildTask('council'), { estimate_cents: 3000 }).status, 'settled');
  });

  test('retains unknown reservations and settles lost receipts in their original Brasília month', t => {
    let clock = '2027-01-01T02:59:59Z'; // Still December in Brasília.
    const db = fixture(t, ['lost','unknown','new'], { now: () => new Date(clock) });
    const a = buildTask('lost');
    const args = { estimate_cents: 1800, simulated_cost_cents: 700, scenario: 'lost_reply' };
    assert.equal(db.dispatch(a, args).status, 'pending');
    const b = buildTask('unknown');
    assert.equal(db.dispatch(b, { estimate_cents: 1100, scenario: 'crash_before_receipt' }).status, 'reserved');
    assert.equal(db.reconcile({ ...a, role_id: 'other' }).reason, 'reservation_scope_mismatch');
    clock = '2027-01-01T03:00:00Z';
    assert.equal(db.dispatch(a, args).period, '2026-12');
    assert.equal(db.reconcile(b).status, 'reserved');
    assert.equal(db.reconcile(a).status, 'settled');
    assert.ok(db.reconcile(a).replayed);
    assert.deepEqual({ ...db.totals('2026-12').project }, { held: 1100, settled: 700, disputed: 0 });
    assert.equal(db.dispatch(buildTask('new'), { estimate_cents: 3000 }).period,'2027-01');
    assert.equal(db.totals().project.settled,3000);
  });

  test('unexpected simulated cost freezes further paid simulation and retains evidence', t => {
    const db = fixture(t, ['overrun','next']);
    const o = db.dispatch(buildTask('overrun'), { estimate_cents: 1000, simulated_cost_cents: 1050 });
    assert.equal(o.status,'overrun');
    assert.equal(o.disputed_simulated_cents, 1050);
    assert.equal(db.totals().project.held,1000);
    noSpend(o);
    assert.equal(db.dispatch(buildTask('next'), { estimate_cents: 1 }).reason,'ledger_cap_or_discrepancy');
  });

  test('blocks another connection as soon as evidence of excess arrives, before reconciliation', t => {
    const dbPath = dbFile(t);
    const receiver = fixture(t, ['late'], { dbPath });
    const concurrent = fixture(t, ['next'], { dbPath });
    const task = buildTask('late');
    const receipt = receiver.dispatch(task, {
      estimate_cents: 2000, simulated_cost_cents: 2100, scenario: 'lost_reply',
    });
    assert.equal(concurrent.dispatch(buildTask('next'), { estimate_cents: 1000 }).reason,
      'ledger_cap_or_discrepancy');
    assert.equal(receipt.status, 'overrun');
    assert.equal(receipt.disputed_simulated_cents, 2100);
    assert.equal(receiver.totals().project.held, 2000);
    assert.ok(receiver.reconcile(task).replayed);
    noSpend(receipt);
  });

  test('an earlier stored overrun awaiting reconciliation blocks dispatch after opening the database', t => {
    const dbPath = dbFile(t);
    const prior = openMockDispatcher({ dbPath, scope, grants: grantsFor(['old']),
      now: () => new Date(initial) });
    try {
      prior.dispatch(buildTask('old'), { estimate_cents: 2000, simulated_cost_cents: 2100 });
    } finally {
      prior.close();
    }
    // Emulate the previous version's persisted state after a lost reply.
    const old = new DatabaseSync(dbPath);
    try {
      assert.equal(old.prepare("UPDATE council_mock_attempts_v1 SET state='pending' WHERE task='old'").run().changes, 1);
    } finally {
      old.close();
    }
    const db = fixture(t, ['next'], { dbPath });
    assert.equal(db.dispatch(buildTask('next'), { estimate_cents: 1000 }).reason,
      'ledger_cap_or_discrepancy');
    assert.equal(db.totals().project.disputed, 2100);
    assert.equal(db.reconcile(buildTask('old')).status, 'overrun');
  });

  test('free slot remains held on lost reply, is released on rejection and resets next month', t => {
    let clock = '2027-01-01T02:59:59Z';
    const db = fixture(t, [], { simulateFree: true, now: () => new Date(clock) });
    const denied = db.dispatch(buildTask('rejected'), { scenario: 'reject' });
    assert.equal(denied.route, 'free');
    assert.equal(denied.status, 'released');
    const heldTask = buildTask('held');
    const args = { scenario: 'lost_reply' };
    assert.equal(db.dispatch(heldTask, args).status, 'pending');
    assert.equal(db.dispatch(buildTask('waiting')).status, 'blocked');
    assert.ok(db.dispatch(heldTask, args).replayed);
    assert.equal(db.reconcile(heldTask).status, 'settled');
    assert.equal(db.dispatch(buildTask('waiting')).status, 'blocked');
    clock = '2027-01-01T03:00:00Z';
    assert.equal(db.dispatch(buildTask('waiting')).route, 'free');
  });

  test('an exhausted free quota does not authorize a paid fallback', t => {
    const db = fixture(t, ['authorized'], { simulateFree: true });
    assert.equal(db.dispatch(buildTask('free')).route, 'free');
    assert.equal(db.dispatch(buildTask('denied'), { estimate_cents: 1 }).reason,
      'explicit_paid_authorization_missing');
    assert.equal(db.dispatch(buildTask('authorized'), { estimate_cents: 1 }).route, 'paid');
  });

  async function race(t, ids, amount, sharedTask, free = false) {
    const path = dbFile(t);
    const initialDb = fixture(t, [], { dbPath: path });
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = ids.map(id => new Worker(new URL(import.meta.url), {
      workerData: { dbPath: path, id, gate, amount, sharedTask, free }
    }));
    t.after(() => Promise.all(workers.map(w => w.terminate())));
    const exits = workers.map(w => once(w,'exit'));
    try {
      for (const result of await Promise.all(workers.map(w => once(w, 'message')))) {
        assert.deepEqual(result, ['ready']);
      }
      const promises = workers.map(w => once(w, 'message'));
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, workers.length);
      const results = (await Promise.all(promises)).map(([v]) => v);
      assert.deepEqual(await Promise.all(exits), [[0],[0]]);
      return { results, ledger: initialDb.totals().project };
    } catch (err) {
      await Promise.allSettled(exits);
      throw err;
    }
  }

  test('two independent SQLite connections cannot reserve the same budget', { timeout: 12000 }, async t => {
    const { results, ledger } = await race(t, ['worker1','worker2'], 2000, false);
    assert.deepEqual(results.map(r => r.status).sort(), ['blocked','pending']);
    assert.equal(ledger.held, 2000);
    results.forEach(noSpend);
  });

  test('two independent SQLite connections cannot both use the same free slot', { timeout: 12000 }, async t => {
    const { results, ledger } = await race(t, ['free1','free2'], 0, false, true);
    assert.deepEqual(results.map(r => r.status).sort(), ['blocked','pending']);
    assert.equal(results.find(r => r.status === 'pending').route, 'free');
    assert.equal(ledger.settled, 0);
    results.forEach(noSpend);
  });

  test('two independent SQLite connections dispatch the same task only once', { timeout: 12000 }, async t => {
    const { results, ledger } = await race(t, ['same','same'], 1500, true);
    assert.deepEqual(results.map(r => r.replayed).sort(), [false,true]);
    assert.equal(ledger.held, 0);
    assert.equal(ledger.settled, 1500);
    results.forEach(noSpend);
  });
}
