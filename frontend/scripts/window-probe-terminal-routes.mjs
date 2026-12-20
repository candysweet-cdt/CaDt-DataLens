// Generate the historical and accepted terminal routes from one copied Go source.
// Unknown shapes fail closed. Pure text only; no filesystem, subprocess or Wails calls.
export function terminalProbeVariants(source) {
    const fail=()=>{throw Error('Unrecognized windowOptionsFor route table; inspect the factory before rebuilding probes');};
    const counts=(s,t)=>s.split(t).length-1;
    const lf=source.replaceAll('\r\n','\n');
    const fn='\nfunc windowOptionsFor(', start=lf.indexOf(fn), end=lf.indexOf('\n}\n',start);
    if(counts(lf,fn)!==1||end<start)fail();
    const f=lf.slice(start,end), header='\n\tswitch spec.Mode {\n', pivot=f.indexOf(header);
    if(counts(f,header)!==1||pivot<0)fail();
    const opts=f.slice(0,pivot), tail=f.indexOf('\n\t}\n',pivot+header.length);
    if(tail<0||(opts.match(/^\t\tURL:\s+"\/",$/gm)||[]).length!==1||/opts\.URL\s*=/.test(opts+f.slice(tail)))fail();
    const body=f.slice(pivot+header.length,tail+1), dbg='\tcase windowreg.ModeDebug:\n\t\topts.URL = "/debug-console.html"\n';
    const term='\tcase windowreg.ModeTerminal:\n\t\topts.URL = "/terminal.html"\n';
    if(counts(body,dbg)!==1 || /^\s*default:/m.test(body))fail();
    const old=body.replace(term+dbg,dbg);
    if(/\bModeTerminal\b|["`][^"`]*terminal\.html/.test(old))fail();
    const candidate=old.replace(dbg,term+dbg), pos=start+pivot+header.length;
    if(body!==old&&body!==candidate)fail();
    const splice=(str)=>{const t=lf.slice(0,pos)+str+lf.slice(pos+body.length);return source.includes('\r\n')?t.replaceAll('\n','\r\n'):t;};
    return [splice(old),splice(candidate)];
}
