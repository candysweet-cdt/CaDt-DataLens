// Run with the repository's existing esbuild. Does not read .env, run the app or touch dist.
import {build} from 'esbuild';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
const root=fileURLToPath(new URL('./',import.meta.url));
const result=await build({
    absWorkingDir:root,entryPoints:['main.ts'],write:false,bundle:true,format:'iife',treeShaking:true,
    metafile:true,outdir:'out',legalComments:'inline',target:'chrome110',minify:true,charset:'utf8'
});
const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text;
const css=result.outputFiles.find(f=>f.path.endsWith('.css')).text;
const shipped=Object.values(result.metafile.outputs).flatMap(o=>Object.entries(o.inputs).filter(([,m])=>m.bytesInOutput>0).map(([p])=>p));
if(shipped.some(p=>/node_modules|wailsjs|src\/(?:ai|editor|shell|db|plugin)\//.test(p)))throw Error('Unexpected runtime imports: '+shipped.join(', '));
const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; media-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none';";
const page=readFileSync(join(root,'index.html'),'utf8')
    .replace('<meta charset="utf-8">','<meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="'+policy+'">')
    .replace('</head>',()=>'<style>'+css+'</style></head>')
    .replace('<script type="module" src="./main.ts"></script>',()=>'<script>'+js.replace(/<\/script/gi,'<\\/script')+'</script>');
if(/<script[^>]*src=|<link[^>]*stylesheet/i.test(page))throw Error('Not standalone');
writeFileSync(join(root,'DataLens-Interior.html'),page);
console.warn('Standalone bytes:',Buffer.byteLength(page),'· source modules:',shipped.join(', '));
