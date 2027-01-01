// 分派中转、嵌套投影和共用格式化器。每个工具的契约由入口和这些被调用函数共同组成。
// 结果只用于测试；动态插件不在内置目录，外部响应只校验宿主选择的字段。
import {project,helper} from './return-projection.ts';
import {AI_TOOL_DEFS} from '../../../src/ai/tools/ai-tool-defs.ts';
import {APP_ACTION_SPECS} from '../../../src/ai/core/app-action-catalog.ts';

const delegates = new Map<string,string[]>();
function via(names:string,file:string,fns:string) {
    for(const name of names.split(' ')) {
        const items=delegates.get(name)||[];
        for(const fn of fns.split(' ')) items.push(file+'#'+fn);
        delegates.set(name,items);
    }
}
const agent='ai/agent/ai-subagents', inbox='ai/agent/ai-agent-notices', query='ai/session/ai-session-queries';
const insight='ai/session/ai-session-insight', ctx='shell/actions/app-action-context';
via('list_dir read_file code_outline read_image read_video search_text glob consult_advisor ocr transcribe_audio','ai/chat/ai-tool-failure-guard','toolErrorText');
via('read_file code_outline','ai/tools/ai-path-hints','missingFileHint');
via('propose_patch','ai/tools/ai-patch-exec','execute patchResultText');
via('worktree_manage','ai/tools/ai-worktree','manageTool manageList manageStat manageConflictDetail manageCreate manageExport exportSnapshot manageDiscard formatWorktreeList');
via('agent_send',agent,'sendToSubAgent');
via('agent_tree',agent,'agentTreeOf');
via('agent_tree','ai/group/ai-team-model','agentTreeText agentTreeLine teamAgentStats');
via('agent_stop',agent,'stopSubAgentByInput');
via('agent_compact',agent,'compactSubAgentByInput');
via('wait_agent',agent,'waitForInbox');
via('session_list',inbox,'sessionListText sessionStateOf');
via('session_send',inbox,'sendToSessions deliverToSessions');
via('session_search','ai/session/ai-session-tools','formatSessionSearchResult');
via('session_read','ai/session/ai-session-tools','sessionLogDigest');
via('session_history','ai/session/ai-session-history','runSessionHistoryQuery sessionHistoryMessageText');
via('ask_user',agent,'runSubAskQuestion');
via('ask_user','ai/approval/ai-user-questions','ask resultText');
via('ask_user_async','ai/approval/ai-user-questions','askAsync cancelAsync asyncAcceptedText asyncDeliveredText');
via('submit_goal_completion','ai/turn/ai-continuous-goal-host','submit');
via('consult_advisor','ai/tools/ai-advisor-runtime','consult dispatch settle');
via('list_dir','ai/tools/ai-file-tools','renderDirTreeText');
via('read_file','ai/tools/ai-file-tools','readWindowOf longLineWindow');
via('web_search web_fetch ocr translate_text text_to_speech transcribe_audio','ai/tools/bundles/external-service-bundle','runCapability externalToolText');
via('write_file edit_file code_outline','ai/tools/ai-write-exec','applyWorkspaceWrite');
via('delete_path','ai/tools/ai-delete-exec','applyDelete');
via('code_outline','core/file-outline','formatOutlineText');
via('search_text','ai/tools/ai-search-advanced','formatSearchAnswer hitGroups budgetGroups pagingNote');
via('web_fetch','ai/panel/pure-format','formatWebFetchOutput');
via('web_search','ai/panel/pure-format','formatWebSearchOutput');
via('stop_timer','ai/panel/pure-metrics','timerMarksText');
via('schedule_create schedule_toggle schedule_list','ai/core/ai-constants','describeAISchedule');
via('generate_video generate_image','ai/gen/ai-gen-tool','runGenerateTool');
via('check_gen','ai/gen/ai-gen-tool','checkGen');
via('browser_batch','ai/tools/browser-batch','run');
via('browser_snapshot browser_batch','ai/tools/browser-runtime','snapshot');
via('browser_snapshot','ai/tools/ai-browser-host','browserSnapshotText');
via('hidden_browser_read','ai/tools/ai-browser-tools','formatHiddenRead');
via('terminal','ai/tools/ai-terminal-tools','formatTerminalList formatTerminalRead');
via('get_state',query,'listSessionsBrief listWorkspaces');
via('get_state get_editor open_file activate_tab close_tab reopen_closed_tab set_view',ctx,'appActionDocInfo');
via('get_editor',ctx,'appActionDocCaret');
via('get_state split_open split_editor move_tab_to_group focus_editor_group merge_editor_groups','editor/editor-groups','groupSnapshot');
via('get_state split_open split_editor move_tab_to_group focus_editor_group merge_editor_groups','editor/engine/editor-util','docInfoOf');
via('split_open split_editor','editor/editor-groups','splitDocToGroup');
via('move_tab_to_group','editor/editor-groups','moveDocToGroup');
via('merge_editor_groups','editor/editor-groups','mergeEditorGroup');
via('get_ai',query,'getState sessionModelRef');
via('get_session_stats',insight,'sessionStatsText countChars countRoles headLine contextLine modelLine messageLine compressLine usageLine sizeLine agentLine hintLine identityLine');
via('get_usage_stats',insight,'usageStatsText');
via('compact_session',insight,'requestCompactAction');
via('get_health','ai/session/ai-health-report','healthText');
via('get_permissions','ai/security/ai-permissions-report','permissionsText');
via('get_patch patch_set_root patch_repreview','editor/patch-view','patchViewSnapshot');
via('patch_set_root','editor/patch-view','setPatchTargetRoot');
via('patch_repreview','editor/patch-view','repreviewPatchView');
via('list_light_windows get_light_window open_light_window focus_light_window switch_light_window_file close_light_window','ai/tools/ai-light-windows','run parseWindow list');
via('get_account_groups','ai/config/ai-account-group-bridge','list');
via('create_account_group','ai/config/ai-account-group-bridge','create');
via('dissolve_account_group','ai/config/ai-account-group-bridge','dissolve');
via('ai_new_session','ai/session/ai-session-create-command','createSessionCommand modelSummary');
via('ai_switch_session','ai/session/ai-session-commands','switchTo');
via('ai_rename_session','ai/session/ai-session-commands','rename');
via('ai_set_session_group','ai/session/ai-session-commands','setGroup');
via('get_agents',ctx,'appActionAgentSnapshot');
via('get_groups',ctx,'appActionGroupBrief');
via('get_memo',ctx,'memoListResultOf');
via('get_external_tools','ai/tools/ai-mcp-config','mcpConfigView');
via('get_external_tools sync_preset_catalog','ai/tools/ai-mcp-config','publicToolSettingsView');
via('get_lifecycle_hooks','shell/lifecycle-hooks','listForAI');
via('add_lifecycle_hook','shell/lifecycle-hooks','addLifecycleHook');
via('update_lifecycle_hook','shell/lifecycle-hooks','updateLifecycleHook');
via('remove_lifecycle_hook','shell/lifecycle-hooks','removeLifecycleHook');
via('request_bridge_mailbox','ai/approval/action-requests','runRequestBridgeMailbox');
via('request_desktop_control','ai/approval/action-requests','runRequestDesktopControl');
via('db_list_connections db_save_connection','db/views/db-app-actions','connectionSummary');
via('click',ctx,'appActionDescribeNode');
for(const verb of ['list','add','remove','clear','goto']) {
    via(verb+'_bookmark'+(['list','clear'].includes(verb)?'s':''),'editor/bookmarks/bookmark-actions',verb+(['list','clear'].includes(verb)?'Bookmarks':'Bookmark'));
}

