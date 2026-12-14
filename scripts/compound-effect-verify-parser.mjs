import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { analyzeCompoundEffects } from './compound-effect-shadow.mjs';

const fixtures = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
assert.equal(fixtures.length, 8);
for (const { id, plan, expected } of fixtures) {
  const out = analyzeCompoundEffects(plan);
  assert.equal(out.result, expected, id);
  assert.equal(out.advisoryOnly, true, id);
  assert.equal('allow' in out, false, id);
}
console.log('POWERSHELL_AST_FIXTURE_ONLY ' + fixtures.length + '/' + fixtures.length);

