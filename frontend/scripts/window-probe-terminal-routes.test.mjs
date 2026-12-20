import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {terminalProbeVariants} from './window-probe-terminal-routes.mjs';
const f=readFileSync(new URL('../../window_factory.go',import.meta.url),'utf8');
test('A/B use identical source except one verified terminal route, starting in either mode',()=>{
    const pair=terminalProbeVariants(f),[a,b]=pair;
    assert.doesNotMatch(a,/opts\.URL = "\/terminal\.html"/);
    assert.equal(b.replace(/\tcase windowreg\.ModeTerminal:\r?\n\t\topts\.URL = "\/terminal\.html"\r?\n/,''),a);
    for(const s of [a,b])assert.deepEqual(terminalProbeVariants(s),pair);
});
test('reject ambiguous/mutated factories rather than guessing',()=>{
    const [a,b]=terminalProbeVariants(f);
    for(const s of [b.replace('/terminal.html','/unverified.html'),b.replace('case windowreg.ModeTerminal:','case windowreg.ModeTerminal, windowreg.ModeMemo:'),b+'\nfunc windowOptionsFor() {}\n',
        a.replace('case windowreg.ModeDebug:','default:'),a.replace(/URL:\s+"\/",/,'URL: "/changed",')])assert.throws(()=>terminalProbeVariants(s),/Unrecognized/);
});
