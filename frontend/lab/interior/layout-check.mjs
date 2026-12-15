// Screenshot the same in-app implementation in isolated Chromium with the repository's mock backend.
import {attachPage,findBrowserExecutable,launchBrowser,startDevServer,tempProfileDir} from '../../test/smoke/smoke-harness.mjs';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const dev=await startDevServer(),profile=tempProfileDir('cadt-eval-layout');
const out=mkdtempSync(join(tmpdir(),'cadt-eval-layout-'));
let chrome,page;

try{
    chrome=await launchBrowser({exe:findBrowserExecutable().path,url:dev.url+'?jsonl',profileDir:profile.path});
    page=await attachPage(chrome.target);
    const {cdp,waitFor,evaluate:ev,click}=page;
    await cdp.send('Emulation.setDeviceMetricsOverride',{width:1366,height:920,mobile:false,deviceScaleFactor:1});
    await waitFor('!document.documentElement.classList.contains("app-booting")&&document.querySelector(".tab-name")');
    if(await ev('!!document.querySelector("#onboarding-view:not(.hidden) [data-ob-skip]")')) await click('#onboarding-view [data-ob-skip]');
    const pick=async(menu,name)=>{
        if(await ev('document.querySelector("#menubar").classList.contains("hidden")'))await click('#tb-menu');
        await click('[data-menu="'+menu+'"] .menu-label');
        const expr=`[...document.querySelectorAll('[data-menu="${menu}"] .dropdown button')].find(n=>n.textContent.includes(${JSON.stringify(name)}))`;
        await waitFor('!!'+expr);
        await ev(expr+'.click()');
    };
    const save=async(file)=>{
        await new Promise(r=>setTimeout(r,300));
        const png=await cdp.send('Page.captureScreenshot',{format:'png'});
        writeFileSync(join(out,file+'.png'),Buffer.from(png.data,'base64'));
    };
    await pick('help','组件交互评测');
    await waitFor('!!document.querySelector(".coast-open")');
    await pick('theme','浅色');
    await waitFor('document.documentElement.dataset.theme==="light"');
    await save('real-app-shell-light');
    await pick('theme','深色');
    await click('[data-ci-quick=reorder-list]');
    await waitFor('!!document.querySelector(".fixture .handle")');
    await save('real-app-shell-dark');
    console.warn(out);
} finally {
    page?.close();chrome?.offSignal();await chrome?.stop();await dev.stop();profile.cleanup();
}
