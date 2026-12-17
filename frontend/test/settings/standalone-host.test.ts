import test from 'node:test';
import assert from 'node:assert/strict';
import {serializeSettingsSnapshot, rowTarget} from '../../src/settings/runtime/standalone-host.ts';
test('settings writes global values, retaining even recently changed editor-only preferences', () => {
    const prev=JSON.stringify({writingMode:true, sidebarWidth:330});
    const out=serializeSettingsSnapshot({theme:'day', writingMode:false, sidebarWidth:140, showSidebar:false},prev,true);
    assert.deepEqual(JSON.parse(out),{theme:'day',writingMode:true,sidebarWidth:330});
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'dark',showSidebar:false},out,false)),{theme:'dark',showSidebar:false});
});
test('an empty profile does not acquire editor layout defaults from the settings window', () => {
    assert.deepEqual(JSON.parse(serializeSettingsSnapshot({theme:'a',alwaysOnTop:true},null,true)),{theme:'a'});
    assert.throws(() => serializeSettingsSnapshot({},'[]',true));
    assert.equal(rowTarget(null),'');
});
