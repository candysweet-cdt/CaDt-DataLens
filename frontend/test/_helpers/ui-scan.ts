// UI debt is a multiset, not a quota. A move across symbols is a new use.
// Source-relative paths only. No line numbers or whitespace in the identity.
import ts from 'typescript';
import {createHash} from 'node:crypto';
import {posix} from 'node:path';

type Rule = 'raw-control' | 'pseudo-button' | 'overlay' | 'deep-import' | 'public-cycle' | 'public-boundary';
export type Finding = {file: string; owner: string; rule: Rule; digest: string; line: number};
export type NativePermit = Omit<Finding, 'line'> & {reason: string; count: number};
const digest = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 24);
const key = (f: Omit<Finding, 'line'>) => JSON.stringify([f.file, f.rule, f.owner, f.digest]);
const controls = /^(button|input|textarea|select|option|optgroup)$/i;
const overlayClass = /(?:^|\s)(?:modal-mask|dialog-mask|modal-overlay|context-menu|[\w-]+-modal-mask)(?:$|\s)/;
const uiRoot = 'src/core/ui/';
const facade = uiRoot + 'public.ts';

function controlRule(tag: string, role = '', cls = ''): Rule | null {
    if (controls.test(tag)) return 'raw-control';
    if (tag === 'dialog' || /^(?:dialog|alertdialog|menu)$/.test(role) || overlayClass.test(cls)) return 'overlay';
    if (role === 'button') return 'pseudo-button';
    return null;
}

// Tokenize actual open tags including quotes with >, boolean and unquoted attributes,
// excluding comments and raw-text script/style blocks. Normalize attribute order and spaces.
function html(text: string, add: (rule: Rule, body: string, offset: number) => void) {
    const token = /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<([a-z][\w:-]*)\b((?:"[^"]*"|'[^']*'|[^"'>])*)>/gi;
    for (const match of text.matchAll(token)) {
        if (!match[2]) continue;
        const tag = match[2].toLowerCase();
        const attrs: Record<string, string> = Object.create(null);
        for (const p of match[3].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
            attrs[p[1].toLowerCase()] = (p[2] ?? p[3] ?? p[4] ?? '').trim().replace(/\s+/g, ' ');
        }
        const rule = controlRule(tag, attrs.role?.toLowerCase(), attrs.class);
        if (rule) {
            const label = text.slice(match.index + match[0].length).split('<', 1)[0].trim().replace(/\s+/g, ' ');
            add(rule, JSON.stringify([tag, Object.entries(attrs).sort(), label]), match.index);
        }
    }
}

function unwrap(n: ts.Node): ts.Node {
    while (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isTypeAssertionExpression(n)
        || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n)) n = n.expression;
    return n;
}
function field(node: ts.Node) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
    return ts.isIdentifier(node) ? node.text : '';
}

