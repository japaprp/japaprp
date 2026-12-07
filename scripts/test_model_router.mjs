import assert from 'node:assert/strict';
import { selectModel, loadPolicy } from './model-router.mjs';

const policy = loadPolicy();
const freeProvider = {
  provider_id: 'free-test',
  cost_class: 'free',
  available: true,
  quota_remaining: 100,
  capabilities: ['summarization', 'code'],
  quality_level: 2,
  supports_data_classification: ['public']
};
const paidProvider = {
  provider_id: 'paid-test',
  cost_class: 'paid',
  available: true,
  capabilities: ['summarization', 'code', 'deep-reasoning'],
  quality_level: 4,
  supports_data_classification: ['public']
};
const task = { project_id: 'central-council', tier: 1, required_capabilities: ['summarization'], minimum_quality: 1, data_classification: 'public' };
const accounting = { month_to_date_brl: 0, project_month_to_date_brl: 0, estimated_call_cost_brl: 0.2, paid_authorized: false, paid_authorized_for_project_id: null, hard_stop_enforced: false };

assert.equal(selectModel({ task, providers: [freeProvider, paidProvider], accounting, policy }).provider_id, 'free-test');
assert.equal(selectModel({ task: { ...task, tier: 0, local_sufficient: true }, providers: [], accounting, policy }).route, 'local');
assert.equal(selectModel({ task: { ...task, tier: 0, local_sufficient: true }, providers: [], accounting: null, policy }).route, 'local');
assert.equal(selectModel({ task: { ...task, tier: 0 }, providers: [], accounting, policy }).status, 'BLOCKED');
assert.equal(selectModel({ task, providers: [freeProvider], accounting: { ...accounting, month_to_date_brl: undefined }, policy }).reason, 'verified_month_to_date_spend_required');
assert.equal(selectModel({ task: { ...task, tier: 2, required_capabilities: ['deep-reasoning'] }, providers: [paidProvider], accounting, policy }).reason, 'explicit_paid_authorization_missing');
const paidTask = { ...task, tier: 2, required_capabilities: ['deep-reasoning'] };
const authorized = { ...accounting, paid_authorized: true, paid_authorized_for_project_id: 'central-council', hard_stop_enforced: true };
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, month_to_date_brl: 29.9, estimated_call_cost_brl: 0.2 }, policy }).reason, 'hard_monthly_cap_would_be_exceeded');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: authorized, policy }).status, 'READY');
assert.equal(selectModel({ task: { ...paidTask, tier: 3, independent_validation: false }, providers: [paidProvider], accounting: authorized, policy }).reason, 'tier_3_requires_independent_validation');
assert.equal(selectModel({ task: { ...paidTask, data_classification: 'sensitive' }, providers: [paidProvider], accounting: authorized, policy }).reason, 'no_qualified_paid_provider_available');
assert.equal(selectModel({ task: { ...paidTask, project_id: 'radar-necessidades-locais' }, providers: [paidProvider], accounting: { ...authorized, paid_authorized_for_project_id: 'radar-necessidades-locais' }, policy }).reason, 'project_monthly_cap_would_be_exceeded');
assert.equal(selectModel({ task: { ...paidTask, project_id: 'radar-necessidades-locais' }, providers: [paidProvider], accounting: { ...authorized, paid_authorized_for_project_id: 'radar-necessidades-locais', estimated_call_cost_brl: 0 }, policy }).reason, 'project_monthly_cap_would_be_exceeded');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, paid_authorized_for_project_id: 'radar-necessidades-locais' }, policy }).reason, 'explicit_paid_authorization_missing');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, project_month_to_date_brl: 29.9 }, policy }).reason, 'project_monthly_cap_would_be_exceeded');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, project_month_to_date_brl: undefined }, policy }).reason, 'verified_project_spend_required');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, project_month_to_date_brl: -1 }, policy }).reason, 'verified_project_spend_required');
assert.equal(selectModel({ task: paidTask, providers: [paidProvider], accounting: { ...authorized, hard_stop_enforced: false }, policy }).reason, 'provider_hard_stop_required');
assert.equal(selectModel({ task: { ...task, project_id: 'unknown' }, providers: [freeProvider], accounting, policy }).reason, 'known_project_budget_required');
assert.equal(selectModel({ task: { ...task, data_classification: undefined }, providers: [freeProvider], accounting, policy }).reason, 'task_classification_and_quality_required');
assert.equal(selectModel({ task: { ...task, minimum_quality: undefined }, providers: [freeProvider], accounting, policy }).reason, 'task_classification_and_quality_required');
assert.equal(selectModel({ task, providers: [freeProvider], accounting: { ...accounting, month_to_date_brl: -1 }, policy }).reason, 'verified_month_to_date_spend_required');

console.log('PASS: free-first selection prefers a qualified free provider.');
console.log('PASS: missing accounting metadata fails closed.');
console.log('PASS: paid routing requires explicit authorization and a known estimate.');
console.log('PASS: hard monthly cap of BRL 30 is enforced by the local decision function.');
console.log('PASS: tier 3 requires independent validation.');
console.log('PASS: data-classification compatibility is enforced.');
console.log('PASS: project budget, scoped paid authorization and provider hard-stop gate are enforced by the local decision function.');
console.log('LIMIT: local policy evaluator only; no provider API is called and provider quota/price metadata is not live-verified.');
