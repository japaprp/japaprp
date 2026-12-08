import { DatabaseSync } from 'node:sqlite';
import { loadPolicy, selectModel } from './model-router.mjs';

// No real adapter, network transport, credentials, or caller-selected provider.
const MOCK_FREE_SLOTS_PER_MONTH = 1;
const provider = (id, cost, available, quota = 0) => ({
  provider_id: id, cost_class: cost, available, quota_remaining: quota,
  quality_level: 9, capabilities: ['reasoning'], supports_data_classification: ['synthetic'],
});
const cents = n => Number.isSafeInteger(n) && n >= 0;
const canonical = s => typeof s === 'string' && s !== '' && s === s.trim();
const toCents = n => {
  if (!Number.isFinite(n) || n < 0 || !cents(Math.round(n * 100)) ||
      Math.round(n * 100) / 100 !== n) throw new TypeError('invalid BRL cap');
  return Math.round(n * 100);
};
const periodFormat = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', timeZone: 'America/Sao_Paulo',
});
const monthOf = date => {
  const parts = Object.fromEntries(periodFormat.formatToParts(date).map(p => [p.type, p.value]));
  return parts.year + '-' + parts.month;
};
const block = reason => ({ mode: 'mock', actual_spend_cents: 0, status: 'blocked', reason });

/**
 * Owner-side simulation harness. Scope and grants come from trusted local setup,
 * never from the task or a provider. Receipts below are NOT runtime evidence.
 */
