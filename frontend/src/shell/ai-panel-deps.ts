// shell/ai-panel-deps.ts：createAIPanel 的装配参数（宿主能力清单）。
//
// 从 main.js 的 initAIPanel 搬出（2026-12）。这里只是**清单**，没有逻辑：
// 把宿主（DOM / 服务 / UI 基础设施 / 跨域动作）整理成 ai-panel 认识的形状。
//
// 为什么单独成文件：这段对象字面量是 main.js 类型化时最大的单点
// （实测 181 个类型错误集中在它身上）。搬进 .ts 后可以在这里逐个补类型，
// 而不是在一个 5000 行的 .js 里凭行号摸索。
//
// host 用 any：它装的是 main.js 的顶层状态与函数，那些本身还没有类型。
// 收紧顺序是先给 host 定义接口，再逐个消 any——但那要在所有域边界清晰之后。

/**
 * 构造 ai-panel 的装配参数。
 * @param host 宿主能力（main.js 顶层状态 / 服务 / UI 动作）
 * @returns 参数对象；面板 DOM 不存在时返回 null（调用方据此跳过初始化）
 */
export function buildAIPanelDeps(host: any): any {
    const panelEl = host.els.aiPanel || document.getElementById('ai-panel');
    if (!panelEl) return null;


    // host 解构开始：以下名字来自宿主（main.js 顶层状态 / 服务 / UI 动作）。
    // 对象字面量因此保持原样，搬家时零语义改动。
    const {
        aiGroupRuntime, aiGroupSidebar, aiGroupView, aiPanel, applySessionBadge, backend,
        cjkFonts, copyText, ctxMenu, docSvc, editorFonts, ensureOrchestrationHost,
        failureNotifier, findDocByPath, hasWails, lifecycleHooksCtl, logFrontend, messageCenter,
        mockScenario, openExternalUrl, openGlobalSearch, openNewWindow, parentDirOf, readRecentOpen,
        rt, runAppAction, selectedText, setDragCursor, settings, settingsUI,
        switchRootLight, uiFonts, viewRootMod, wipeguardCtrl, workspaceHiddenCtl, wsSvc,
        APP_ACTIONS, activityLog, appActionDocCaret, appTabViewOf, applyAutoCollapse, applySettings,
        applyViewRoot, baseNameOf, browserViewportLabel, closeDocNow, closeFolder, cmdExitHandlers,
        cmdOutHandlers, currentRoot, currentSessionScopeRoot, decideSessionOpen, fitActiveTerm, flash,
        getPluginHookBus, gitRollbackPaths, gitStateCache, handleAIWorkspaceFileChanged, isMultiWorkspace, loadPlugins,
        openAgentTab, openAgentTeamTab, openAppPageTab, openBgTermTab, openBrowserTab, openConfirmDialog,
        openFolderDialog, openFolderSmart, openFolderWorkspace, openNameDialog, openOrchestrationTab, openPath,
        openSettings, openSideChatTab, openVirtualDoc, pluginHostWiring, pluginToolsMod, renderMarkdownHtml,
        saveSessionNow, sessionPathKey, setBrowserViewport, terminalHostApi, terminalUI, updateAiWidthWidget,
        els, openTargets, getPluginCommandClassifiers, getPluginLoadErrors, renderMermaidBlocks,
} = host;

    const deps: any = {
        // 操作留痕：面板侧有几个只读/审批动作需要记一行（AI 读他会话统计 / AI 请求压缩）。
        // getter 惰性取值——activityLog 在本文件后面才构造，创建期直接取会是 undefined。
        activityLog: () => activityLog,
        // 插件 AI 工具注册表（plugin/plugin-tools.js）：面板内部按三层授权过滤下发，
        // 宿主未注入时面板降级为「无插件工具」，不影响既有能力。
        pluginTools: pluginToolsMod,
        pluginSkills: pluginHostWiring.pluginSkillsMod,
        // 插件钩子总线（S6 插桩点）：getter 延迟求值——总线在 loadPlugins 后才初始化。
        // agent/pre-step / agent/request / agent/request-error 三个 waterfall 点经此接线。
        hookBus: () => getPluginHookBus(),
        // 插件注入的 AI 上下文注册表（plugin/plugin-context.js）
        pluginContext: pluginHostWiring.pluginContextMod,
        pluginContextProviders: pluginHostWiring.pluginContextProviderMod,
        // 桌面授权单飞广播出口（desktop-grant-changed）：面板 grant/revoke 时经这里全窗广播，
        // 各窗口副本收敛（订阅在下方 onApp 区）。浏览器 mock（rt 为空）时静默降级为单窗口语义。
        emitAppEvent: (name: any, payload: any) => {
            if (rt && typeof rt.EventsEmit === 'function') rt.EventsEmit(name, payload);
        },
        panel: panelEl,
        dockParent: document.getElementById('top-row'),
        overlayParent: document.getElementById('main-pane'),
        backend,
        orchestration: ensureOrchestrationHost().adapter,
        settings,
        // 工作区破坏防护（ai-wipeguard.ts）：写路径备份 / run_command 指纹保底 / 熔断判定
        wipeguard: wipeguardCtrl,
        // 消息中心投递回调：notify_send 工具与「需要用户处理」的通知都走这里（message-center.js）；
        // 是否真的写进列表由 ai-notify-policy 的 centerRecord 决定（任务完成不写）
        addMessage: (...args: any[]) => messageCenter.add(...args),
        // 失败 / 后台事件统一通知（消息中心 + toast + 节流）：A/B 级清单专用，
        // 与 notifyDesktop（AI 任务失败 / 提问 / 审批，带会话可见性策略）平行，互不重复。
        notifyFailure: (...args: any[]) => failureNotifier.notifyFailure(...args),
        // 前端诊断日志（调试台 / 运行日志）：面板内「预期内的等待」只留痕不打扰用户，
        // 例如后台通知因目标忙而退回队列。缺了它会退化成 console.debug（面板仍可用）。
        logFrontend: (...args: any[]) => logFrontend(...args),
        // 头部放大镜：开全局搜索并只勾选「AI 会话」分类（会话搜索框已并入这里）
        onHeadSearch: () => openGlobalSearch({aiOnly: true}),
        // 汇总卡「撤销」：回滚本轮编辑的文件到 HEAD（Git checkout / 删除新建文件）。
        // root 是可选的第三参（会话根）：harness 下会话根可能与窗口 Git 根不同，
        // 撤销必须落到会话自己的仓库上，否则会 checkout 错仓库的文件。
        rollbackGitPaths: (paths: any, untracked: any, root: any) => gitRollbackPaths(paths, untracked, root),
        // 会话换手引起的根变更（批次 F 的 switchRootLight）：只切根 + 轻刷，不跑 lifecycle
        // 钩子、不刷 git / 指纹。ai-panel 侧决定换根时调它（未接线 = 旧行为，换手不切树根）。
        switchRootLight: (dir: any) => switchRootLight(dir),
        // AI 工具卡超链接：打开文件并跳到指定行（read_file 卡用）
        openTargets,
        fonts: {latin: uiFonts, cjk: cjkFonts, mono: editorFonts},
        saveSettings: applySettings,
        activity: activityLog,
        // 插件注册的命令分类器（plugins.js 域状态，端侧分类器聚合时读取）
        getPluginCommandClassifiers,
        // 行式下拉增强器：设置页弹窗（生图条目编辑器）里的 select 也要同样的浮层
        enhanceSelect: (sel: any) => settingsUI.enhanceSelect(sel),
        getPluginLoadErrors,
        refreshPlugins: () => loadPlugins(backend),
        openTermTab: (...args: any[]) => openBgTermTab(...args), openOrchestrationTab: (...args: any[]) => openOrchestrationTab(...args),
        // AI 终端桥（terminal 工具）：延迟求值——terminal-ui 工厂在本模块后段创建，
        // 创建期直接引用会 TDZ；getter 在工具调用时才读。注意 terminalHostApi 挂在
        // terminalMod 模块返回面（sessMod 转发），不在 terminalUI（那只是 dock 状态对象）——
        // 以前调错对象导致 terminal 工具一直报「当前版本不支持」。
        get terminalHost() {
            if (typeof terminalHostApi !== 'function') return null;
            try {
                return terminalHostApi();
            } catch (e) {
                return null;
            }
        },
        // 「自动化」按钮 → 定时任务应用页面标签页（虚拟标签页改造后不再是设置模态框）
        openAppPageTab: (...args: any[]) => openAppPageTab(...args),
        // 子代理详情视图：在内容区标签页打开（不遮挡面板；悬浮窗由面板自己退回覆盖层）
        openAgentTab: (...args: any[]) => openAgentTab(...args),
        // 智能体团队详情：内容区标签页（主代理 + 子代理树）
        openAgentTeamTab: (...args: any[]) => openAgentTeamTab(...args),
        // 支线对话标签页：完整会话渲染在内容区，面板继续显示主对话
        openSideChatTab: (...args: any[]) => openSideChatTab(...args),
        // G6 面板化：群聊视图挂载与群切换枢纽。aiGroupView 在本函数后段才创建，
        // 用惰性闭包取最新值；groupHub 供面板更多菜单与群聊视图切换弹层共用。
        mountGroupChatView: (spec: any, host: any) => (aiGroupView ? aiGroupView.mountPanel(spec, host) : null),
        groupHub: {
            list: () => (aiGroupRuntime ? aiGroupRuntime.groupList() : []),
            open: (groupId: any, title: any) => {
                if (host.getPanel() && host.getPanel().bridgeShowGroupView) host.getPanel().bridgeShowGroupView({groupId, title});
            },
            create: () => {
                if (aiGroupSidebar && aiGroupSidebar.openCreateDialog) aiGroupSidebar.openCreateDialog();
            },
        },
        // 视图变化 → 侧栏高亮当前打开的群
        onViewChange: (view: any, groupId: any) => {
            if (aiGroupSidebar && aiGroupSidebar.setActiveGroup) aiGroupSidebar.setActiveGroup(view === 'group' ? groupId : '');
        },
        runAppAction,
        hostAppActions: () => APP_ACTIONS,
        // AI 会话开始预指令（shell/lifecycle-hooks.js）：空会话首轮流起轮前 await 执行
        // session-start 条目；失败不阻塞起轮（ai-panel 侧另有 try/catch 双保险）。
        // onWillRun 由控制器在确有条目要跑时回调，ai-panel 用它闪阻塞期提示
        lifecycleAIStart: (ws: any, onWillRun: any) => lifecycleHooksCtl.runForAISessionStart(ws, onWillRun),
        // 9 事件通用钩子（工具级按 matchTools 过滤、阻塞型 await）：workspace 由调用方
        // 传会话归属，缺省用当前窗口工作区；main.js 只透传，执行与审批全在控制器
        lifecycleEvent: (event: any, toolName: any, ws: any) => lifecycleHooksCtl.runForEvent(
            ws || wsSvc.folder || '', event, toolName || ''),
        browserHost: {
            ensureTab: async (id: any, url: any, profileKey: any) => {
                const existed = docSvc.docs.find((d: any) => d.id === id);
                if (existed && backend.BrowserState) {
                    try {
                        const st = await backend.BrowserState(id);
                        if (st) return {id, url: st.url, title: st.title};
                    } catch (e) {}
                }
                const doc = openBrowserTab(url || 'about:blank', profileKey || '');
                // 同 open_browser_tab 宿主动作：返回前等 webview 就绪，失败原样抛出
                if (doc && doc.browserOpenPromise) await doc.browserOpenPromise;
                return {id: doc.id, url: doc.browserUrl, title: doc.name};
            },
            closeTab: async (id: any) => {
                const doc = docSvc.docs.find((d: any) => d.id === id);
                if (doc) closeDocNow(doc, false);
                return {closed: true};
            },
            applyViewport: (id: any, viewport: any) => {
                const doc = docSvc.docs.find((d: any) => d.id === id && d.browser);
                if (!doc || !doc.browserEl) return {applied: false};
                const ok = setBrowserViewport(doc, viewport);
                return {applied: ok, viewport: browserViewportLabel(doc)};
            },
        },
        flash,
        copyText,
        // AI 消息里的 svg / html 围栏按设置渲染成内联可视化卡片；其它 Markdown 视图不传该开关。
        // opts.widgets=false 供思考链调用：思考里的围栏只是 AI 推理时写的代码示例，不是要渲染的图，
        // 且可视化卡片的 mount 只针对最终回答，思考里的占位永远不会挂载，会一直卡在「正在生成可视化…」。
        renderMarkdown: (text: any, opts: any) => renderMarkdownHtml(text, {
            aiWidgets: (opts && opts.widgets === false) ? false : settings.aiInlineWidgets !== false,
        }),
        // AI 回答里的 ```mermaid 围栏占位渲染（功能验证报告 §1.3.3：原来占位无人渲染，图直接消失）
        renderMermaidBlocks,
        openExternal: openExternalUrl,
        // AI 回答正文里的 http(s) 链接用内置浏览器标签页打开（而非 target=_blank 弹裸 WebView2 窗口）。
        // 箭头函数延迟求值：openBrowserTab 在 bridgeUI 解构（约 7342 行）后才可用，直接传会 TDZ。
        openBrowserTab: (url: any) => openBrowserTab(url, ''),
        confirm: openConfirmDialog,
        nameDialog: openNameDialog,
        openSettings: (pane: any, preset: any) => {
            if (window.__aiFloatWindow && backend.OpenSettingsInMainWindow) {
                Promise.resolve(backend.OpenSettingsInMainWindow(pane || 'models'))
                    .then(() => flash('已在主窗口打开设置'))
                    .catch((e: any) => flash('打开主窗口设置失败：' + ((e && e.message) || e), true));
                return;
            }
            openSettings(pane, preset);
        },
        setDragCursor,
        openVirtualDoc: (...args: any[]) => openVirtualDoc(...args),
        commandOutput: (id: any, handlers: any) => {
            const off = () => {
                cmdOutHandlers.delete(id);
                cmdExitHandlers.delete(id);
            };
            if (!id || !handlers) return {cancel: off};
            // 流事件归属：cmd-out/cmd-exit 只投本窗口（创建竞态前的广播仍由 id 过滤兜底）
            if (backend.RegisterEventOwner) Promise.resolve(backend.RegisterEventOwner('cmd', id)).catch(() => {});
            if (handlers.onOut || handlers.onErr) {
                cmdOutHandlers.set(id, (stream: any, data: any) => {
                    if (stream === 'err') {
                        if (handlers.onErr) handlers.onErr(data);
                    } else if (handlers.onOut) {
                        handlers.onOut(data);
                    }
                });
            }
            if (handlers.onExit) {
                cmdExitHandlers.set(id, (code: any) => {
                    off();
                    handlers.onExit(code);
                });
            }
            return {cancel: off};
        },
        activityButton: els.abAi,
        toolbarButton: els.tbAi,
        // 活动栏会话图标状态点：会话列表域算好后推这里，映射到 #ab-chats 的颜色 class
        onSessionBadgeChange: applySessionBadge,
        isMock: !hasWails,
        floatWindow: !!window.__aiFloatWindow || (!hasWails && mockScenario.has('aifloat')),
        mockEmpty: mockScenario.has('aiempty'),
        getWorkspaceContext: () => {
            const caret = docSvc.file ? appActionDocCaret(docSvc.file) : {cursor: null, selection: null};
            return {
                workspaceFolder: wsSvc.folder || '',
                activeFile: docSvc.file ? {
                    path: docSvc.file.path || '',
                    name: docSvc.file.name || '',
                    mode: docSvc.file.mode || '',
                    dirty: !!docSvc.file.dirty,
                    cursor: caret.cursor,
                    selection: caret.selection ? {
                        start: caret.selection.start,
                        end: caret.selection.end,
                        chars: caret.selection.chars,
                    } : null,
                    viewport: caret.viewport || null,
                } : null,
                // 只收真文件（有 path）：浏览器 / 便签 / 计划视图等虚拟标签页单独进 openViews，
                // 不再被当成「范围外的文件」
                openFiles: docSvc.docs.filter((doc: any) => doc.path).map((doc: any) => doc.path),
                openViews: docSvc.docs.map(appTabViewOf).filter(Boolean),
            };
        },
        getGitRepo: () => {
            // 面板可能在模块求值早期自动打开：gitStateCache 尚未完成初始化时按「无仓库」处理，
            // 随后的 refreshGitStatus 会再次通知刷新。
            try {
                return {
                    available: !!gitStateCache.available,
                    root: gitStateCache.dir,
                    branch: gitStateCache.branch,
                };
            } catch (e) {
                return null;
            }
        },
        // 视图跟随根（多工作区）：面板新建会话 / 复用空会话时用它决定「这条新会话属于谁」。
        // 单工作区下是窗口工作区，面板内部会自己用 currentWorkspacePath，不会读这个。
        getViewRoot: () => viewRootMod.lastFocusedRoot || '',
        // getScopeRoot 是「没有会话上下文时」的兜底根（composer 超长粘贴落盘 / 可视化卡片
        // 另存为 / 子代理沙箱授权 / 隔离 worktree）。多工作区下 workspaceFolder 恒空，必须走
        // currentRoot()：否则这些功能报「没有打开的工作区」；有活动文件时还会退化成那个文件
        // 所在目录（可能是别的仓库）→ 直接写到错的地方。activeFile 兜底留给「连视图根都没有」。
        getScopeRoot: () => currentRoot() || (docSvc.file && docSvc.file.path ? parentDirOf(docSvc.file.path) : ''),
        // 「点别的 AI 会话 → 怎么开」的接线（方案 docs/finished-plans/multi-window-session-reuse.md）：
        // 分支决策单一来源在 ai-session-scope.decideSessionOpen（纯函数，测试锁各分支），这里只做探测与执行。
        // 复用探测快路径无感：目标工作区无存活窗口时 WindowReuseForSession 立即返回空，不等待。
        openWorkspaceFolder: async (dir: any, sessionId: any) => {
            if (!dir || window.__aiFloatWindow) return false;
            const targetKey = sessionPathKey(dir);
            // 「当前在哪」以**会话根优先**：harness 窗口没有窗口工作区（workspaceFolder 恒空），
            // 若只看它，currentKey 永远为空 ⇒ decideSessionOpen 在 `!currentKey` 处先返回 'current'，
            // 原地换手分支（switchInPlace）永远命中不了，每次都退化成全量 openFolderWorkspace
            // （独立审查 🟡）。普通窗口下会话根 == 窗口根，行为逐字不变。
            const currentRoot = currentSessionScopeRoot() || wsSvc.folder;
            const currentKey = currentRoot ? sessionPathKey(currentRoot) : '';
            let reuseHit = false;
            if (currentKey && currentKey !== targetKey && backend.WindowReuseForSession) {
                try {
                    reuseHit = !!(await backend.WindowReuseForSession(dir, sessionId || ''));
                } catch (e) {
                    // 探测失败按「没有可用窗口」处理，退化走软切换
                }
            }
            const decision = decideSessionOpen({
                dir,
                isFloat: !!window.__aiFloatWindow,
                currentKey,
                targetKey,
                reuseHit,
                canSoftSwitch: typeof backend.OpenWorkspaceForConversation === 'function',
                canNewWindow: typeof backend.OpenDirInNewWindow === 'function',
                // harness 窗口不带工作区：切到别的工作区的会话时原地换手（switchRootLight），
                // 不再弹一个新窗口（方案 §4.5 的 switchInPlace）。普通窗口保持 'new-window'。
                openMode: isMultiWorkspace() ? 'in-place' : 'new-window',
            });
            switch (decision.action) {
                case 'same':
                    return 'same';
                case 'current':
                    openFolderWorkspace(dir);
                    return 'current';
                case 'switchInPlace':
                    // 只切根 + 轻刷（不跑 lifecycle 钩子、不刷 git / 指纹）：换手要快，重活按工作区去重。
                    switchRootLight(dir);
                    return 'current';
                case 'reused':
                    logFrontend('info', '跨窗口会话复用：目标工作区已开在别的存活窗口，已投递');
                    return 'reused';
                case 'window':
                    logFrontend('info', '跨窗口会话：软切换另开窗口（复用探测' + (currentKey && backend.WindowReuseForSession ? '未命中' : '未执行') + '）：' + dir);
                    saveSessionNow();
                    if (backend.OpenWorkspaceForConversation) {
                        Promise.resolve(backend.OpenWorkspaceForConversation(dir, sessionId || ''))
                            .catch((e: any) => flash('打开新窗口失败：' + ((e && e.message) || e), true));
                    } else if (backend.OpenDirInNewWindow) {
                        Promise.resolve(backend.OpenDirInNewWindow(dir))
                            .catch((e: any) => flash('打开新窗口失败：' + ((e && e.message) || e), true));
                    }
                    return 'window';
                default:
                    return false;
            }
        },
        // 会话列表工作区分组头「⋯」的工作区管理菜单：复用宿主已有的工作区能力，
        // 面板只负责组装菜单与转发动作（见 ai-session-list.js 的 buildWorkspaceMenuItems）。
        workspaceMenu: {
            reveal: (path: any) => {
                Promise.resolve(backend.ShowInFolder(path))
                    .catch((e: any) => flash('打开文件夹位置失败：' + e, true));
            },
            openNewWindow: (path: any) => {
                Promise.resolve(backend.OpenDirInNewWindow
                    ? backend.OpenDirInNewWindow(path)
                    : backend.OpenInNewWindows([path]))
                    .then(() => flash('已在新窗口打开：' + (baseNameOf(path) || path)))
                    .catch((e: any) => flash('打开新窗口失败：' + e, true));
            },
            openFolder: () => openFolderDialog(),
            openFolderSmart: (path: any) => openFolderSmart(path),
            // 「切换到此工作区」：多工作区下把视图（树 / 面包屑 / git / 便签）切到该仓库，
            // 不新建会话、不开新窗口。单工作区下没有这个菜单项（那里换工作区＝开窗口）。
            switchToWorkspace: (path: any) => {
                if (!isMultiWorkspace()) {
                    openFolderWorkspace(path);
                    return;
                }
                workspaceHiddenCtl.revealOnOpen(path);
                applyViewRoot(path);
                // 面板会话跟着切到该工作区；没有会话时只提示，不擅自新建。
                let switched = false;
                try {
                    if (host.getPanel() && typeof host.getPanel().bridgeSwitchToWorkspaceSession === 'function') {
                        switched = !!host.getPanel().bridgeSwitchToWorkspaceSession(path);
                    }
                } catch (e) { /* 切会话失败不影响视图已切换 */ }
                flash('已切换到：' + (baseNameOf(path) || path) + (switched ? '' : '（该工作区还没有会话）'));
            },
            closeFolder: () => closeFolder(),
            // 「关闭此工作区」= 隐藏该工作区及其会话（实现在 workspace-hidden-ctl.js）
            closeWorkspace: (p: any) => workspaceHiddenCtl.close(p),
            unhideWorkspace: (p: any) => workspaceHiddenCtl.unhide(p),
            baseName: (path: any) => baseNameOf(path),
            recent: () => readRecentOpen().filter((entry: any) => entry && entry.isDir && entry.path),
        },
        getSelection: () => {
            const text = selectedText();
            if (!docSvc.file || !text) return null;
            const caret = appActionDocCaret(docSvc.file);
            return {
                path: docSvc.file.path || '',
                name: docSvc.file.name || '选中内容',
                text,
                selection: caret.selection,
            };
        },
        pickFiles: () => backend.OpenFilesDialog(),
        showContextMenu: (items: any, x: any, y: any, options: any) => {
            if (ctxMenu) ctxMenu.open(items, x, y, Object.assign({ignoreScrollWithin: '#ai-panel'}, options));
        },
        openPath: (path: any) => {
            if (window.__aiFloatWindow && backend.OpenInNewWindows) {
                Promise.resolve(backend.OpenInNewWindows([path])).catch((e: any) => flash('打开失败：' + ((e && e.message) || e), true));
                return;
            }
            openPath(path);
        },
        isFileDirty: (path: any) => {
            const doc = findDocByPath(path);
            return !!(doc && doc.dirty);
        },
        onFileChanged: (path: any) => handleAIWorkspaceFileChanged(path),
        collapseSidebar: () => {
            if (!settings.showSidebar) return;
            settings.showSidebar = false;
            applySettings();
        },
        onLayout: () => {
            updateAiWidthWidget();
            if (docSvc.editor && docSvc.editor.resize) {
                try { docSvc.editor.resize(); } catch (e) {}
            }
            // terminalUI 在模块尾部声明：面板按上次状态自动打开时本回调可能先于其初始化
            // 执行（TDZ），一并用 try/catch 兜底，避免中断整个模块求值。
            try {
                if (terminalUI.open) fitActiveTerm();
            } catch (e) {}
        },
        // 会话回合开始 / 结束：驱动「AI 工作时自动收起编辑区」（默认关，见 settings.aiAutoCollapseEditor）
        onTurnStateChange: (running: any, sessionId: any, isCurrent: any) => applyAutoCollapse(running, sessionId, isCurrent),
    };
    return deps;
}