via('read_image browser_screenshot screenshot get_memo','ai/core/ai-constants','aiNormalizeImage');
via('read_video','ai/core/ai-constants','aiNormalizeVideo');
via('read_image read_video browser_screenshot screenshot get_memo','ai/security/ai-app-message','normalizeAppMessage');
via('get_settings_tree','settings/runtime/settings-tree','settingsRowSnapshot');
via('get_terminal',ctx,'appActionTermTail');
via('open_memo_panel','bridge/memo/bridge-memo-view','memoApi.open');
via('list_bookmarks','editor/bookmarks/bookmark-list','bookmarkOverview formatBookmarkListText');
via('get_memo','bridge/memo/memo-model','formatMemoForAIStructured');
via('get_memo','bridge/memo/bridge-memo-view','memoApi.list');
for(const op of ['add','update','remove']) via(op+'_memo','bridge/memo/bridge-memo-view','memoApi.'+op+' countsText');

const aliases: Record<string,string> = {get_external_tools:'get_mcp_servers',set_external_source:'set_mcp_server',delete_external_source:'delete_mcp_server'};
export function returnContracts() {
    const entries:Record<string,string> = {};
    const formatters:Record<string,string> = {};
    for(const name of [...Object.values(AI_TOOL_DEFS).map(def=>def.name),...APP_ACTION_SPECS.map(spec=>spec.name)]) {
        const direct=project(aliases[name]||name);
        const extra=delegates.get(name)||[];
        if(!direct && !extra.length) throw new Error('缺少返回契约 '+name);
        entries[name]=[direct,...extra.map(item=>'→'+item)].filter(Boolean).join(' ');
        for(const item of extra) {
            const [file,fn]=item.split('#');
            formatters[item]??=helper(file,fn);
            if(!formatters[item]) throw new Error('未提取返回值 '+item);
        }
    }
    for(const name of delegates.keys()) if(!Object.hasOwn(entries,name)) throw new Error('已退役的返回契约 '+name);
    return {entries,formatters};
}
