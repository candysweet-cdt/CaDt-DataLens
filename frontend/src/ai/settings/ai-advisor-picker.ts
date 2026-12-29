// ai-advisor-picker.ts：当前会话的顾问选择器（独立于主模型，默认无）。
// 选型只写会话，不切换主模型；菜单经浮层栈，控件与图标走 core 工厂。
import {iconSvg} from '../../core/icons.ts';
import {attachDismissibleLayer, createButton, createInput, placePopover} from '../../core/ui/public.ts';
import {effectiveModelsOf} from '../config/ai-account-groups.ts';
import {normalizeAdvisorModelRef, resolveAdvisorModel, supportsAdvisorSession, type AdvisorMainModel} from '../core/ai-advisor-model.ts';
import type {AIAppConfig} from '../core/ai-contract-types.ts';

type Session = NonNullable<Parameters<typeof supportsAdvisorSession>[0]> & {
    advisorModelRef?: string; _stub?: unknown; _loadError?: unknown; _sending?: unknown;
};
export type AIAdvisorPickerDeps<S extends Session> = {
    chip: HTMLButtonElement | null;
    currentSession: () => S | null;
    config: () => AIAppConfig;
    mainModel: (session: S) => AdvisorMainModel | null;
    isBusy: (id: string) => boolean;
    persist: (session: S) => void;
};

