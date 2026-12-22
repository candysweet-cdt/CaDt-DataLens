// Fixed, navigation-only destinations for the settings owner. A request carries
// neither a DOM selector from the caller nor a control value or action.
export const OWNER_CONTROLS = {
    ai: [
        'ai-opt-display-mode',
        'ai-opt-chatfont-en',
        'ai-opt-chatfont-cjk',
        'ai-opt-chatfont-code',
        'ai-opt-long-paste-host',
        'ai-opt-open-memory',
        'ai-opt-open-skills',
        'ai-opt-open-logs',
        'ai-opt-notify-test',
        'ai-opt-export-keys',
        'ai-opt-export-persona',
        'ai-opt-export',
        'ai-opt-import',
    ],
    models: [
        'ai-opt-preset',
        'ai-opt-preset-add',
        'ai-model-export',
        'ai-model-import',
    ],
    permissions: [
        'ai-opt-default-desktop',
        'ai-opt-perm-add-kind',
        'ai-opt-perm-add-behavior',
        'ai-opt-perm-add-pattern',
        'ai-opt-perm-add-btn',
        'ai-opt-perm-allow',
        'ai-opt-perm-ask',
        'ai-opt-perm-deny',
        'ai-opt-sandbox-scan',
        'ai-opt-sandbox-revoke',
        'ai-opt-approved-clear',
        'ai-opt-local-semantic',
        'ai-opt-local-refresh',
        'ai-opt-local-market',
        'ai-opt-local-test',
        'ai-opt-local-reset',
        'ai-opt-local-clear',
        'ai-opt-local-export',
    ],
} as const;

export type OwnerControlPane = keyof typeof OWNER_CONTROLS;
export function ownerControlPage(key: unknown): {pane: OwnerControlPane; id: string} | null {
    if (typeof key !== 'string') return null;
    for (const pane of Object.keys(OWNER_CONTROLS) as OwnerControlPane[]) {
        for (const id of OWNER_CONTROLS[pane]) if (key === 'control-' + id) return {pane, id};
    }
    return null;
}
