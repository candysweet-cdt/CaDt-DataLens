// core/ui/interaction-navigation.ts：可复用的面板导航。标题及面板均由调用方提供。
// 分段按钮、移动指示器和点击委托沿用 segmented-control，不创建平行的按钮体系。
import {el} from '../dom.ts';
import {newId} from '../id.ts';
import {createButton} from './button.ts';
import {createSegmentedControl} from './segmented-control.ts';

export {
    attachStickyHeader, attachHideOnScroll, createReadingProgress,
    createScrollSpy, createSnapCarousel, createNewItemsPill,
} from './interaction-navigation-scroll.ts';
export {
    createLoadMore, createProgressHandoff, createStreamingText, createSkeletonSwap,
} from './interaction-navigation-async.ts';

type Choice = {value: string; label: string; disabled?: boolean};
type Content = string | HTMLElement;
type Selection<T extends Choice> = {
    items: readonly T[];
    value?: string;
    ariaLabel?: string;
    onChange?: (value: string) => void;
};

function validate(items: readonly Choice[]) {
    const seen = new Set<string>();
    for (const item of items) {
        if (!item.value || !item.label?.trim() || seen.has(item.value)) {
            throw new TypeError('Panel items require unique nonempty values and visible labels');
        }
        seen.add(item.value);
    }
}

function navigationKey(e: KeyboardEvent, index: number, total: number, horizontal: boolean) {
    if (!total || e.isComposing || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return null;
    if (e.key === 'Home') return 0;
    if (e.key === 'End') return total - 1;
    if (e.key === 'ArrowDown' || (horizontal && e.key === 'ArrowRight')) return (index + 1) % total;
    if (e.key === 'ArrowUp' || (horizontal && e.key === 'ArrowLeft')) return (index + total - 1) % total;
    return null;
}

function selection(options: Selection<Choice>, tabs: boolean, change: (value: string) => void) {
    validate(options.items);
    const id = newId('ui-choices-');
    const control = createSegmentedControl(options.items.map(({value, label, disabled}, i) => ({
        value, label, disabled,
        attrs: tabs ? {id: id + i, 'aria-controls': id + i + '-panel'} : undefined,
    })), {
        semantics: tabs ? 'tabs' : 'radio', className: tabs ? 'ui-nav-tabs' : 'ui-nav-choice',
        ariaLabel: options.ariaLabel ?? (tabs ? '选项卡' : '分段选择'),
        value: options.value, onChange: change, keyboard: false, block: true,
    });
    // 原控件的方向键只更新选中项，不通知宿主；这里和点击走同一条变更路径，避免面板错位。
    const buttons = control.getButtons().filter(button => !button.disabled);
    const keydown = (e: KeyboardEvent) => {
        const index = buttons.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        const next = navigationKey(e, index, buttons.length, true);
        if (next === null) return;
        e.preventDefault();
        buttons[next].focus();
        control.setValue(buttons[next].dataset.value!, true);
    };
    control.element.addEventListener('keydown', keydown);
    let disposed = false;
    return {
        element: control.element, getValue: control.getValue,
        setValue: (value: string) => !disposed && control.setValue(value, true),
        dispose() {
            if (disposed) return;
            disposed = true;
            control.element.removeEventListener('keydown', keydown);
            control.destroy();
            control.element.remove();
        },
    };
}

export function createSegmentedChoice(options: Selection<Choice>) {
    return selection(options, false, value => options.onChange?.(value));
}

/** 面板保持挂载，切换不销毁输入值、滚动位置或外部事件。 */
export function createTabs(options: Selection<Choice & {content: Content}>) {
    const element = el('div', 'ui-nav-group');
    const panels = new Map<string, HTMLElement>();
    function display(value: string) {
        for (const [key, panel] of panels) panel.hidden = key !== value;
    }
    const control = selection(options, true, value => {
        display(value);
        options.onChange?.(value);
    });
    element.append(control.element);
    const buttons = control.element.querySelectorAll('[role=tab]');
    options.items.forEach(({value, content}, i) => {
        const panel = el('div', 'ui-nav-panel');
        panel.setAttribute('role', 'tabpanel');
        panel.id = buttons[i].id + '-panel';
        panel.setAttribute('aria-labelledby', buttons[i].id);
        panel.tabIndex = 0;
        panel.append(content);
        panels.set(value, panel);
        element.append(panel);
    });
    display(control.getValue());
    return {...control, element, dispose() {control.dispose(); element.remove();}};
}

export function createAccordion(options: {
    items: readonly (Choice & {content: Content; expanded?: boolean})[];
    onChange?: (value: string, expanded: boolean) => void;
}) {
    validate(options.items);
    const element = el('div', 'ui-nav-accordion');
    const scope = new AbortController();
    const records = new Map<string, {button: HTMLButtonElement; panel: HTMLElement}>();
    const buttons: HTMLButtonElement[] = [];
    function setExpanded(value: string, expanded: boolean) {
        const record = records.get(value);
        if (!record || record.button.disabled || scope.signal.aborted || record.panel.inert === !expanded) return false;
        if (!expanded && record.panel.contains(document.activeElement)) record.button.focus({preventScroll: true});
        record.button.setAttribute('aria-expanded', String(expanded));
        record.panel.inert = !expanded;
        options.onChange?.(value, expanded);
        return true;
    }
    const prefix = newId('ui-expand-');
    options.items.forEach(({value, label, content, disabled, expanded = false}, i) => {
        const section = el('section');
        const heading = el('h3');
        const button = createButton({label, appearance: 'plain', className: 'ui-nav-title', disabled});
        const panel = el('div', 'ui-nav-answer');
        const inner = el('div');
        const body = el('div');
        button.id = prefix + i;
        panel.id = button.id + '-body';
        button.setAttribute('aria-controls', panel.id);
        button.setAttribute('aria-expanded', String(expanded));
        panel.setAttribute('aria-labelledby', button.id);
        panel.setAttribute('role', 'region');
        panel.inert = !expanded;
        records.set(value, {button, panel});
        if (!disabled) buttons.push(button);
        button.addEventListener('click', () => setExpanded(value, panel.inert), {signal: scope.signal});
        button.addEventListener('keydown', e => {
            const next = navigationKey(e, buttons.indexOf(button), buttons.length, false);
            if (next === null) return;
            e.preventDefault();
            buttons[next].focus();
        }, {signal: scope.signal});
        heading.append(button);
        body.append(content);
        inner.append(body);
        panel.append(inner);
        section.append(heading, panel);
        element.append(section);
    });
    return {element, setExpanded, dispose() {scope.abort(); element.remove();}};
}