// Compiler tokens retain literal contents, identifiers and operator kinds, not trivia.
function shape(n: ts.Node, file: ts.SourceFile): string {
    const parts: unknown[] = [];
    const walk = (x: ts.Node) => {
        if (ts.isStringLiteralLike(x)) parts.push(['string', x.text]);
        else if (x.getChildCount(file) === 0) parts.push([x.kind, x.getText(file)]);
        else for (const child of x.getChildren(file)) walk(child);
    };
    walk(n);
    return JSON.stringify(parts);
}
function subject(node: ts.Node, file: ts.SourceFile) {
    const names: string[] = [];
    for (let n = node.parent; n && !ts.isSourceFile(n); n = n.parent) {
        if (ts.isFunctionLike(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
            if (n.name) names.push(n.name.getText(file));
            else if (ts.isVariableDeclaration(n.parent) || ts.isPropertyAssignment(n.parent)) names.push(n.parent.name.getText(file));
            else if (ts.isCallExpression(n.parent)) names.push(field(n.parent.expression) + '()');
        }
    }
    return names.reverse().join('.') || '<module>';
}

export function scanUi(file: string, text: string): Finding[] {
    const found: Finding[] = [];
    const internal = file.startsWith(uiRoot) || file === 'src/core/ui-kit.ts';
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true,
        file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    function record(rule: Rule, body: string, node?: ts.Node, offset = 0) {
        const pos = Math.min(text.length, (node?.getStart(tree) || 0) + offset);
        found.push({file, rule, digest: digest(body), owner: node ? subject(node, tree) : '<html>',
            line: tree.getLineAndCharacterOfPosition(pos).line + 1});
    }
    if (file.endsWith('.html')) {
        html(text, (rule, body, at) => record(rule, body, undefined, at));
        return found;
    }
    function checkImport(spec: string, node: ts.Node) {
        const target = posix.normalize(spec.startsWith('.') ? posix.join(posix.dirname(file), spec)
            : spec.replace(/^(@|~|\/src)\//, 'src/'));
        const path = target.replace(/\.(ts|js)$/, '') + '.ts';
        if (file === facade && (!path.startsWith(uiRoot) ||
            /\/(?:container|contextmenu|edit-menu|overlay-stack|select\/select)\.ts$/.test(path)))
            record('public-boundary', shape(node, tree), node);
        if (internal) {
            if (path === facade) record('public-cycle', shape(node, tree), node);
            if (file.startsWith(uiRoot) && (/^src\/(?!core\/)/.test(path) || /\/(?:clipboard|kv-store|storage-keys|state|backend|ui-kit)\.ts$/.test(path)
                || /wailsjs\//.test(path))) record('public-boundary', shape(node, tree), node);
        } else if ((path.startsWith(uiRoot) && path !== facade) || path === 'src/core/ui-kit.ts') {
            record('deep-import', shape(node, tree), node);
        }
    }
    const aliases = new Set(['el', 'node', 'domEl', 'createElement', 'dialogNode', 'groupDialogNode']);
    const values = new Map<string, ts.Expression>();
    const forwards: {name: string; param: string; body: ts.Node}[] = [];
    const focusable = new Set<string>();
    const receiver = (node: ts.Node) => subject(node, tree) + ':' + node.getText(tree);
    function gather(n: ts.Node) {
        if (ts.isBinaryExpression(n) && ts.isPropertyAccessExpression(n.left) && n.left.name.text === 'tabIndex'
            && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.right.getText(tree) === '0')
            focusable.add(receiver(n.left.expression));
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'setAttribute'
            && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && n.arguments[0].text.toLowerCase() === 'tabindex'
            && n.arguments[1]?.getText(tree).replace(/['"]/g, '') === '0') focusable.add(receiver(n.expression.expression));
        if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === 'el') aliases.add(n.name.text);
        if (ts.isVariableDeclaration(n) && n.initializer) {
            if (ts.isIdentifier(n.name)) values.set(n.name.text, n.initializer);
            if (ts.isObjectBindingPattern(n.name)) for (const item of n.name.elements) {
                if (aliases.has((item.propertyName ?? item.name).getText(tree))) aliases.add(item.name.getText(tree));
            }
        }
        if ((ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && n.body && n.parameters[0]) {
            const name = n.name?.text ?? (ts.isVariableDeclaration(n.parent) ? n.parent.name.getText(tree) : '');
            if (name) forwards.push({name, param: n.parameters[0].name.getText(tree), body: n.body});
        }
        ts.forEachChild(n, gather);
    }
    gather(tree);
    function isFactory(expr: ts.Node, visited = new Set<string>()): boolean {
        const n = unwrap(expr);
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'bind')
            return isFactory(n.expression.expression, visited);
        const name = field(n);
        if (aliases.has(name)) return true;
        if (!ts.isIdentifier(n) || visited.has(name) || !values.has(name)) return false;
        visited.add(name);
        return isFactory(values.get(name)!, visited);
    }
    // Follow wrappers which forward a tag argument, even when renamed.
    for (const item of forwards) {
        const visit = (n: ts.Node) => {
            if (ts.isCallExpression(n) && n.arguments[0] && ts.isIdentifier(n.arguments[0])
                && n.arguments[0].text === item.param && isFactory(n.expression)) aliases.add(item.name);
            if (!ts.isFunctionLike(n)) ts.forEachChild(n, visit);
        };
        visit(item.body);
    }
    function literal(expr: ts.Node | undefined, depth = 0): string {
        if (!expr || depth > 8) return '';
        const n = unwrap(expr);
        if (ts.isStringLiteralLike(n)) return n.text;
        if (ts.isIdentifier(n)) return literal(values.get(n.text), depth + 1);
        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken)
            return literal(n.left, depth + 1) + literal(n.right, depth + 1);
        return '';
    }
    function typedByFactory(receiver: ts.Expression, names: string[]) {
        let expression = unwrap(receiver);
        while (ts.isPropertyAccessExpression(expression)) expression = unwrap(expression.expression);
        if (!ts.isIdentifier(expression)) return false;
        const value = values.get(expression.text);
        if (!value) return false;
        const call = unwrap(value);
        return ts.isCallExpression(call) && names.includes(field(call.expression));
    }
    function report(rule: Rule, n: ts.Node) {
        let holder = n;
        while (ts.isAsExpression(holder.parent) || ts.isParenthesizedExpression(holder.parent)) holder = holder.parent;
        const binding = ts.isVariableDeclaration(holder.parent) ? holder.parent.name
            : ts.isBinaryExpression(holder.parent) ? holder.parent.left : null;
        let signature = (binding ? shape(binding, tree) : '') + shape(n, tree);
        // A raw createElement call may have no attributes in the expression.
        // Include the consecutive initialization statements on that binding:
        // replacing A with B under the same local name cannot spend A's debt.
        if (rule === 'raw-control' && binding && ts.isVariableDeclaration(holder.parent)) {
            const statement = holder.parent.parent.parent;
            const block = statement.parent;
            if (ts.isVariableStatement(statement) && (ts.isBlock(block) || ts.isSourceFile(block))) {
                const start = block.statements.indexOf(statement) + 1;
                for (let i = start; i < block.statements.length; i++) {
                    const next = block.statements[i];
                    if (!ts.isExpressionStatement(next)) break;
                    const expr = next.expression;
                    if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
                        !ts.isPropertyAccessExpression(expr.left) ||
                        !['className', 'type', 'textContent', 'innerHTML', 'name', 'id', 'placeholder'].includes(expr.left.name.text) ||
                        expr.left.expression.getText(tree) !== binding.getText(tree)) break;
                    signature += shape(expr, tree);
                }
            }
        }
        record(rule, signature, n);
    }
    function check(n: ts.Node) {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) {
            if (n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) checkImport(n.moduleSpecifier.text, n);
            if (file === facade && ts.isExportDeclaration(n) && (!n.exportClause || !ts.isNamedExports(n.exportClause)))
                report('public-boundary', n);
        }
        if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || field(n.expression) === 'require')) {
            checkImport(literal(n.arguments[0]), n);
        }
        if (!internal) {
            if (ts.isCallExpression(n)) {
                const method = field(n.expression);
                const a = literal(n.arguments[0]), b = literal(n.arguments[1]);
                if (isFactory(n.expression) || method === 'createElementNS') {
                    const tag = method === 'createElementNS' ? b : a;
                    const arg = n.arguments[method === 'createElementNS' ? 1 : 0];
                    const rule = controlRule(tag.toLowerCase(), '', b) || (arg && ts.isConditionalExpression(arg)
                        ? controlRule(literal(arg.whenTrue)) || controlRule(literal(arg.whenFalse)) : null);
                    if (rule) report(rule, n);
                } else if (method === 'addEventListener' && a === 'click' && ts.isPropertyAccessExpression(n.expression)
                    && focusable.has(receiver(n.expression.expression)) && !typedByFactory(n.expression.expression,
                        ['createButton', 'createIconButton', 'Button', 'IconButton'])) {
                    report('pseudo-button', n.expression);
                } else if (method === 'add' && overlayClass.test(a) && ts.isPropertyAccessExpression(n.expression)
                    && field(n.expression.expression) === 'classList') {
                    report('overlay', n);
                } else if (method === 'setAttribute' && a === 'role') {
                    const rule = controlRule('', b);
                    if (rule && !(rule === 'overlay' && ts.isPropertyAccessExpression(n.expression)
                        && typedByFactory(n.expression.expression, ['createModal', 'openModal']))) report(rule, n);
                } else if (method === 'showModal' || ['alert', 'prompt', 'confirm'].includes(method) &&
                    (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression)
                        && ['globalThis', 'window'].includes(n.expression.expression.getText(tree)))) report('overlay', n);
            }
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
                const prop = field(n.left);
                if (prop === 'onclick' && ts.isPropertyAccessExpression(n.left) && focusable.has(receiver(n.left.expression)))
                    report('pseudo-button', n.left);
                const rule = controlRule('', prop === 'role' ? literal(n.right) : '', prop === 'className' ? literal(n.right) : '');
                if (rule) report(rule, n);
            }
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken
                && !(ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
                const body = literal(n);
                if (body.includes('<') && body.includes('>') && !literal(n.left).includes('>') && !literal(n.right).includes('<'))
                    html(body, (rule, tag) => record(rule, tag, n));
            }
            if (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
                const body = ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map(s =>
                    (literal(s.expression) || '{' + digest(shape(s.expression, tree)) + '}') + s.literal.text).join('') : n.text;
                if (body.includes('<')) html(body, (rule, tag, at) => record(rule, tag, n, at));
            }
            if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))
                html(n.getText(tree), (rule, tag) => record(rule, tag, n));
        }
        ts.forEachChild(n, check);
    }
    check(tree);
    return found;
}

export function regressions(before: Finding[], after: Finding[], permits: NativePermit[] = []) {
    const budget = new Map<string, number>();
    for (const item of before) budget.set(key(item), (budget.get(key(item)) ?? 0) + 1);
    for (const p of permits) {
        if (!p.reason.trim() || !Number.isInteger(p.count) || p.count < 1 || p.rule !== 'raw-control' ||
            !p.owner || !p.file || /[*?]/.test(p.file + p.owner) || !/^[a-f0-9]{24}$/.test(p.digest)) throw Error('invalid native permit');
        budget.set(key(p), Math.max(budget.get(key(p)) ?? 0, p.count));
    }
    return after.filter(item => {
        const id = key(item);
        const rest = budget.get(id) ?? 0;
        if (!rest) return true;
        budget.set(id, rest - 1);
        return false;
    });
}
