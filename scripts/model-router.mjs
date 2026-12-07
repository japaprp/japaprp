import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const POLICY_PATH = path.join(ROOT, 'skills/registries/MODEL_ROUTING_POLICY.json');

export function loadPolicy(filePath = POLICY_PATH) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

const includesAll = (available = [], required = []) =>
  required.every((item) => available.includes(item));

export function selectModel({ task, providers, accounting, policy = loadPolicy() }) {
  if (!task || typeof task.project_id !== 'string' || !Object.hasOwn(policy.project_budget_brl ?? {}, task.project_id)) {
    return { status: 'BLOCKED', reason: 'known_project_budget_required' };
  }
  if (!task || !Number.isInteger(task.tier) || task.tier < 0 || task.tier > 3) {
    return { status: 'BLOCKED', reason: 'task_tier_must_be_integer_0_to_3' };
  }
  if (task.tier === 0 && task.local_sufficient === true) {
    return { status: 'READY', route: 'local', provider_id: null, reason: 'deterministic_or_local_processing_is_sufficient' };
  }
  if (!Array.isArray(task.required_capabilities) || !Array.isArray(providers)) {
    return { status: 'BLOCKED', reason: 'task_capabilities_and_provider_inventory_required' };
  }
  if (typeof task.data_classification !== 'string' || !task.data_classification || !Number.isFinite(task.minimum_quality) || task.minimum_quality < 0) {
    return { status: 'BLOCKED', reason: 'task_classification_and_quality_required' };
  }
  if (!accounting || !Number.isFinite(accounting.month_to_date_brl) || accounting.month_to_date_brl < 0) {
    return { status: 'BLOCKED', reason: 'verified_month_to_date_spend_required' };
  }

  const classification = task.data_classification;
  const eligible = providers.filter((provider) =>
    provider &&
    provider.available === true &&
    typeof provider.provider_id === 'string' &&
    typeof provider.cost_class === 'string' &&
    Number.isFinite(provider.quality_level) &&
    provider.quality_level >= task.minimum_quality &&
    Array.isArray(provider.capabilities) &&
    includesAll(provider.capabilities, task.required_capabilities) &&
    Array.isArray(provider.supports_data_classification) &&
    provider.supports_data_classification.includes(classification)
  );

  const free = eligible.filter((p) =>
    p.cost_class === 'free' &&
    Number.isFinite(p.quota_remaining) &&
    p.quota_remaining > 0
  );
  if (free.length) {
    free.sort((a, b) => b.quality_level - a.quality_level || a.provider_id.localeCompare(b.provider_id));
    return { status: 'READY', route: 'free', provider_id: free[0].provider_id, reason: 'qualified_free_provider_selected' };
  }

  if (task.tier < 2 || policy.tiers[task.tier]?.paid_allowed !== true) {
    return { status: 'BLOCKED', reason: 'no_qualified_free_provider_and_paid_not_allowed_for_tier' };
  }
  if (accounting.paid_authorized !== true || accounting.paid_authorized_for_project_id !== task.project_id) {
    return { status: 'BLOCKED', reason: 'explicit_paid_authorization_missing' };
  }
  if (!Number.isFinite(accounting.project_month_to_date_brl) || accounting.project_month_to_date_brl < 0) {
    return { status: 'BLOCKED', reason: 'verified_project_spend_required' };
  }
  if (accounting.hard_stop_enforced !== true) {
    return { status: 'BLOCKED', reason: 'provider_hard_stop_required' };
  }
  if (!Number.isFinite(accounting.estimated_call_cost_brl) || accounting.estimated_call_cost_brl < 0) {
    return { status: 'BLOCKED', reason: 'known_non_negative_preflight_cost_required' };
  }

  const projected = accounting.month_to_date_brl + accounting.estimated_call_cost_brl;
  const cap = policy.budget_brl.hard_monthly_cap;
  if (projected > cap) {
    return { status: 'BLOCKED', reason: 'hard_monthly_cap_would_be_exceeded', projected_monthly_brl: projected, hard_cap_brl: cap };
  }
  const projectCap = policy.project_budget_brl[task.project_id];
  const projectProjected = accounting.project_month_to_date_brl + accounting.estimated_call_cost_brl;
  if (!Number.isFinite(projectCap) || projectCap <= 0 || projectProjected > projectCap) {
    return { status: 'BLOCKED', reason: 'project_monthly_cap_would_be_exceeded', projected_project_brl: projectProjected, project_cap_brl: projectCap };
  }
  const paid = eligible.filter((p) => p.cost_class === 'paid');
  if (!paid.length) {
    return { status: 'BLOCKED', reason: 'no_qualified_paid_provider_available' };
  }
  if (task.tier === 3 && task.independent_validation !== true) {
    return { status: 'BLOCKED', reason: 'tier_3_requires_independent_validation' };
  }
  paid.sort((a, b) => b.quality_level - a.quality_level || a.provider_id.localeCompare(b.provider_id));
  return {
    status: 'READY',
    route: 'paid',
    provider_id: paid[0].provider_id,
    reason: 'paid_provider_justified_and_within_local_budget_guard',
    projected_monthly_brl: projected,
    projected_project_brl: projectProjected,
    preferred_target_brl: policy.budget_brl.preferred_monthly_target,
    preferred_target_exceeded: projected > policy.budget_brl.preferred_monthly_target
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  process.stdout.write(JSON.stringify(selectModel(input), null, 2) + '\n');
}
