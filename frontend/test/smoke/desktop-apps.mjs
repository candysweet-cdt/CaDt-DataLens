// node test/smoke/desktop-apps.mjs — headless, ephemeral, fully synthetic.
import {build} from 'vite';
import {findBrowserExecutable,launchBrowser,attachPage} from './smoke-harness.mjs';
import {mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const fixture=fileURLToPath(new URL('./desktop-apps-fixture.mjs',import.meta.url));
const out=await build({configFile:false,publicDir:false,logLevel:'error',build:{
    write:false,minify:false,rollupOptions:{input:fixture,output:{format:'iife',inlineDynamicImports:true}},
}});
const code=out.output.find(f=>f.type==='chunk'&&f.isEntry).code;
const browser=await launchBrowser({exe:findBrowserExecutable().path,url:'about:blank',profileDir:await mkdtemp(join(tmpdir(),'cadt-desk-apps-'))});
let page;
try {
    page=await attachPage(browser.target);
    await page.cdp.send('Network.enable');
    await page.cdp.send('Network.setBlockedURLs',{urls:['http://*','https://*']});
    const run=await page.cdp.send('Runtime.evaluate',{expression:code});
    if (run.exceptionDetails) throw new Error(run.exceptionDetails.exception?.description||'fixture initialization');
    console.log(await page.evaluate('window.checkDesktopApps()'));
} finally {
    page?.close();
    await browser.stop();
    browser.offSignal();
}
