// 已迁窗口只从登记的 HTML 装配。使用 Vite 解析过的模块图（含别名、重导出和动态导入），
// 另查源码中不能静态解析的 import，以及最终产物的共享分块。
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import ts from 'typescript';
import {WINDOW_STYLE_REQUIREMENTS} from './window-style-guard.mjs';

const forbidden = /\/src\/(?:main|bridge\/bridge-ui|shell\/windows\/dom-refs|settings\/settings-ui|ai\/ai-panel)\.[jt]s$/;
const clean = id => id.split('?')[0].replaceAll('\\','/');

export function checkWindowGraph(start, dependencies) {
    const seen = new Set();
    function visit(id, parents) {
        if (seen.has(id)) return;
        if (forbidden.test(clean(id))) throw Error('独立窗口引入主窗口模块 '+[...parents,id].join(' → '));
        seen.add(id);
        for (const next of dependencies(id)) visit(next, [...parents,id]);
    }
    visit(start, []);
    return seen;
}

export function checkWindowSource(id, code) {
    const file = ts.createSourceFile(id,code,ts.ScriptTarget.Latest,true);
    function visit(node) {
        if (ts.isCallExpression(node) && node.expression.kind===ts.SyntaxKind.ImportKeyword) {
            const arg=node.arguments[0];
            if (arg && ts.isStringLiteralLike(arg)) return;
            // Wails 只在原生资产服务器提供 runtime.js，构建期没有对应文件。
            if (clean(id).endsWith('/src/core/wails-runtime.ts') && arg?.getText()==='runtimeURL' &&
                /const runtimeURL:\s*string\s*=\s*['"]\/wails\/runtime.js['"]/.test(code)) return;
            throw Error('不能静态解析窗口依赖 '+id+' '+node.getText());
        }
        ts.forEachChild(node,visit);
    }
    visit(file);
}

export function checkWindowHtml(html, entry) {
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
    const [attrs,body] = scripts[0]?.slice(1) || [];
    if (scripts.length!==1 || body.trim() || !/\btype=["']module["']/.test(attrs) ||
        attrs.match(/\bsrc=["']([^"']+)["']/)?.[1]!==entry) throw Error('独立窗口脚本必须唯一且匹配 '+entry);
}

/** @returns {import('vite').Plugin} */
export function guardWindowEntries(entries) {
    return {
        name:'cadt-window-entries',
        apply:'build',
        generateBundle(_,bundle) {
            for (const {html,entry} of entries) {
                checkWindowHtml(readFileSync(html,'utf8'),entry);
                const root = [...this.getModuleIds()].find(id=>clean(id)===clean(html));
                if (!root) throw Error('未构建 '+html);
                const graph = checkWindowGraph(root,id=>{
                    const info=this.getModuleInfo(id);
                    if(!info || info.isExternal) throw Error('未解析窗口依赖 '+id);
                    if (clean(id).includes('/src/') && /\.[jt]s$/.test(id) && !id.includes('node_modules')) {
                        checkWindowSource(id,readFileSync(id,'utf8'));
                    }
                    return [...info.importedIds,...info.dynamicallyImportedIds];
                });
                const expected=clean(resolve(html,'..','.'+entry));
                if (![...graph].some(id=>clean(id)===expected)) throw Error('缺少窗口模块 '+entry);
                // 公共组件样式依赖（与 test/core/window-component-style.test.ts 同一份清单）：
                // 窗口用到的组件族必须真的进到构建产物里——漏引即红。
                const requirement = WINDOW_STYLE_REQUIREMENTS.find(r => clean(r.entry) === clean(entry));
                if (requirement) {
                    const cssFiles = new Set();
                    const collectCss = (id) => {
                        if (cssFiles.has(id)) return;
                        const info = this.getModuleInfo(id);
                        if (!info) return;
                        if (id.endsWith('.css')) { cssFiles.add(clean(id)); return; }
                        for (const next of [...info.importedIds, ...info.dynamicallyImportedIds]) collectCss(next);
                    };
                    for (const id of this.getModuleIds()) {
                        if (id.endsWith('.css')) collectCss(id);
                    }
                    for (const family of requirement.families) {
                        const wanted = clean(resolve(root, '..', 'src', family));
                        if (!cssFiles.has(wanted)) {
                            throw Error(`窗口 ${requirement.html} 缺公共组件样式 ${family}（组件会退回浏览器原生外观）`);
                        }
                    }
                }
                const chunks = Object.values(bundle).filter(c=>c.type==='chunk' && c.isEntry && clean(c.facadeModuleId||'')===clean(html));
                if (!chunks.length) throw Error('缺少入口分块 '+html);
                for (const chunk of chunks) checkWindowGraph(chunk.fileName,id=>{
                    const part=bundle[id];
                    if(!part || part.type!=='chunk') throw Error('找不到窗口分块 '+id);
                    for(const mod of part.moduleIds) if(forbidden.test(clean(mod))) throw Error(id+' 带入 '+mod);
                    return [...part.imports,...part.dynamicImports];
                });
            }
        },
    };
}