export function openMockDispatcher({ dbPath, scope, grants = [], simulateFree = false,
  now = () => new Date() }) {
  const policy = loadPolicy();
  const cap = toCents(policy.budget_brl.hard_monthly_cap);
  const scopeKeys = ['project_id','repository','revision','branch'];
  if (!canonical(dbPath) || dbPath === ':memory:' ||
      !scopeKeys.every(k => canonical(scope?.[k])) ||
      !/^[0-9a-f]{40}$/.test(scope.revision) ||
      !Object.hasOwn(policy.project_budget_brl, scope.project_id)) {
    throw new TypeError('persistent mock database and known project scope required');
  }
  const boundary = Object.fromEntries(scopeKeys.map(k => [k, scope[k]]));
  const project = boundary.project_id;
  const projectCap = toCents(policy.project_budget_brl[project]);
  const authorization = new Map();
  for (const grant of grants) {
    if (!scopeKeys.every(k => grant?.[k] === boundary[k]) ||
        !canonical(grant.task_id) || !cents(grant.max_cents) ||
        !Number.isFinite(Date.parse(grant.expires_at)) || authorization.has(grant.task_id)) {
      throw new TypeError('unique scoped simulation grant required');
    }
    authorization.set(grant.task_id, { cap: grant.max_cents, expires: Date.parse(grant.expires_at) });
  }
  const db = new DatabaseSync(dbPath);
  const tx = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
    tx(() => db.exec(`
      CREATE TABLE IF NOT EXISTS council_mock_attempts_v1 (
        project TEXT NOT NULL, task TEXT NOT NULL, identity TEXT NOT NULL, period TEXT NOT NULL,
        route TEXT NOT NULL CHECK(route IN ('local','free','paid')), provider TEXT,
        reserved INTEGER NOT NULL CHECK(reserved >= 0),
        actual INTEGER NOT NULL DEFAULT 0 CHECK(actual >= 0),
        state TEXT NOT NULL CHECK(state IN ('reserved','pending','settled','released','overrun')),
        evidence TEXT CHECK(evidence IN ('accepted','rejected')),
        evidence_cost INTEGER CHECK(evidence_cost >= 0),
        PRIMARY KEY (project, task)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS council_mock_period_v1 ON council_mock_attempts_v1(period, project);
      -- Older simulations recorded known excess as pending until reconciliation.
      UPDATE council_mock_attempts_v1 SET state='overrun'
        WHERE state='pending' AND evidence='accepted' AND evidence_cost > reserved;
    `));
  } catch (err) {
    db.close();
    throw err;
  }
  const find = db.prepare('SELECT * FROM council_mock_attempts_v1 WHERE project=? AND task=?');
  const tally = db.prepare(`
    SELECT
      coalesce(sum(CASE WHEN state IN ('reserved','pending','overrun') THEN reserved ELSE 0 END),0) AS held,
      coalesce(sum(CASE WHEN state='settled' THEN actual ELSE 0 END),0) AS settled,
      coalesce(sum(CASE WHEN state='overrun' THEN evidence_cost ELSE 0 END),0) AS disputed
    FROM council_mock_attempts_v1
    WHERE period=? AND (? IS NULL OR project=?)
  `);
  const freeUsed = db.prepare(`
    SELECT count(*) AS used FROM council_mock_attempts_v1
    WHERE period=? AND route='free' AND state IN ('reserved','pending','settled')
  `);
  const freeze = db.prepare("SELECT 1 FROM council_mock_attempts_v1 WHERE state='overrun' LIMIT 1");
  const add = db.prepare(`INSERT INTO council_mock_attempts_v1
    (project,task,identity,period,route,provider,reserved,state)
    VALUES (?,?,?,?,?,?,?,'reserved')`);
  // Persist the receipt and freeze marker together so no subsequent claim can see just the receipt.
  const saveEvidence = db.prepare(`UPDATE council_mock_attempts_v1
    SET evidence=$evidence, evidence_cost=$cost,
        state=CASE WHEN $evidence='accepted' AND $cost > reserved THEN 'overrun' ELSE 'pending' END
    WHERE project=$project AND task=$task AND state='reserved'`);
  const finish = db.prepare(`UPDATE council_mock_attempts_v1 SET state=?,actual=?
    WHERE project=? AND task=? AND state='pending'`);
  const receipt = (row, replayed = false) => ({
    mode: 'mock', actual_spend_cents: 0, task_id: row.task, project_id: row.project,
    period: row.period, route: row.route, provider_id: row.provider,
    status: row.state, reserved_simulated_cents: row.reserved, charged_simulated_cents: row.actual,
    ...(row.state === 'overrun' && { disputed_simulated_cents: row.evidence_cost }), replayed,
  });
  const scoped = task => scopeKeys.every(k => task?.[k] === boundary[k]) &&
    [task.task_id, task.parent_task_id, task.role_id].every(canonical);
  function settle(task) {
    const taskId = task.task_id;
    return tx(() => {
      const row = find.get(project, taskId);
      if (!row) return block('no_reservation');
      const [savedScope, parent, role] = JSON.parse(row.identity);
      if (!scopeKeys.every(k => savedScope[k] === task[k]) ||
          parent !== task.parent_task_id || role !== task.role_id) return block('reservation_scope_mismatch');
      if (row.state !== 'pending') return receipt(row, true);
      const next = row.evidence === 'rejected' ? 'released' :
        row.evidence_cost > row.reserved ? 'overrun' : 'settled';
      finish.run(next, next === 'settled' ? row.evidence_cost : 0, project, taskId);
      return receipt(find.get(project, taskId));
    });
  }
  const mockMetered = provider('mock-metered', 'paid', true);
  return {
    dispatch(task, simulation = {}) {
      if (!scoped(task)) return block('task_outside_verified_scope');
      if (task.data_classification !== 'synthetic' || !Array.isArray(task.required_capabilities) ||
          !task.required_capabilities.every(canonical) || !Number.isFinite(task.minimum_quality) ||
          task.minimum_quality < 0 || !cents(task.budget_ceiling_cents)) return block('invalid_mock_envelope');
      const { estimate_cents = 0, simulated_cost_cents = estimate_cents, scenario = 'accept' } = simulation;
      if (!cents(estimate_cents) || !cents(simulated_cost_cents) ||
          !['accept','reject','lost_reply','crash_before_receipt'].includes(scenario)) {
        return block('invalid_mock_scenario');
      }
      const id = task.task_id;
      const identity = JSON.stringify([
        boundary, task.parent_task_id, task.role_id, task.tier, task.local_sufficient === true,
        task.independent_validation === true, [...new Set(task.required_capabilities)].sort(),
        task.minimum_quality, task.budget_ceiling_cents, estimate_cents, simulated_cost_cents, scenario,
      ]);
      const claim = tx(() => {
        const existing = find.get(project, id);
        if (existing) return { result: existing.identity === identity
          ? receipt(existing, true) : block('idempotency_conflict') };
        const instant = now();
        const period = monthOf(instant);
        const global = tally.get(period, null, null);
        const own = tally.get(period, project, project);
        // The free-provider quota is shared across this database, not reset per project.
        const freeRemaining = simulateFree === true
          ? Math.max(0, MOCK_FREE_SLOTS_PER_MONTH - freeUsed.get(period).used) : 0;
        const providers = [provider('mock-free', 'free', simulateFree === true, freeRemaining), mockMetered];
        const grant = authorization.get(id);
        const authorized = !!grant && grant.expires > instant.getTime() &&
          estimate_cents <= grant.cap && estimate_cents <= task.budget_ceiling_cents;
        const decision = selectModel({ task, providers, policy, accounting: {
          month_to_date_brl: (global.held + global.settled) / 100,
          project_month_to_date_brl: (own.held + own.settled) / 100,
          estimated_call_cost_brl: estimate_cents / 100,
          paid_authorized: authorized,
          paid_authorized_for_project_id: authorized ? project : null,
          hard_stop_enforced: true, // Built-in simulator only; ignores any task assertion.
        }});
        if (decision.status !== 'READY') return { result: block(decision.reason) };
        const paid = decision.route === 'paid';
        if (paid && (freeze.get() || global.held + global.settled + estimate_cents > cap ||
                     own.held + own.settled + estimate_cents > projectCap)) {
          return { result: block('ledger_cap_or_discrepancy') };
        }
        add.run(project, id, identity, period, decision.route, decision.provider_id, paid ? estimate_cents : 0);
        return { paid };
      });
      if (claim.result) return claim.result;
      if (scenario === 'crash_before_receipt') return receipt(find.get(project, id));
      tx(() => {
        const accepted = scenario !== 'reject';
        saveEvidence.run({
          $evidence: accepted ? 'accepted' : 'rejected',
          $cost: accepted && claim.paid ? simulated_cost_cents : 0,
          $project: project,
          $task: id,
        });
      });
      // A normally delivered overrun is a first result, not an idempotent replay.
      const row = find.get(project, id);
      return scenario === 'lost_reply' || row.state === 'overrun' ? receipt(row) : settle(task);
    },
    reconcile(task) {
      return scoped(task) ? settle(task) : block('task_outside_verified_scope');
    },
    totals(period = monthOf(now())) {
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new TypeError('invalid billing period');
      return { period, mode: 'mock', actual_spend_cents: 0, project: tally.get(period, project, project) };
    },
    close() { db.close(); },
  };
}
