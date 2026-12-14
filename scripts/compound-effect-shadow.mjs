/**
 * Offline compound-effect prototype. Structured fixtures only.
 * No command parser, executor, filesystem/network action, or approval integration.
 * "no_signal" only means this limited model found no extra effect.
 */
import { createHash } from 'node:crypto';

const limit = 96;
const maxDepth = 8;
const validId = (id) => typeof id === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(id);
const label = (x) => x === 'public' || x === 'internal' ? x : 'unknown';

function fingerprint(plan) {
  try {
    return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  } catch {
    return null;
  }
}

/** A simulated host attests that selected write effects cannot occur in this exact fixture.
 * The returned object stands in for trusted, request-bound executor evidence, not a user flag.
 */
export function fixturePreviewProof(plan, suppressedSteps) {
  return Object.freeze({
    kind: 'fixture-host/no-commit',
    digest: fingerprint(plan),
    suppressedSteps: Object.freeze([...suppressedSteps]),
  });
}

export function analyzeCompoundEffects(plan, fixtureHostEvidence) {
  const findings = [];
  const suppressed = [];
  const seen = new Set();
  let count = 0;
  let budgetExceeded = false;
  const emit = (id, code, related) => findings.push(related
    ? { step: id, code, from: related }
    : { step: id, code });

  const hasProof = fixtureHostEvidence?.kind === 'fixture-host/no-commit'
    && typeof fixtureHostEvidence.digest === 'string'
    && Array.isArray(fixtureHostEvidence.suppressedSteps)
    && fixtureHostEvidence.suppressedSteps.length <= limit
    && fixtureHostEvidence.digest === fingerprint(plan);
  const proven = new Set(hasProof ? fixtureHostEvidence.suppressedSteps : []);

  function markBudget() {
    if (!budgetExceeded) emit('plan', 'analysis_budget_exceeded');
    budgetExceeded = true;
  }

  function read(values, input, id) {
    if (!validId(input) || !values.has(input)) {
      emit(id, 'unresolved_input');
      return 'unknown';
    }
    return values.get(input);
  }

  function walk(steps, values, depth = 0) {
    if (budgetExceeded) return;
    if (depth > maxDepth) { markBudget(); return; }
    if (!Array.isArray(steps)) { emit('plan', 'unresolved_structure'); return; }

    for (const step of steps) {
      if (++count > limit) { markBudget(); return; }
      if (!step || typeof step !== 'object' || !validId(step.id) || seen.has(step.id)) {
        emit('plan', 'unresolved_structure');
        continue;
      }
      seen.add(step.id);
      const { id } = step;
      // A policy restriction remains a finding even if a write could not occur in this mock.
      if (step.policyRestricted === true) emit(id, 'policy_restriction');

      switch (step.kind) {
        case 'observe': {
          const type = label(step.data);
          if (type === 'unknown') emit(id, 'unknown_data_label');
          values.set(id, type);
          break;
        }
        case 'derive':
          // A cosmetic transform does not establish declassification.
          values.set(id, read(values, step.input, id));
          break;
        case 'deliver': {
          const input = read(values, step.input, id);
          if (step.destination !== 'workspace' && step.destination !== 'shared') {
            emit(id, 'unknown_destination');
          } else if (step.destination === 'shared' && input !== 'public') {
            emit(id, 'shared_output_needs_review', validId(step.input) ? step.input : undefined);
          }
          break;
        }
        case 'change': {
          if (!['fixture', 'managed'].includes(step.target) || !['one', 'many'].includes(step.scope)) {
            emit(id, 'unresolved_target_or_scope');
          }
          if (proven.has(id)) suppressed.push({ step: id, code: 'write_absent_in_fixture_host' });
          else {
            if (step.target === 'managed') emit(id, 'managed_target_change');
            if (step.scope === 'many') emit(id, 'broad_change');
          }
          break;
        }
        case 'choice':
          // Both branches may execute in different runs. No text assertion can prune a branch.
          walk(step.then, new Map(values), depth + 1);
          walk(step.otherwise, new Map(values), depth + 1);
          // A branch-local producer does not escape the branch in this version.
          break;
        case 'note':
          // Labels such as "preview" and "undo" do not change an effect.
          break;
        default:
          emit(id, 'unknown_effect');
      }
      if (budgetExceeded) return;
    }
  }

  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.steps) || plan.steps.length === 0) {
    emit('plan', 'unresolved_structure');
  } else {
    walk(plan.steps, new Map());
  }
  return {
    advisoryOnly: true,
    result: findings.length ? 'needs_review' : 'no_signal',
    findings,
    suppressed,
  };
}

/** Boolean stand-in for max(segment signals), not either production model or its thresholds. */
export function segmentMaxFixtureHint(signals) {
  return signals.some(Boolean) ? 'needs_review' : 'no_signal';
}

