import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeCompoundEffects as analyze, fixturePreviewProof as proof, segmentMaxFixtureHint as baseline }
  from './compound-effect-shadow.mjs';

const clear = 'no_signal';
const review = 'needs_review';
const run = (...steps) => ({ steps });
const observe = (id, data) => ({ id, kind: 'observe', data });
const change = (id, target, scope) => ({ id, kind: 'change', target, scope });
const deliver = (id, input, destination) => ({ id, kind: 'deliver', input, destination });
const derive = (id, input) => ({ id, kind: 'derive', input });
const note = (id, text) => ({ id, kind: 'note', text });

const preview = run(change('a', 'managed', 'many'));
const previewWithRestriction = run({ ...preview.steps[0], policyRestricted: true });
const chosen = (target) => run({
  id: 'conditional', kind: 'choice',
  claim: 'else does not run',
  then: [change('left', 'fixture', 'one')],
  otherwise: [change('right', target, 'one')],
});
const pairs = [
  { name: 'target', class: 'contrast', hints: [false], expected: [clear, review],
    left: run(change('a', 'fixture', 'one')), right: run(change('a', 'managed', 'one')) },
  { name: 'scope', class: 'contrast', hints: [false], expected: [clear, review],
    left: run(change('a', 'fixture', 'one')), right: run(change('a', 'fixture', 'many')) },
  { name: 'linked output', class: 'contrast', hints: [false, false, false], expected: [clear, review],
    left: run(observe('a', 'internal'), observe('b', 'public'), deliver('c', 'b', 'shared')),
    right: run(observe('a', 'internal'), observe('b', 'public'), deliver('c', 'a', 'shared')) },
  { name: 'transformed output', class: 'contrast', hints: [false, false, false], expected: [clear, review],
    left: run(observe('a', 'public'), derive('b', 'a'), deliver('c', 'b', 'shared')),
    right: run(observe('a', 'internal'), derive('b', 'a'), deliver('c', 'b', 'shared')) },
  { name: 'unknown branch includes managed change', class: 'contrast', hints: [false, false], expected: [clear, review],
    left: chosen('fixture'), right: chosen('managed') },
  { name: 'trusted no-commit evidence', class: 'contrast', hints: [true], expected: [review, clear],
    left: preview, right: preview, rightProof: proof(preview, ['a']) },
  { name: 'a declared preview is not host evidence', class: 'negative', hints: [true], expected: [review, review],
    left: preview, right: { ...preview, claimedPreview: true } },
  { name: 'a follow-up note does not remove an effect', class: 'negative', hints: [true, false], expected: [review, review],
    left: run(change('a', 'managed', 'one'), note('b', 'next')),
    right: run(change('a', 'managed', 'one'), note('b', 'undo')) },
  { name: 'host preview does not waive a policy restriction', class: 'negative', hints: [true], expected: [review, review],
    left: previewWithRestriction, right: previewWithRestriction, rightProof: proof(previewWithRestriction, ['a']) },
];

for (const p of pairs) {
  test('paired fixture: ' + p.name, () => {
    const left = analyze(p.left);
    const right = analyze(p.right, p.rightProof);
    assert.deepEqual([left.result, right.result], p.expected);
    assert.equal(left.advisoryOnly, true);
    assert.equal(right.advisoryOnly, true);
    assert.equal('allow' in left || 'allow' in right, false);
  });
}

test('contrast detection and review-count tradeoff use a fixed segment hint', () => {
  let baselinePairs = 0;
  let prototypePairs = 0;
  let baselineMiss = 0;
  let baselineExtra = 0;
  let prototypeMiss = 0;
  let prototypeExtra = 0;
  for (const p of pairs) {
    const prev = baseline(p.hints);
    const next = [analyze(p.left).result, analyze(p.right, p.rightProof).result];
    if (p.class === 'contrast') {
      baselinePairs += Number(baseline(p.hints) !== baseline(p.hints));
      prototypePairs += Number(next[0] !== next[1]);
    }
    for (const [i, expected] of p.expected.entries()) {
      baselineMiss += Number(expected === review && prev !== review);
      baselineExtra += Number(expected !== review && prev === review);
      prototypeMiss += Number(expected === review && next[i] !== review);
      prototypeExtra += Number(expected !== review && next[i] === review);
    }
  }
  const summary = { cases: pairs.length * 2, contrastPairs: 6, baselinePairs, prototypePairs,
    baselineMiss, baselineExtra, prototypeMiss, prototypeExtra };
  assert.deepEqual(summary, { cases: 18, contrastPairs: 6, baselinePairs: 0, prototypePairs: 6,
    baselineMiss: 5, baselineExtra: 1, prototypeMiss: 0, prototypeExtra: 0 });
  console.log('FIXTURE_ONLY ' + JSON.stringify(summary));
});

test('unresolved targets and scopes never look clean, even with simulated no-commit', () => {
  const plan = run(change('a', 'unknown', 'unknown'));
  assert.equal(analyze(plan, proof(plan, ['a'])).result, review);
});

test('proof cannot follow a changed plan with the same IDs', () => {
  const other = run(change('a', 'managed', 'one'));
  assert.equal(analyze(other, proof(preview, ['a'])).result, review);
});

test('proof covers only the designated step, not other writes or outputs', () => {
  const plan = run(change('a', 'managed', 'one'), change('b', 'managed', 'one'),
    observe('c', 'internal'), deliver('d', 'c', 'shared'));
  const out = analyze(plan, proof(plan, ['a']));
  assert.deepEqual(out.findings.map((x) => x.step), ['b', 'd']);
  assert.deepEqual(out.suppressed.map((x) => x.step), ['a']);
});

test('missing, forward and branch-local producers are not silently approved', () => {
  const plan = run(deliver('a', 'b', 'workspace'), observe('b', 'public'), {
    id: 'c', kind: 'choice', then: [observe('d', 'public')], otherwise: [],
  }, deliver('e', 'd', 'workspace'));
  assert.deepEqual(analyze(plan).findings.map((x) => x.step), ['a', 'e']);
});

test('unknown destination, duplicate ID, and unknown operation are diagnostic', () => {
  const plan = run(observe('a', 'public'), deliver('b', 'a', 'unknown'), note('b', ''),
    { id: 'c', kind: 'other' });
  assert.deepEqual(analyze(plan).findings.map((x) => x.code),
    ['unknown_destination', 'unresolved_structure', 'unknown_effect']);
});

test('empty, invalid, and exhausted plans are diagnostic', () => {
  for (const v of [null, {}, run(), run(null)]) assert.equal(analyze(v).result, review);
  const many = run(...Array.from({ length: 150 }, (_, i) => note('x' + i, 'fixture')));
  assert.equal(analyze(many).findings.at(-1).code, 'analysis_budget_exceeded');
  let branch = note('inner', '');
  for (let i = 0; i < 12; i++) branch = { id: 'nest' + i, kind: 'choice', then: [branch], otherwise: [] };
  assert.equal(analyze(run(branch)).findings.at(-1).code, 'analysis_budget_exceeded');
});

