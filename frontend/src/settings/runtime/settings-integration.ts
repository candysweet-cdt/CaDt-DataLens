// settings/settings-integration.ts：系统集成与关于页版本。
//
// P2 第四分节。两块合并在一个模块里的理由：它们都是「设置页与操作系统 / 应用本体
// 的交互」——文件关联、右键菜单、Agent 技能注册（走 backend.SetXxx），以及关于页
// 版本号（走 backend.GetAppVersion）。都不持有跨节状态。
//
// 唯一的缓存 aboutVersionText 只服务 fillAboutVersion：版本号在进程生命周期内不变，
// 缓存避免每次打开设置页都打一次后端。
import {iconSvg} from '../../core/icons.ts';
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

export type IntegrationEls = {
    fileAssoc?: HTMLInputElement | null;
    contextMenu?: HTMLInputElement | null;
    agentSkill?: HTMLInputElement | null;
    exePath?: HTMLElement | null;
    skillDirs?: HTMLElement | null;
};

export type SettingsIntegrationDeps = {
    backend: () => any;
    els: () => IntegrationEls;
    flash: (message: string, isError?: boolean) => void;
};

export function createSettingsIntegration(deps: SettingsIntegrationDeps) {
    // 关于页版本号唯一来源是 Go 的 appVersion（GetAppVersion 绑定），index.html 只留占位符。
    let aboutVersionText = '';
    // 系统集成开关是真实异步后端写：在途必须等，失败必须可见且阻止退出静默放行。
    // 失败后由下一次成功写入清除；界面经 syncIntegrationStatus 回到后端真实状态，可再次切换重试。
    let activeWrite: Promise<void> | null = null;
    let lastWriteFailed = false;
    const unregisterIntegrationClose = registerSettingsCloseCheck('settings-integration', async () => {
        const running = activeWrite;
        if (running) await running;
        return !activeWrite && !lastWriteFailed;
    });
    void unregisterIntegrationClose;

    async function fillAboutVersion() {
        const el = document.getElementById('about-version');
        if (!el) return;
        if (aboutVersionText) {
            el.textContent = aboutVersionText;
            return;
        }
        try {
            const backend = deps.backend();
            if (backend && backend.GetAppVersion) {
                const version = await backend.GetAppVersion();
                if (version) {
                    aboutVersionText = version;
                    el.textContent = version;
                }
            }
        } catch (e) {
            // 尽力而为：版本取不到就保留占位符，不打扰用户
        }
    }

    async function syncIntegrationStatus() {
        const els = deps.els();
        const backend = deps.backend();
        if (!els.fileAssoc) return;
        if (!backend.GetIntegrationStatus) {
            if (els.exePath) els.exePath.textContent = '当前版本不支持系统集成';
            return;
        }
        try {
            // 绑定面该返回值还是 unknown（d.ts「待补」），按 Go 侧 IntegrationStatus 字段收窄
            const status = (await backend.GetIntegrationStatus()) as {fileAssoc?: boolean; contextMenu?: boolean; executable?: string};
            els.fileAssoc.checked = !!status.fileAssoc;
            if (els.contextMenu) els.contextMenu.checked = !!status.contextMenu;
            if (els.exePath) {
                els.exePath.textContent = status.executable || '—';
                els.exePath.dataset.tip = status.executable || '';
            }
        } catch (e) {
            deps.flash('读取系统集成状态失败：' + e, true);
        }
        if (backend.GetAgentSkillStatus && els.agentSkill) {
            try {
                // 同上：AgentSkillStatus 也是 unknown，按 Go 侧字段收窄
                const skill = (await backend.GetAgentSkillStatus()) as {home?: string; targets: Array<{dir: string; registered: boolean}>};
                els.agentSkill.checked = skill.targets.some((t) => t.registered);
                if (els.skillDirs) {
                    const home = skill.home || '';
                    els.skillDirs.innerHTML = skill.targets.map((t) => {
                        const raw = home && t.dir.startsWith(home) ? '~' + t.dir.slice(home.length) : t.dir;
                        const dir = raw.replace(/\\/g, '/');
                        const mark = iconSvg(t.registered ? 'check' : 'circle', 12);
                        return '<span class="skill-dir-state">' + mark + dir + '</span>';
                    }).join('');
                }
            } catch (e) {
                if (els.skillDirs) els.skillDirs.textContent = '读取技能状态失败';
            }
        }
    }

    async function applyIntegration(kind: 'SetFileAssociation' | 'SetContextMenu' | 'SetAgentSkill',
        checkbox: HTMLInputElement, label: string) {
        const enabled = checkbox.checked;
        const backend = deps.backend();
        const els = deps.els();
        if (!backend[kind]) {
            checkbox.checked = !enabled;
            deps.flash('当前版本不支持系统集成', true);
            return;
        }
        for (const el of [els.fileAssoc, els.contextMenu, els.agentSkill]) {
            if (el) el.disabled = true;
        }
        const write = (async () => {
            noteSettingsWrite();
            try {
                await backend[kind](enabled);
                lastWriteFailed = false;
                deps.flash(label + (enabled ? '已注册' : '已取消'));
            } catch (e) {
                lastWriteFailed = true;
                deps.flash(label + (enabled ? '注册失败：' : '取消注册失败：') + e, true);
            } finally {
                for (const el of [els.fileAssoc, els.contextMenu, els.agentSkill]) {
                    if (el) el.disabled = false;
                }
                await syncIntegrationStatus();
            }
        })();
        activeWrite = write;
        try { await write; }
        finally { if (activeWrite === write) activeWrite = null; }
    }

    return {applyIntegration, fillAboutVersion, syncIntegrationStatus};
}