export function createAIAdvisorPicker<S extends Session>(deps: AIAdvisorPickerDeps<S>) {
    const {chip} = deps;
    let owner: S | null = null;
    let menu: HTMLDivElement | null = null;
    let layer: AbortController | undefined;
    let refresh: (() => void) | undefined;
    let disposed = false;
    function blocked(s: S) {
        return !!(s._stub || s._loadError || s._sending || deps.isBusy(s.id!));
    }
    function close() {
        layer?.abort();
        layer = undefined;
        menu?.remove();
        menu = null;
        owner = null;
        refresh = undefined;
        chip?.setAttribute('aria-expanded', 'false');
    }
    function render() {
        if (!chip || disposed) return;
        const s = deps.currentSession();
        const visible = supportsAdvisorSession(s);
        chip.classList.toggle('hidden', !visible);
        if (!s || !visible) return close();
        const ref = normalizeAdvisorModelRef(s.advisorModelRef);
        const config = deps.config();
        const target = ref && resolveAdvisorModel(ref, config);
        const same = target && !resolveAdvisorModel(ref, config, deps.mainModel(s));
        chip.textContent = !ref ? '顾问' : !target ? '顾问不可用' : same ? '顾问 · 请重选' : `顾问 · ${target.entry.model}`;
        chip.disabled = blocked(s);
        chip.dataset.tip = chip.disabled ? '会话空闲且加载完成后可更换顾问' : same ? '与主模型相同，请重选顾问' :
            target ? `${target.account.name || target.account.id} · ${target.account.provider} · ${target.entry.model}` :
            ref ? '顾问不可用，请重选或关闭' : '选择本会话的顾问模型';
        if (s !== owner || chip.disabled) close();
        else refresh?.();
    }
    function toggle() {
        if (menu) return close();
        const current = deps.currentSession();
        if (disposed || !chip || !current || !supportsAdvisorSession(current) || blocked(current)) return;
        const s: S = current;
        owner = s;
        const doc = chip.ownerDocument;
        const panel = menu = doc.createElement('div');
        panel.className = 'ai-advisor-picker';
        panel.setAttribute('aria-label', '选择会话顾问');
        const {control: input} = createInput({type: 'search', placeholder: '搜索账号、供应商或模型'});
        input.setAttribute('aria-label', input.placeholder);
        const note = doc.createElement('div');
        note.setAttribute('role', 'status');
        const list = doc.createElement('div');
        list.className = 'ai-advisor-list';
        list.setAttribute('role', 'listbox');
        list.setAttribute('aria-label', '顾问模型');
        panel.append(input, note, list);
        function choose(ref: string) {
            if (panel !== menu) return;
            if (deps.currentSession() !== s || !supportsAdvisorSession(s) || blocked(s)) return render();
            if (ref && !resolveAdvisorModel(ref, deps.config(), deps.mainModel(s))) return render();
            if (ref !== s.advisorModelRef) {
                s.advisorModelRef = ref;
                deps.persist(s);
            }
            close();
            render();
            chip?.focus();
        }
        refresh = () => {
            const config = deps.config();
            const main = deps.mainModel(s);
            const selected = normalizeAdvisorModelRef(s.advisorModelRef);
            const warning = !selected || resolveAdvisorModel(selected, config, main) ? '' :
                resolveAdvisorModel(selected, config) ? '顾问与主模型相同，请重选。' : '顾问不可用，请重选或关闭。';
            note.textContent = warning + '建议选择比主模型更强的模型。咨询时必要摘要可能发送至所选账号，并产生额外用量。';
            const terms = input.value.toLowerCase().split(/\s+/).filter(Boolean);
            const focused = list.contains(doc.activeElement) ? (doc.activeElement as HTMLElement).dataset.ref : undefined;
            list.replaceChildren();
            function row(ref: string, text: string, disabled = false) {
                const button = createButton({label: text, appearance: 'plain'});
                button.dataset.ref = ref;
                if (selected === ref) {
                    const mark = doc.createElement('span');
                    mark.setAttribute('aria-hidden', 'true');
                    mark.innerHTML = iconSvg('check', 14);
                    button.prepend(mark);
                }
                button.setAttribute('aria-pressed', String(selected === ref));
                button.disabled = disabled;
                button.addEventListener('click', () => choose(ref));
                list.append(button);
                if (focused === ref && !disabled) button.focus({preventScroll: true});
            }
            row('', '无');
            let count = 0;
            for (const account of config.profiles) {
                const caption = `${account.name || account.id} · ${account.provider}`;
                let heading = false;
                for (const entry of effectiveModelsOf(config, account)) {
                    const ref = normalizeAdvisorModelRef(`${account.id}|${entry.id}`);
                    const searchable = `${caption} ${entry.model}`.toLowerCase();
                    if (!terms.every(term => searchable.includes(term)) || !resolveAdvisorModel(ref, config)) continue;
                    if (!heading) {
                        const title = doc.createElement('strong');
                        title.textContent = caption;
                        list.append(title);
                        heading = true;
                    }
                    const same = !resolveAdvisorModel(ref, config, main);
                    row(ref, entry.model + (same ? '（当前主模型，请重选）' : ''), same);
                    count++;
                }
            }
            if (!count) list.append(terms.length ? '没有匹配的模型' : '请先在设置中配置模型');
            placePopover(panel, chip, {align: 'right', placement: 'top'});
        };
        input.addEventListener('input', refresh);
        panel.addEventListener('keydown', event => {
            if (event.isComposing) return;
            if (event.key === 'Escape') return; // 由全局 overlay 栈关闭。
            if (!['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)) return;
            const buttons = Array.from(list.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            if (event.key === 'Enter') {
                if (event.target !== input) return;
                event.preventDefault();
                if (buttons.length === 2 && input.value.trim()) buttons[1]?.click();
                return;
            }
            event.preventDefault();
            const items: HTMLElement[] = [input, ...buttons];
            const index = items.indexOf(doc.activeElement as HTMLElement);
            items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
        });
        doc.body.append(panel);
        layer = new AbortController();
        attachDismissibleLayer({id: 'ai-advisor-picker', kind: 'popover', element: panel,
            anchor: chip, outside: true, close: () => {
                const restoreFocus = panel.contains(doc.activeElement);
                close();
                if (restoreFocus) chip.focus({preventScroll: true});
            }}, layer.signal);
        chip.setAttribute('aria-expanded', 'true');
        refresh();
        input.focus();
    }
    function dispose() {
        disposed = true;
        chip?.removeEventListener('click', toggle);
        close();
    }
    chip?.addEventListener('click', toggle);
    return {toggle, render, close, dispose};
}
