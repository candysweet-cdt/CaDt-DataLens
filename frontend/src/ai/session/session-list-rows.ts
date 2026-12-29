// 会话列表结构变化时按分区复用普通行。临时骨架只持占位符，不先把旧行从页面摘掉。
// 分组头与分页按钮闭包捕获当次数据，始终采用新节点；同一行的位置和内容独立更新。

export function syncSessionRows(host: HTMLElement, desired: HTMLElement[]) {
    const keep = new Set(desired);
    for (const child of Array.from(host.children)) {
        if (!keep.has(child as HTMLElement)) child.remove();
    }
    let cursor = host.firstElementChild;
    for (const next of desired) {
        if (cursor === next) cursor = cursor.nextElementSibling;
        else host.insertBefore(next, cursor);
    }
}

export function createSessionRowPool(list: HTMLElement, eligible: WeakSet<HTMLElement>) {
    const previous = new Map<string, HTMLElement>();
    const slots = new Map<HTMLElement, HTMLElement>();
    const key = (section: string, id: string) => section + ':' + id;
    for (const row of list.querySelectorAll<HTMLElement>('.ai-session-item')) {
        if (eligible.has(row)) previous.set(key(row.dataset.aiListSection!, row.dataset.aiSessionId!), row);
    }
    const stage = list.ownerDocument.createElement('div');
    stage.id = list.id;
    function take(parent: HTMLElement, section: string, id: string) {
        const k = key(section, id);
        const row = previous.get(k);
        if (!row) return;
        previous.delete(k);
        const slot = stage.ownerDocument.createElement('div');
        parent.appendChild(slot);
        slots.set(slot, row);
        return row;
    }

    function commit() {
        const sections = new Map(Array.from(list.children, child => {
            const region = child as HTMLElement;
            return [region.dataset.aiSessionSection, region] as const;
        }));
        const next = Array.from(stage.children, child => {
            const region = child as HTMLElement;
            const section = region.dataset.aiSessionSection;
            if (!section || section === 'tags') return region;
            const old = sections.get(section);
            const body = region.querySelector<HTMLElement>(':scope > .ai-session-section-body');
            if (!body) return region;
            const target = old?.querySelector<HTMLElement>(':scope > .ai-session-section-body');
            const rows = Array.from(body.children, n => slots.get(n as HTMLElement) || n as HTMLElement);
            syncSessionRows(target || body, rows);
            if (!old || !target) return region;
            target.hidden = body.hidden;
            old.firstElementChild!.replaceWith(region.firstElementChild!);
            return old;
        });
        syncSessionRows(list, next);
    }
    return {stage, take, commit};
}
