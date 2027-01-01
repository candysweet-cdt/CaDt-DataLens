// 只读解析工具执行体，按返回分支提取对象键、数组元素、文本插值及附件。
// 只追踪返回值依赖的局部变量，避免把输入校验、日志和内部状态当作输出字段。
import ts from 'typescript';
import {readFileSync,readdirSync} from 'node:fs';

type Node = ts.Node;
const root = new URL('../../../src/',import.meta.url);
const files = new Map<string,ts.SourceFile>();
function source(file:string) {
    if (!files.has(file)) {
        const text = readFileSync(new URL(file+'.ts',root),'utf8');
        files.set(file,ts.createSourceFile(file,text,ts.ScriptTarget.Latest,true));
    }
    return files.get(file)!;
}
function visit(node:Node,fn:(n:Node)=>void, nested=true) {
    fn(node);
    node.forEachChild(n=>{if(nested || !ts.isFunctionLike(n)) visit(n,fn,nested);});
}
function union(items:string[]) {
    return [...new Set(items.filter(Boolean))].sort().join('|');
}
function returns(node:Node):Node[] {
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body)) return [node.body];
    const out:Node[]=[];
    visit(node,n=>{if(ts.isReturnStatement(n)&&n.expression) out.push(n.expression);},false);
    return out;
}
function key(n:Node) {return n.getText().replace(/^['"]|['"]$/g,'');}
function nameOf(n:Node):string {
    if (ts.isPropertyAccessExpression(n)) return n.name.text;
    if (ts.isIdentifier(n)) return n.text;
    return '';
}
function resultOf(body:Node) {
    const locals = new Map<string,Node[]>(), writes = new Map<string,Map<string,Node>>();
    const pushes = new Map<string,Node[]>();
    function add(map:Map<string,Node[]>,name:string,value:Node) {
        const list=map.get(name) || [];
        list.push(value);
        map.set(name,list);
    }
    visit(body,n=>{
        if(ts.isVariableDeclaration(n)&&n.initializer&&ts.isIdentifier(n.name)) add(locals,n.name.text,n.initializer);
        if(ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsToken,ts.SyntaxKind.PlusEqualsToken].includes(n.operatorToken.kind)) {
            if(ts.isIdentifier(n.left)) add(locals,n.left.text,n.right);
            if(ts.isPropertyAccessExpression(n.left)&&ts.isIdentifier(n.left.expression)) {
                const id=n.left.expression.text;
                if(!writes.has(id)) writes.set(id,new Map());
                writes.get(id)!.set(n.left.name.text,n.right);
            }
        }
        if(ts.isCallExpression(n)&&ts.isPropertyAccessExpression(n.expression)&&n.expression.name.text==='push'){
            for(const arg of n.arguments) add(pushes,n.expression.expression.getText(),arg);
        }
    },false);
    // 局部格式化函数可能向外层返回的数组追加文本（如目录树递归）。
    visit(body,n=>{
        if(!(ts.isFunctionDeclaration(n)||ts.isArrowFunction(n)) || n===body || !n.body) return;
        visit(n.body,inner=>{
            if(!ts.isCallExpression(inner)||!ts.isPropertyAccessExpression(inner.expression)) return;
            const target=inner.expression.expression.getText();
            if(inner.expression.name.text==='push'&&locals.has(target)) {
                for(const item of inner.arguments) add(pushes,target,item);
            }
        },false);
    });
    const active = new Set<Node>();
    const cache = new Map<Node,string>();
    function shape(n:Node):string {
        if(cache.has(n)) return cache.get(n)!;
        if(active.has(n)) return 'self';
        active.add(n);
        const value=render(n);
        active.delete(n);
        cache.set(n,value);
        return value;
    }
    function object(n:ts.ObjectLiteralExpression) {
        const props=n.properties.map(p=>{
            if(ts.isSpreadAssignment(p)) return '...'+shape(p.expression);
            const value=ts.isPropertyAssignment(p)?p.initializer:p.name;
            return key(p.name)+':'+shape(value);
        });
        return '{'+props.sort().join(',')+'}';
    }
    function render(n:Node):string {
        if(ts.isParenthesizedExpression(n)||ts.isAwaitExpression(n)||ts.isAsExpression(n)||ts.isNonNullExpression(n)) return shape(n.expression);
        if(ts.isConditionalExpression(n)) return union([shape(n.whenTrue),shape(n.whenFalse)]);
        if(ts.isObjectLiteralExpression(n)) return object(n);
        if(ts.isArrayLiteralExpression(n)) return '['+union(n.elements.map(shape))+']';
        if(ts.isSpreadElement(n)) return '...'+shape(n.expression);
        if(ts.isArrowFunction(n)||ts.isFunctionExpression(n)) return union(returns(n).map(shape));
        if(ts.isIdentifier(n)){
            const assigned=writes.get(n.text);
            const props=assigned?[...assigned].map(([k,v])=>k+':'+shape(v)).sort():[];
            const parts=(locals.get(n.text)||[]).map(shape);
            for(const [target,items] of pushes) {
                if(target.startsWith(n.text+'.')) parts.push(target.slice(n.text.length)+'=['+union(items.map(shape))+']');
            }
            if(pushes.has(n.text)) parts.push('['+union(pushes.get(n.text)!.map(shape))+']');
            if(props.length) return union(parts)+'&{'+props.join(',')+'}';
            return union(parts)||'$'+n.text;
        }
        if(ts.isStringLiteralLike(n)&&ts.isPropertyAssignment(n.parent)&&/^(status|kind|type|mode|state|mime|action|role)$/.test(key(n.parent.name))) return JSON.stringify(n.text);
        if(ts.isStringLiteralLike(n)&&/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(n.text)) return JSON.stringify(n.text);
        if(ts.isStringLiteralLike(n)||ts.isTemplateExpression(n)) return 'string';
        if(ts.isNumericLiteral(n)) return 'number';
        if(n.kind===ts.SyntaxKind.NullKeyword) return 'null';
        if(n.kind===ts.SyntaxKind.TrueKeyword||n.kind===ts.SyntaxKind.FalseKeyword) return n.getText();
        if(ts.isPrefixUnaryExpression(n)&&n.operator===ts.SyntaxKind.ExclamationToken) return 'boolean';
        if(ts.isBinaryExpression(n)){
            if([ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken,ts.SyntaxKind.AmpersandAmpersandToken].includes(n.operatorToken.kind)) return union([shape(n.left),shape(n.right)]);
            if(n.operatorToken.kind===ts.SyntaxKind.PlusToken) return 'concat';
            if([ts.SyntaxKind.MinusToken,ts.SyntaxKind.SlashToken,ts.SyntaxKind.AsteriskToken].includes(n.operatorToken.kind)) return 'number';
            return 'boolean';
        }
        if(ts.isCallExpression(n)){
            const name=nameOf(n.expression);
            if(n.expression.getText()==='JSON.stringify'&&n.arguments.length) return 'json'+shape(n.arguments[0]);
            if(n.expression.getText()==='Object.fromEntries') return 'dict'+shape(n.arguments[0]);
            if(n.expression.getText()==='Object.assign') return n.arguments.map(shape).join('&');
            if(name==='map'&&n.arguments.length) return '['+shape(n.arguments[0])+']';
            if(['filter','sort','slice'].includes(name)&&ts.isPropertyAccessExpression(n.expression)) return shape(n.expression.expression);
            if(['String','join','trim','toString'].includes(name)) return 'string';
            if(['Number','min','max','round'].includes(name)) return 'number';
            return '@'+(name||'callback');
        }
        if(ts.isPropertyAccessExpression(n)) return '.'+n.name.text;
        if(ts.isElementAccessExpression(n)) return 'dynamic';
        return ts.SyntaxKind[n.kind];
    }
    // 文本没有 JSON 键。沿输出表达式追踪参与拼接的字段、格式化调用和模板标签。
    const seen=new Set<Node>(), fields=new Set<string>();
    function trace(n:Node) {
        if(seen.has(n)) return;
        seen.add(n);
        if(ts.isIdentifier(n)){
            for(const [target,items] of pushes) if(target.startsWith(n.text+'.')) items.forEach(trace);
            for(const value of [...locals.get(n.text)||[],...pushes.get(n.text)||[]]) trace(value);
            return;
        }
        if(ts.isPropertyAccessExpression(n)){
            if(!ts.isCallExpression(n.parent)||n.parent.expression!==n) fields.add(n.name.text);
            trace(n.expression);
            return;
        }
        if(ts.isStringLiteralLike(n)||ts.isTemplateLiteralToken(n)){
            for(const hit of n.text.matchAll(/([a-zA-Z_]\w*|[\u4e00-\u9fa5]{1,15})[：:=]/g)) fields.add(hit[1]+'=');
            return;
        }
        if(ts.isCallExpression(n)) {
            const fn=nameOf(n.expression);
            if(fn==='toolErrorText' && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) fields.add('error:'+n.arguments[0].text);
            // 后端请求参数不属于回执；格式化回调单独追踪。
            if(/^([A-Z][A-Za-z]+)$/.test(fn)&&ts.isPropertyAccessExpression(n.expression)) return;
            if(fn==='finish' && n.arguments[0]) fields.add(shape(n.arguments[0]));
            if(fn && /^(format|render|describe|build|summari|.*(?:Text|Line|Stats|Label)$)/.test(fn)) fields.add('@'+fn);
        }
        if(ts.isPropertyAssignment(n)){trace(n.initializer);return;}
        n.forEachChild(trace);
    }
    const values=returns(body);
    // Promise 通过 resolve 发出结果，普通 return 可能只表示提前退出。
    visit(body,n=>{
        if(ts.isCallExpression(n)&&nameOf(n.expression)==='resolve'&&n.arguments.length&&
            n.expression.getText()!=='Promise.resolve') values.push(n.arguments[0]);
    });
    values.forEach(trace);
    // 捕获返回后续字段赋值中的嵌套成员。
    for(const [id,props] of writes) {
        if([...seen].some(n=>ts.isIdentifier(n)&&n.text===id)) props.forEach(trace);
    }
    const attachments:string[]=[];
    visit(body,n=>{
        if(ts.isObjectLiteralExpression(n)&&n.properties.some(p=>p.name&&['images','videos'].includes(key(p.name)))
            &&n.properties.some(p=>p.name&&key(p.name)==='role')) attachments.push(object(n));
        if(ts.isObjectLiteralExpression(n)&&n.properties.some(p=>p.name&&key(p.name)==='mime')&&
            n.properties.some(p=>p.name&&['data','dataUrl','path'].includes(key(p.name)))) attachments.push(object(n));
    });
    return [union(values.map(shape)),[...fields].sort().join(' '),union(attachments)].filter(Boolean).join(' / ');
}

const actions = 'shell/actions/';
const bundles = 'ai/tools/bundles/';
const registry = new Map<string,Node>();
const methods = new Map<string,Node>();
function index(file:string,register=true) {
    visit(source(file),n=>{
        if(register&&ts.isPropertyAssignment(n)&&ts.isArrowFunction(n.initializer)&&ts.isObjectLiteralExpression(n.parent)
            && (ts.isReturnStatement(n.parent.parent)||file.startsWith(bundles))) {
            registry.set(key(n.name),n.initializer);
        }
        if(ts.isMethodDeclaration(n)&&ts.isObjectLiteralExpression(n.parent)&&ts.isVariableDeclaration(n.parent.parent)){
            methods.set(file+'#'+key(n.parent.parent.name)+'.'+key(n.name),n);
        }
        if((ts.isFunctionDeclaration(n)||ts.isFunctionExpression(n))&&n.name) methods.set(file+'#'+n.name.text,n);
        if(ts.isCaseClause(n)&&ts.isStringLiteral(n.expression)&&n.expression.text.startsWith('db_')) registry.set(n.expression.text,n);
        if(ts.isIfStatement(n)&&ts.isBinaryExpression(n.expression)&&n.expression.left.getText()==='action'&&
            ts.isStringLiteral(n.expression.right)&&file==='ai/compose/tools-functions-factory') registry.set(n.expression.right.text,n.thenStatement);
    });
}
for(const dir of [actions,bundles]){
    for(const f of readdirSync(new URL(dir,root)).sort()) if(f.endsWith('.ts')) index(dir+f.slice(0,-3));
}
for(const f of ['ai/chat/ai-reminders','ai/session/ai-session-app-actions','ai/config/ai-account-group-bridge',
    'db/views/db-app-actions','ai/compose/tools-functions-factory']) index(f);

export function project(name:string) {
    const body=registry.get(name);
    return body?resultOf(body):'';
}
export function helper(file:string,fn:string) {
    if(!files.has(file)) index(file,false);
    const body=methods.get(file+'#'+fn);
    if(!body) throw new Error('无法定位返回函数 '+file+'#'+fn);
    return resultOf(body);
}
// 测试解析器自身也要用负样本校验，不能仅凭登记数判断覆盖。
export function sampleProjection(sourceText:string) {
    const file=ts.createSourceFile('sample.ts',sourceText,ts.ScriptTarget.Latest,true);
    return resultOf(file.statements[0]);
}
