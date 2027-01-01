// dev/mock-backend.ts：vite dev 浏览器调试用的 mock 后端（动态 import，不进生产包）。
// 模拟 Wails 桥（window.go.main.App）、窗口运行时（mockRt）与全部后端接口；
// mock 场景由 URL 参数驱动（?jsonl ?csv ?text ?image ?large ?invalid ?multi ?empty ?gbk ?ai* …）。
// 由 main.js 在 !hasWails 时动态加载；生产环境永不触碰本模块。
import {MOCK_DB_CONNECTIONS_KEY, MOCK_SAVE_KEY} from '../core/storage-keys.ts';
// 三点 wipeguard 绑定（WatchWipeguardRoot / UnwatchWipeguardRoot / WorkspaceMarkOpened）
// 要用它；此前这行 import 被误嵌进上面的 Go 示例模板字符串，运行时恒抛 ReferenceError。
import {legacyPathKey} from '../core/path-key.ts';
import {pathWithin} from '../ai/agent/agent-capabilities.ts';

import {peerPreview} from './peerchat/preview.ts';
import {mockSessionHistory, replayMockSession} from './session/history.ts';
import type {Send as PeerCommand} from '../types/peerchat/protocol.ts';
const mockPeer = peerPreview(id=>{
    if (window.runtime?.EventsOn) mockRt.EventsEmit('peerchat:changed',id);
    else window.dispatchEvent(new CustomEvent('peerchat:preview',{detail:id}));
});

import type {WorkspaceProfile, WorkspaceProfileDraft, WorkspaceReference} from '../core/workspace/workspace-profile-path.ts';
const mockWorkspaceProfiles = new Map<string, WorkspaceProfile>();

const mockScenario = new URLSearchParams(location.search);

// dev mock 的 id 自增器：AICommandStart / AIScheduleCreate 用。此前 JS 里直接调用
// nextMockBgSeq() / nextMockSchedSeq() 但从未定义，dev 下会 ReferenceError（TS 迁移暴露）。
let mockBgSeq = 0;
let mockSchedSeq = 0;
const nextMockBgSeq = () => ++mockBgSeq;
const nextMockSchedSeq = () => ++mockSchedSeq;

const sampleJson = `{
  "name": "时空纪元",
  "version": "1.0.0",
  "enabled": true,
  "count": 42,
  "nothing": null,
  "tags": ["模组", "网易", "JSON"],
  "author": {"name": "CandySweet", "role": "owner"},
  "items": [{"id": "spacetime:cable", "count": 64}, {"id": "spacetime:machine", "count": 1}]
}`;

const sampleYaml = `name: 时空纪元
version: 1.0.0
enabled: true
tags:
  - 模组
  - 网易
author:
  name: CandySweet
  role: owner
`;

const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<mod name="时空纪元" version="1.0.0">
  <items>
    <item id="spacetime:cable" count="64"/>
    <item id="spacetime:machine" count="1"/>
  </items>
</mod>
`;

const sampleCsv = `id,name,count
spacetime:cable,线缆,64
spacetime:machine,机器,1
`;

const sampleText = `# 时空纪元 开发笔记

- 电缆：每格每日 4 件
- 机器：2.10+ 运行时配方
`;

// 写作模式主场景是纯文本（默认落在 text 视图），mock 里单独给一个 .txt
const sampleNovelTxt = `第一章 山雨欲来

少年推开柴门，山风扑面而来。

他望着远处的群山，忽然想起师父说过的话。

第二章 夜行

月色如水，照在青石板上。
`;

const sampleToml = `title = "时空纪元"
version = "1.0.0"
enabled = true

[server]
host = "127.0.0.1"
port = 8080
tags = ["模组", "网易"]

[limits]
maxPlayers = 16
`;
const sampleIni = `; 示例配置
[general]
name=时空纪元
version=1.0.0
enabled=true

[server]
host=127.0.0.1
port=8080
`;
const sampleJsonl = `{"id":"spacetime:cable","name":"线缆","count":64,"tags":["物流","能源"]}
{"id":"spacetime:machine","name":"机器","count":1,"meta":{"tier":2,"multiblock":true}}
{"id":"spacetime:tank","name":"储罐","count":4,"meta":{"tier":1,"capacity":8000}}
`;

const sampleGoMod = `module candysweet.example/datalens-samples

go 1.22

require (
\tgithub.com/pkg/errors v0.9.1
\tgolang.org/x/text v0.14.0
)

require github.com/google/uuid v1.6.0 // indirect

replace golang.org/x/text => "golang.org/x/text" v0.13.0

exclude github.com/pkg/errors v0.8.1
`;

const sampleGoSum = `github.com/google/uuid v1.6.0 h1:GHsaKmPqE5XjG0dJXuXY9X2cQ8vY0McZn2PQ3XW9sL4=
github.com/google/uuid v1.6.0/go.mod h1:UHvbB7d8MzUiGb3ZPQTb5s68v2mMB6dWX0OcdSFvnlM=
github.com/pkg/errors v0.9.1 h1:FEBLx1zS214owpjy7qsBeixbURkuhQAwrK5UwLGTqv4=
github.com/pkg/errors v0.9.1/go.mod h1:bwawxfHBFNV+G2So6ik+0qS4yXaDcB7MSkZKcHbnS8k=
`;

const samplePy = `#!/usr/bin/env python3
"""CaDt-DataLens Python 示例。"""

from pathlib import Path


def merge_blocks(left: int, right: int) -> int:
    return left * 60 + right


def summarize(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    lines = text.splitlines()
    return {
        "name": path.stem,
        "lines": len(lines),
        "chars": len(text),
        "preview": lines[:3],
    }


if __name__ == "__main__":
    print(merge_blocks(3, 7))
    print(summarize(Path(__file__)))
    sum(1, 2)
`;

const sampleAgentsMd = [
    '# 星轨工坊 (Starrail Workshop)',
    '',
    '## 0. 你手上只有这一个仓库',
    '',
    '- 先读 README',
    '',
    '## 1. 必读（按任务挑，但前两行必读）',
    '',
    '```bash',
    '# 这是代码块里的注释，不应出现在结构里',
    'git status',
    '```',
    '',
    '### 1.1 子标题',
    '',
    '## 2. 硬规则（违反即返工）',
    '',
    '## 3. 常见任务从哪进',
    '',
    '## 4. 提交前必须过',
    '',
    '## 5. 分支、提交、协作',
    '',
    '## 6. 当前状态（截至 2026-10-26，改之前先知道）',
].join('\n');

const sampleHtml = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>CaDt-DataLens</title>
  <link rel="icon" href="/favicon.svg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
</head>
<body>
  <div id="app"></div>
  <script type="module" src="/src/main.js"></script>
</body>
</html>
`;

const sampleJs = `import {readFileSync} from 'node:fs';

export class MachineBase {
  static LIMIT = 3;
  #secret = 1;

  constructor(system, dimension) {
    this.system = system;
  }

  get(key, defaultValue = null) {
    return this.system.get(key, defaultValue);
  }

  async load() {
    const parse = (text) => JSON.parse(text);
    return parse('{}');
  }
}

export function beGet(data, key, defaultVal = null) {
  return data.get(key, defaultVal);
}

const formatText = (value) => String(value);
export const LEVEL_COMP_CACHE = new Map();
`;

const sampleGo = `package main

import (
	"strings"
\t"testing"
\t"time"
)

type MachineBase struct {
    ID string
    Name string
}

type Handler interface {
    Handle(key string) error
}

func (m *MachineBase) Get(key string) string {
    return m.ID
}

func beGet(data map[string]string) string {
    return data["x"]
}

func findGitBash() string {
    return "Git Bash"
}

func TestToolchainPriority(t *testing.T) {
    shell, exe := "Git Bash", "bash.exe"
    args := []string{"echo", "hi"}
    switch {
    case findGitBash() != "":
        if shell != "Git Bash" || !strings.Contains(strings.ToLower(exe), "bash") {
            t.Fatalf("应优先 Git Bash, 实际 %s (%s)", shell, exe)
        }
        if len(args) < 3 || args[len(args)-1] != "echo hi" {
            t.Fatalf("应优先 echo hi, 实际 %s (%d)", args, len(args))
        }
        time.Sleep(0)
    }
}

const LEVEL_CACHE = "x"
`;

const sampleMachinePy = `#!/usr/bin/env python3
"""机器结构示例。"""
STALE_CLOCK_KEYS = {"a", "b"}
_LEVEL_COMP_CACHE = {}

class MachineBase(object):
    """机器基类。"""
    LIMIT = 3

    def __init__(self, system, dimension, pos, block):
        self.system = system

    @staticmethod
    def fix_stale_clock(data, now):
        return data

    def data(self):
        return {"x": 1}

def be_get(data, key, default=None):
    return data.get(key, default)

async def fetch(url: str) -> dict:
    return {}
`;

const mockDir = 'mock://samples/';

// AI 计时器 mock 的内存注册表（仅 dev 浏览器场景）
const mockTimerStore = new Map();
function mockTimerList() {
    return [...mockTimerStore.values()].map((info) => ({
        id: info.id, mode: info.mode, label: info.label, startMs: info.startMs, endMs: info.endMs,
    }));
}
const mockHex = '00000000  89 50 4e 47 0d 0a 1a 0a  00 00 00 0d 49 48 44 52  |.PNG........IHDR|';
const mockImageDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAUAAAAC0CAIAAABqhmJGAAAFjUlEQVR42u3dS0jU+wLA8d84MyTOpmUGRZALD4ExdKiF0CJ6bjwJQQWRVJyKmlUrF+VkT6KzyejdQiuTooVBYkJUKwOppANigtCDCFq0qLB8ztzFXOaGo3O4J7r3lJ/Paob/7zH68zv/mZWR3/7IhqJ6zy6a7lJpPFp87vDYxHSXknv67Gtf+37jviUB+GEJGAQMCBgQMAgYEDAgYEDAIGBAwICAQcCAgAEBAwIGAQMCBgQMCBgEDAgYEDAIGBAwIGBAwCBgQMCAgAEBg4ABAQMCBgEDAgYEDAgYBAwIGBAwCBgQMCBgQMAgYEDAgIABAcPPJPYjvuhffv/z+y2e3NP3f/mh7PtP2Lf/UpU7MCBg4Kf8CJ032PKrI+TbVdQ9dgcGBAwIGAQMCBgQMCBgEDAgYEDAIGBAwICAAQGDgAEBAwIGBAwCBgQMCBgEDAgYEDAgYBAwIGBAwMAP/s/NvoeVK1euXr36y5cvw8PDFy9efP/+feGY1tbWwcHBbDYbi8Xu3bv38OHDEML69evb29v/ctgkhbNyWlpa6urqHAcC/i9UVVVVV1fv379/dHQ0mUymUqnGxsbCYePj4+l0OoQwa9as+vr6kZGRR48e1dbWTkpxymGTliqcBQL+m2pqatra2kZHR0MIvb29S5cujUajc+fO3blzZyKRuH///p07d74ePzIycvXq1W3bts2fP7+0tPTAgQOHDx8uXDY/7M2bN18vtXHjxtys5ubm6bbISSQSO3bsmD17diwWu3LlyuDgYO4ufffu3crKykQicfPmzZ6ennXr1q1YsSKbzba2tj579syB+g48s8ybN+/Fixf5pxcuXJiYmFi7du3169cbGhpqamoKp7x69aq8vPzGjRvDw8NT1vv1sElL5WcV3yKEsHXr1s7OzkOHDjU1Ne3atevf776x2KdPn9Lp9MmTJ7dv3x5C2LBhQ0NDw6lTp5YvX+403YFn3vtZyRTvaNeuXauurl6yZElZWVnh1Wg0Oj4+nn+6efPmysrKjo6Onp6ewmHTLVV8ixDC4sWL58yZk3tcWlpaUlKSyWQikciDBw9CCO/evctNfPr0aSqV6urqOn36tNN0B55x3r59u2DBgtzjSCSSSqVCCPv27QshdHZ2ZjKZwikVFRWvX7/OP21ra0un05PqzQ+bbqniW+T6P3LkSDqdPnjw4Llz53LDxsfHh4aGcgOy2WwI4cyZMx0dHWvWrNm7d6/TFPCM09XVtWnTpng8HkKorq7OPVi4cGF3d3c8Hs89nfTVdMuWLbdv384FH4lEplw2P6xwqdysIlvkPH/+fNmyZSGEZDJZW1v7dbR5ZWVljY2NAwMDTU1NyWTSafoIPeN0d3eXl5efOHHi48ePHz58uHz5cq7qo0ePvnz5cmhoKB6Pj42NxWKxxsbGbDYbjUbb29v7+vpCCP39/fX19cePH//PL7dgWOFSuVlTbpH/Rj0wMNDc3Lx79+5Vq1ZlMpnz589P+eI/f/785MmTY8eOlZSU3Lp1y2nOBJHf/sgWH9F7dtF0l0rj0eJzh8cmpruU3NP3t/fNzx1s+dUR8u0q6h7nHvRfqvrf/z1/S0c+QoPvwICAAQGDgAEBAwIGBAwCBgQMCBgEDAgYEDAgYBAwIGBAwICAQcCAgAEBg4ABAQMCBgQMAgYEDAgYEDAIGBAwIGAQMCBgQMCAgOEnFPuhX31F3WNHiDswIGDAR+i/1H+pqviA4bGJ6S4l9/QVn9t7dtF0l0rjUfvO5H3dgQEBAwIGAQMCBgQMAgYEDAgYEDAIGBAwIGAQMCBgQMCAgEHAgIABAQMCBgEDAgYEDAIGBAwIGBAwCBgQMCBgQMAgYEDAgIBBwICAAQEDAgYBAwIGBAwIGAQMCBgQMAgYEDDwXf0LSiE2qQDYwMoAAAAASUVORK5CYII=';
const mockFiles: any = {
    yaml: {name: 'sample.yaml', content: sampleYaml},
    xml: {name: 'sample.xml', content: sampleXml},
    svg: {name: 'diagram.svg', content: '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="120"><rect width="240" height="120" rx="10" fill="#4f8cff"/><circle cx="52" cy="60" r="26" fill="#ffb648"/><text x="96" y="68" fill="#fff" font-family="sans-serif" font-size="20">SVG OK</text></svg>'},
    csv: {name: 'sample.csv', content: sampleCsv},
    text: {name: 'notes.md', content: sampleText},
    txt: {name: 'novel.txt', content: sampleNovelTxt},
    json: {name: 'sample.json', content: sampleJson},
    jsonl: {name: 'sample.jsonl', content: sampleJsonl},
    toml: {name: 'sample.toml', content: sampleToml},
    ini: {name: 'sample.ini', content: sampleIni},
    gomod: {name: 'go.mod', content: sampleGoMod},
    gosum: {name: 'go.sum', content: sampleGoSum},
    bak: {name: 'sample.bak', content: sampleJson},
    py: {name: 'sample.py', content: samplePy},
    md: {name: 'AGENTS.md', content: sampleAgentsMd},
    html: {name: 'index.html', content: sampleHtml},
    js: {name: 'app.js', content: sampleJs},
    go: {name: 'server.go', content: sampleGo},
    machine: {name: 'machine.py', content: sampleMachinePy},
    brokensvg: {name: 'broken.svg', content: '{ not a svg {'},
    aiMemory: {name: 'MEMORY.md', content: '# 记忆索引\n\n- 用户偏好：回答尽量简洁，先给结论（user-preferences.md）\n- 项目事实：这是一个用于演示 AI 面板的 mock 工作区。\n'},
    aiPreferences: {name: 'user-preferences.md', content: '# 用户偏好\n\n- 喜欢简洁表格，先结论后细节。\n'},
    aiSkill: {name: 'SKILL.md', content: '---\nname: demo-skill\ndescription: 演示技能：回答先给结论\n---\n\n# Demo Skill\n\n回答时先给结论，再列要点。\n'},
    workspaceSkill: {name: 'workspace-skill.md', content: '---\nname: workspace-skill\ndescription: 工作区技能：回答附示例\n---\n\n# Workspace Skill\n\n回答时附一个最小示例。\n'},
    workspaceAgentsSkill: {name: 'workspace-agents-skill.md', content: '---\nname: workspace-agents-skill\ndescription: 工作区通用技能：来自 <工作区>/.agents/skills\n---\n\n# Workspace Agents Skill\n\n来自工作区通用目录的示例技能。\n'},
    userAgentsSkill: {name: 'agents-skill.md', content: '---\nname: agents-skill\ndescription: 用户通用技能：来自 ~/.agents/skills\n---\n\n# User Agents Skill\n\n来自用户主目录通用技能目录的示例技能。\n'},
};
const mockTree: Record<string, any[]> = {
    'mock://samples': [
        {name: 'cache', path: 'mock://samples/cache', isDir: true},
        {name: 'config', path: 'mock://samples/config', isDir: true},
        {name: 'images', path: 'mock://samples/images', isDir: true},
        {name: 'empty-dir', path: 'mock://samples/empty-dir', isDir: true},
        {name: 'AGENTS.md', path: 'mock://samples/AGENTS.md', isDir: false},
        {name: 'notes.md', path: 'mock://samples/notes.md', isDir: false},
        {name: 'index.html', path: 'mock://samples/index.html', isDir: false},
        {name: 'app.js', path: 'mock://samples/app.js', isDir: false},
        {name: 'server.go', path: 'mock://samples/server.go', isDir: false},
        {name: 'machine.py', path: 'mock://samples/machine.py', isDir: false},
        {name: 'sample.csv', path: 'mock://samples/sample.csv', isDir: false},
        {name: 'sample.json', path: 'mock://samples/sample.json', isDir: false},
        {name: 'diagram.svg', path: 'mock://samples/diagram.svg', isDir: false},
        {name: 'broken.svg', path: 'mock://samples/broken.svg', isDir: false},
        {name: 'sample.jsonl', path: 'mock://samples/sample.jsonl', isDir: false},
        {name: 'sample.py', path: 'mock://samples/sample.py', isDir: false},
        {name: 'sample.ini', path: 'mock://samples/sample.ini', isDir: false},
        {name: 'sample.png', path: 'mock://samples/sample.png', isDir: false},
        {name: 'sample.xml', path: 'mock://samples/sample.xml', isDir: false},
        {name: 'sample.yaml', path: 'mock://samples/sample.yaml', isDir: false},
        {name: 'secrets.bin', path: 'mock://samples/secrets.bin', isDir: false},
    ],
    'mock://samples/empty-dir': [],
    'mock://samples/cache': [
        {name: 'data-001.bin', path: 'mock://samples/cache/data-001.bin', isDir: false},
        {name: 'data-002.bin', path: 'mock://samples/cache/data-002.bin', isDir: false},
    ],
    'mock://samples/config': [
        {name: 'deep_well.json', path: 'mock://samples/config/deep_well.json', isDir: false},
        {name: 'nested.yaml', path: 'mock://samples/config/nested.yaml', isDir: false},
        {name: 'readme.txt', path: 'mock://samples/config/readme.txt', isDir: false},
    ],
    'mock://samples/images': [
        {name: 'logo.png', path: 'mock://samples/images/logo.png', isDir: false},
        {name: 'preview.jpg', path: 'mock://samples/images/preview.jpg', isDir: false},
    ],
    'mock://samples/.cadt': [
        {name: 'memory', path: 'mock://samples/.cadt/memory', isDir: true},
        {name: 'skills', path: 'mock://samples/.cadt/skills', isDir: true},
    ],
    'mock://samples/.cadt/memory': [
        {name: 'MEMORY.md', path: 'mock://samples/.cadt/memory/MEMORY.md', isDir: false},
        {name: 'user-preferences.md', path: 'mock://samples/.cadt/memory/user-preferences.md', isDir: false},
    ],
    'mock://samples/.cadt/skills': [
        {name: 'demo-skill', path: 'mock://samples/.cadt/skills/demo-skill', isDir: true},
        {name: 'workspace-skill.md', path: 'mock://samples/.cadt/skills/workspace-skill.md', isDir: false},
    ],
    'mock://samples/.cadt/skills/demo-skill': [
        {name: 'SKILL.md', path: 'mock://samples/.cadt/skills/demo-skill/SKILL.md', isDir: false},
    ],
    'mock://samples/.agents/skills': [
        {name: 'demo-skill', path: 'mock://samples/.agents/skills/demo-skill', isDir: true},
        {name: 'workspace-agents-skill.md', path: 'mock://samples/.agents/skills/workspace-agents-skill.md', isDir: false},
    ],
    'mock://samples/.agents/skills/demo-skill': [
        {name: 'SKILL.md', path: 'mock://samples/.agents/skills/demo-skill/SKILL.md', isDir: false},
    ],
    'mock://home/.agents/skills': [
        {name: 'demo-skill', path: 'mock://home/.agents/skills/demo-skill', isDir: true},
        {name: 'agents-skill.md', path: 'mock://home/.agents/skills/agents-skill.md', isDir: false},
    ],
    'mock://home/.agents/skills/demo-skill': [
        {name: 'SKILL.md', path: 'mock://home/.agents/skills/demo-skill/SKILL.md', isDir: false},
    ],
    'mock://appdata/CandySweet/CaDt-DataLens': [
        {name: 'ai-memory', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-memory', isDir: true},
        {name: 'ai-skills', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-skills', isDir: true},
    ],
    'mock://appdata/CandySweet/CaDt-DataLens/ai-memory': [
        {name: 'MEMORY.md', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-memory/MEMORY.md', isDir: false},
        {name: 'user-preferences.md', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-memory/user-preferences.md', isDir: false},
    ],
    'mock://appdata/CandySweet/CaDt-DataLens/ai-skills': [
        {name: 'demo-skill', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-skills/demo-skill', isDir: true},
    ],
    'mock://appdata/CandySweet/CaDt-DataLens/ai-skills/demo-skill': [
        {name: 'SKILL.md', path: 'mock://appdata/CandySweet/CaDt-DataLens/ai-skills/demo-skill/SKILL.md', isDir: false},
    ],
};

function mockFindEntry(path: any) {
    for (const entries of Object.values(mockTree)) {
        const index = entries.findIndex((entry) => entry.path === path);
        if (index >= 0) return {entries, index, entry: entries[index]};
    }
    return null;
}

function mockPasteNode(entry: any, destDir: any, name: any) {
    const target = destDir + '/' + name;
    mockTree[destDir].push({name, path: target, isDir: !!entry.isDir});
    if (entry.isDir) {
        mockTree[target] = [];
        for (const child of (mockTree[entry.path] || []).slice()) {
            mockPasteNode(child, target, child.name);
        }
    } else if (window.__mockCreated && window.__mockCreated[entry.path]) {
        window.__mockCreated[target] = true;
    }
    return target;
}

function mockDropPath(path: any) {
    const found = mockFindEntry(path);
    if (found) found.entries.splice(found.index, 1);
    for (const key of Object.keys(mockTree)) {
        if (key === path || key.startsWith(path + '/')) delete mockTree[key];
    }
    if (window.__mockCreated) {
        for (const key of Object.keys(window.__mockCreated)) {
            if (key === path || key.startsWith(path + '/')) {
                delete window.__mockCreated[key];
            }
        }
    }
}

const mockAISessions = new Map();
const mockAISessionImages = new Map();
// AI 群聊（ai-groups）：meta + 共享日志 + 各成员私有日志，纯内存
const mockAIGroups = new Map();
function mockAIGroupEnsure(id: any) {
    const key = String(id);
    let item = mockAIGroups.get(key);
    if (!item) {
        item = {meta: '{}', log: '', priv: {}};
        mockAIGroups.set(key, item);
    }
    return item;
}
// P5 独立设置 DEV 探针：window.__mockAIConfigText 可预置初始文本（重开/刷新复现），
// window.__mockAIConfigWriteFail = true 可注入一次写失败（仅 dev mock，生产不含本模块）。
let mockAIConfigText = '';
function mockAIConfigHook(): string | null {
    const w = window as any;
    if (typeof w.__mockAIConfigText === 'string') mockAIConfigText = w.__mockAIConfigText;
    return mockAIConfigText;
}
const dbCredentialMock = new Map(); // 插件数据库驱动的通用凭据（模拟 dpapi 表）
const mockDbSession: any = {tables: []}; // 演示会话内存状态：editable（DBOpen 的 allowEdit）、tables（建表表单/控制台新建的表）
// mockDbConnections / mockRedis：连接管理对话框落盘的演示连接 + Redis 键空间的内存 store
// （演示键覆盖五类型 + 中文前缀组，方案 §5.4 的键空间树/键查看器/控制台全流程浏览器实测用；
//  连接经 localStorage 持久化——模拟 Go 侧 db-connections.json，页面刷新后连接仍在）
function loadMockConnections() {
    try { return JSON.parse(localStorage.getItem(MOCK_DB_CONNECTIONS_KEY) || '[]'); } catch (e) { return []; }
}
function persistMockConnections(list: any) {
    try { localStorage.setItem(MOCK_DB_CONNECTIONS_KEY, JSON.stringify(list)); } catch (e) { /* 尽力而为：mock 存储失败不影响演示 */ }
}
const mockDbConnections = loadMockConnections();
const mockRedis = {
    editable: false,
    data: {
        'user:1001': {type: 'string', value: '张三的用户资料（演示 string）'},
        'user:1002': {type: 'hash', value: {name: '李四', age: '28', city: '上海'}},
        'user:1003': {type: 'string', value: '王五'},
        'config:debug': {type: 'string', value: '{"level":"info","traces":false}'},
        'queue:jobs': {type: 'list', value: ['job-1', 'job-2', 'job-3']},
        'tags:java': {type: 'set', value: ['ee', 'spring', 'jvm']},
        'leaderboard': {type: 'zset', value: [['alice', '98.5'], ['bob', '88'], ['carol', '77.5']]},
        'logs:2026': {type: 'stream', value: [['1-1', 'level', 'info'], ['1-2', 'level', 'warn'], ['1-3', 'level', 'error']]},
    } as Record<string, {type: string; value: any}>,
    ttl: {'user:1001': 3600, 'config:debug': -1, 'leaderboard': -1} as Record<string, number>,
};

// mockRedisEntry(key) → {name, type, ttl, length}（树摘要形状，对齐 Go RedisKeyEntry）
function mockRedisEntry(name: any) {
    const d = mockRedis.data[name];
    if (!d) return null;
    const ttl = mockRedis.ttl[name] != null ? mockRedis.ttl[name] : -1;
    const length = d.type === 'string' ? String(d.value).length
        : d.type === 'hash' ? Object.keys(d.value).length
        : d.type === 'list' || d.type === 'set' ? d.value.length
        : d.type === 'zset' ? d.value.length
        : d.value.length; // stream：条目数
    return {name, type: d.type, ttl, length};
}

// mockRedisApplyOps 结构化编辑的内存落地（对齐 Go redisOpCommands：setString 带 TTL 补偿）
function mockRedisApplyOps(ops: any) {
    const rows = [];
    for (const op of ops || []) {
        let result = 'OK';
        const key = op.Key || op.key;
        const field = op.Field || op.field;
        const value = op.Value != null ? op.Value : op.value;
        switch (op.kind) {
            case 'setString': {
                mockRedis.data[key] = {type: 'string', value: String(value)};
                // SET 清 TTL：原 TTL > 0 → EXPIRE 补回（-1 永久/0 无过期语义不补）
                if ((op.TTLSeconds || op.ttlSeconds || 0) > 0) {
                    mockRedis.ttl[key] = op.TTLSeconds || op.ttlSeconds;
                } else if (mockRedis.ttl[key] > 0) {
                    delete mockRedis.ttl[key];
                }
                break;
            }
            case 'setHashField':
                if (!mockRedis.data[key]) mockRedis.data[key] = {type: 'hash', value: {}};
                mockRedis.data[key].value[field] = String(value);
                break;
            case 'delHashField':
                if (mockRedis.data[key] && mockRedis.data[key].value) delete mockRedis.data[key].value[field];
                break;
            case 'setListItem': {
                const idx = Number(op.Index != null ? op.Index : op.index);
                if (mockRedis.data[key] && mockRedis.data[key].value[idx] !== undefined) {
                    mockRedis.data[key].value[idx] = String(value);
                } else {
                    result = '失败：index 越界（ERR index out of range）';
                }
                break;
            }
            case 'addSetMember':
                if (!mockRedis.data[key]) mockRedis.data[key] = {type: 'set', value: []};
                if (!mockRedis.data[key].value.includes(String(value))) mockRedis.data[key].value.push(String(value));
                break;
            case 'delSetMember': {
                const arr = mockRedis.data[key] && mockRedis.data[key].value || [];
                const at = arr.indexOf(String(value));
                if (at >= 0) arr.splice(at, 1);
                else result = '失败：成员不存在（ERR no such member）';
                break;
            }
            case 'addZSetMember': {
                const score = String(op.Score != null ? op.Score : op.score);
                if (!mockRedis.data[key]) mockRedis.data[key] = {type: 'zset', value: []};
                const list = mockRedis.data[key].value;
                const at = list.findIndex((m: any) => m[0] === String(value));
                if (at >= 0) list[at][1] = score;
                else list.push([String(value), score]);
                break;
            }
            case 'delZSetMember': {
                const list = mockRedis.data[key] && mockRedis.data[key].value || [];
                const at = list.findIndex((m: any) => m[0] === String(value));
                if (at >= 0) list.splice(at, 1);
                else result = '失败：成员不存在（ERR no such member）';
                break;
            }
            case 'setTTL': {
                const sec = Number(op.TTLSeconds != null ? op.TTLSeconds : op.ttlSeconds);
                if (sec < 0) mockRedis.ttl[key] = -1;
                else mockRedis.ttl[key] = sec;
                break;
            }
            case 'persist':
                mockRedis.ttl[key] = -1;
                break;
            case 'delKey':
                if (mockRedis.data[key]) {
                    delete mockRedis.data[key];
                    delete mockRedis.ttl[key];
                } else {
                    result = '失败：键不存在';
                }
                break;
            default:
                result = '失败：未知操作 ' + op.kind;
        }
        rows.push(['(' + op.kind + ') ' + key, result]);
    }
    return rows;
}

// 与 frontend/src/ai/tools/ai-file-tools.js / Go globMatchPath 同规则的简易通配（mock 专用，避免跨模块依赖）
function mockGlobMatch(pattern: any, relPath: any, name: any) {
    const pat = String(pattern || '').trim();
    if (!pat) return true;
    const subject = String(relPath || '').replace(/\\/g, '/');
    const target = pat.includes('/') ? subject : String(name || subject.split('/').pop() || '');
    const wildcard = pat.replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0000');
    let re = '';
    for (const ch of wildcard) {
        if (ch === '\u0001') re += '(?:.*/)?';
        else if (ch === '\u0000') re += '.*';
        else if (ch === '*') re += '[^/]*';
        else if (ch === '?') re += '[^/]';
        else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    try {
        return new RegExp('^' + re + '$', 'i').test(target);
    } catch (e) {
        return true;
    }
}

// mock 侧的 fzf 式子序列匹配：返回收紧后的最小窗口 [start, end)，无命中返回 [-1, -1]。
// 规则与 Go 侧 internal/search/fuzzy.go 对齐（正向贪婪 + 反向收紧、200 字符窗口上限）。
function mockFuzzyWindow(line: any, needle: any, caseSensitive: any) {
    if (!needle) return [-1, -1];
    const fold = (ch: any) => (caseSensitive ? ch : ch.toLowerCase());
    const want = Array.from(needle);
    const chars = Array.from(line);
    let hi = 0;
    for (const w of want) {
        let found = false;
        while (hi < chars.length) {
            const ch = chars[hi++];
            if (fold(ch) === fold(w)) { found = true; break; }
        }
        if (!found) return [-1, -1];
    }
    let lo = hi;
    for (let k = want.length - 1; k >= 0; k--) {
        let found = false;
        while (lo > 0) {
            const ch = chars[--lo];
            if (fold(ch) === fold(want[k])) { found = true; break; }
        }
        if (!found) return [-1, -1];
    }
    if (hi - lo > 200) return [-1, -1];
    return [lo, hi];
}

// 存储与清理的 mock 数据：字段与 Go 侧 internal/storage 的 Item / Tile / Report 一致，
// 清除后把对应条目清零，用来在浏览器里看排版、勾选与回执。
const MOCK_APP_ROOT = 'C:\\Users\\dev\\AppData\\Roaming\\CandySweet\\CaDt-DataLens';
const mockStorageItems = [
    {id: 'run-temp', label: '运行临时副本', note: '运行未保存内容时的临时副本与编译产物。', kind: 'cache', scope: 'app', inCache: true, path: MOCK_APP_ROOT + '\\run', bytes: 3 * 1024 * 1024, files: 42, entries: 6, exists: true},
    {id: 'browser-profiles', label: '内嵌浏览器实例数据', note: '每个浏览器标签一份 WebView2 配置，关掉标签不会自动回收。', kind: 'cache', scope: 'app', inCache: true, path: MOCK_APP_ROOT + '\\BrowserSessions', bytes: 1128 * 1024 * 1024, files: 88120, entries: 44, blocked: 1, exists: true},
    {id: 'webview-cache', label: '界面浏览器缓存', note: 'WebView2 自己的网络/代码/着色器缓存。', kind: 'cache', scope: 'webview', inCache: true, path: MOCK_APP_ROOT + '\\WebView2\\EBWebView', bytes: 152 * 1024 * 1024, files: 4210, entries: 6, pending: true, exists: true},
    {id: 'session-index', label: '会话搜索索引', note: 'AI 会话全文搜索的派生库，删后下次搜索重建。', kind: 'cache', scope: 'app', inCache: true, path: MOCK_APP_ROOT + '\\ai-index.db', bytes: 41 * 1024 * 1024, files: 3, entries: 0, exists: true},
    {id: 'app-logs', label: '运行日志', note: '每次启动一份的排障日志。', kind: 'cache', scope: 'app', inCache: true, path: MOCK_APP_ROOT + '\\logs', bytes: 1400 * 1024, files: 61, entries: 61, exists: true},
    {id: 'ai-logs', label: 'AI 对话导出', note: '每轮对话写出的 markdown 副本。', kind: 'cache', scope: 'app', inCache: true, path: MOCK_APP_ROOT + '\\ai-logs', bytes: 52 * 1024 * 1024, files: 318, entries: 0, exists: true},
    {id: 'temp-scratch', label: '系统临时文件', note: '%TEMP% 下本应用写的临时库与插件暂存。', kind: 'cache', scope: 'temp', inCache: true, path: 'C:\\Users\\dev\\AppData\\Local\\Temp', bytes: 720 * 1024, files: 12, entries: 12, exists: true},
    {id: 'ws-worklog', label: 'AI 工作日志（本工作区）', note: '.cadt/logs 下的工作日志索引与正文。', kind: 'cache', scope: 'workspace', inCache: true, path: '', bytes: 0, files: 0, entries: 0, exists: false},
    {id: 'ws-gen', label: '生图与视频产物', note: '.cadt/gen 里保存下来的生成图片与视频。', kind: 'data', scope: 'workspace', inCache: false, path: '', bytes: 0, files: 0, entries: 0, exists: false},
    {id: 'ws-scratch', label: '临时文件（本工作区）', note: '.cadt/scratch 里的临时文件，不进一键清缓存，删除走回收站。', kind: 'data', scope: 'workspace', inCache: false, path: '', bytes: 0, files: 0, entries: 0, exists: false},
    {id: 'ws-memory', label: '工作区 AI 记忆', note: '.cadt/memory 里的记忆与索引。', kind: 'danger', scope: 'workspace', inCache: false, path: '', bytes: 0, files: 0, entries: 0, exists: false},
    {id: 'ai-sessions', label: 'AI 会话记录', note: '所有会话的正文 JSONL 与附图，是唯一真源。', kind: 'danger', scope: 'app', inCache: false, path: MOCK_APP_ROOT + '\\ai-sessions', bytes: 60 * 1024 * 1024, files: 1204, entries: 0, exists: true},
    {id: 'ai-schedule', label: 'AI 定时任务', note: '定时任务定义与运行记录。', kind: 'danger', scope: 'app', inCache: false, path: MOCK_APP_ROOT + '\\ai-schedule.db', bytes: 184 * 1024, files: 3, entries: 0, exists: true},
    {id: 'activity', label: '操作记录', note: '按月的操作摘要 JSONL。', kind: 'data', scope: 'app', inCache: false, path: MOCK_APP_ROOT + '\\activity', bytes: 1500 * 1024, files: 3, entries: 0, exists: true},
    {id: 'classifier', label: '端侧分类器个性化', note: '命令审批分类器的样本与权重。', kind: 'data', scope: 'app', inCache: false, path: MOCK_APP_ROOT + '\\local-classifier', bytes: 48 * 1024, files: 2, entries: 0, exists: true},
    {id: 'ui-state', label: '界面状态（WebView2）', note: '界面设置的 localStorage、网页登录态与浏览历史。', kind: 'danger', scope: 'webview', inCache: false, path: MOCK_APP_ROOT + '\\WebView2', bytes: 222 * 1024 * 1024, files: 9800, entries: 0, exists: true},
    {id: 'app-config', label: '全部配置', note: 'config / ai-config / mcp / env-vars，删除即恢复出厂。', kind: 'danger', scope: 'app', inCache: false, path: MOCK_APP_ROOT + '\\config.json', bytes: 32 * 1024, files: 4, entries: 0, exists: true},
];

// 操作记录的 mock 数据：最新在前（与后端 Read 的「新→旧」口径一致），
// 覆盖有参数 / 长对象 / 短对象三种形态，供列表、展开区、复制、分页实测。
function mockActivityEntries() {
    const now = Date.now();
    const mk = (i: any, actor: any, action: any, target: any, detail?: any) => ({
        v: 1,
        ts: now - i * 61 * 1000,
        actor,
        source: 'mock',
        action,
        target,
        seq: 1000 - i,
        ...(detail ? {detail} : {}),
    });
    return [
        mk(0, 'ai', 'ai.tool', 'read_file {"path":"internal/search/glob.go"}', {status: 'done', ms: 12}),
        mk(1, 'ai', 'ai.approve', 'grep -n "paintDesktop\\|setDesktop" frontend/src/settings/panes/settings-pane-external-tools.ts', {kind: 'command', rule: null}),
        mk(2, 'user', 'tab.switch', '操作记录'),
        mk(3, 'user', 'tab.close', '定时任务'),
        mk(4, 'user', 'file.open', 'D:\\Projects\\CaDt-DataLens\\docs\\reports\\incident-2026-11-18-workspace-wipe.md'),
        mk(5, 'system', 'app.start', ''),
        mk(6, 'ai', 'ai.session', '窄宽度操作记录布局问题', {op: 'create', scope: 'auto'}),
        mk(7, 'user', 'settings.change', 'activity.retentionMonths', {from: 12, to: 24}),
        mk(8, 'user', 'view.mode', '操作记录'),
        mk(9, 'ai', 'ai.tool', 'run_command {"command":"npm run build"}', {status: 'done', ms: 6540}),
    ];
}

function buildMockStorageReport(workspaceRoot: any) {
    const items = mockStorageItems.map((item) => ({...item}));
    if (workspaceRoot) {
        const apply = (id: any, sub: any, bytes: any, files: any) => {
            const item = items.find((row) => row.id === id);
            if (item) Object.assign(item, {path: workspaceRoot + '\\.cadt\\' + sub, bytes, files, entries: 0, exists: bytes > 0});
        };
        apply('ws-worklog', 'logs', 29 * 1024, 9);
        apply('ws-gen', 'gen', 2200 * 1024, 24);
        apply('ws-memory', 'memory', 48 * 1024, 3);
    }
    const tile = (scope: any, label: any, path: any, bytes: any, files: any, otherBytes: any) => ({scope, label, path, bytes, files, otherBytes, otherFiles: otherBytes ? 3 : 0, available: bytes > 0});
    const sum = (scope: any) => items.filter((item) => (item.scope === 'webview' ? 'app' : item.scope) === scope)
        .reduce((acc, item) => acc + item.bytes, 0);
    const sumFiles = (scope: any) => items.filter((item) => (item.scope === 'webview' ? 'app' : item.scope) === scope)
        .reduce((acc, item) => acc + item.files, 0);
    const tiles = [
        tile('app', '应用数据目录', MOCK_APP_ROOT, sum('app'), sumFiles('app'), 4 * 1024 * 1024),
        tile('workspace', '工作区 .cadt', workspaceRoot ? workspaceRoot + '\\.cadt' : '', sum('workspace'), sumFiles('workspace'), workspaceRoot ? 1024 : 0),
        tile('temp', '系统临时目录', 'C:\\Users\\dev\\AppData\\Local\\Temp', sum('temp'), sumFiles('temp'), 0),
    ];
    return {
        items,
        tiles,
        cacheBytes: items.filter((item) => item.inCache).reduce((a, b) => a + b.bytes, 0),
        dataBytes: items.filter((item) => !item.inCache).reduce((a, b) => a + b.bytes, 0),
        truncated: false,
        workspaceSet: !!workspaceRoot,
        pending: items.filter((item) => item.pending).map((item) => item.id),
        scannedAt: Date.now(),
    };
}

function applyMockStorageClear(ids: any, workspaceRoot: any) {
    const report: any = {results: [], freed: 0, succeeded: 0, scheduled: [], skipped: [], failed: []};
    for (const id of ids || []) {
        const item = mockStorageItems.find((row) => row.id === id);
        if (!item) {
            report.failed.push(id);
            continue;
        }
        const scheduled = item.scope === 'webview';
        const freed = Number(item.bytes) || 0;
        if (scheduled) item.pending = true;
        else Object.assign(item, {bytes: 0, files: 0, entries: 0, blocked: 0, exists: false});
        const result = {id, label: item.label, freed: scheduled ? 0 : freed, entries: scheduled ? 0 : 1, blocked: 0, skipped: 0, remaining: 0, scheduled, reason: ''};
        report.results.push(result);
        report.freed += result.freed;
        if (scheduled) report.scheduled.push(item.label);
        else report.succeeded += 1;
    }
    return report;
}

// 显式 shell → 展示名（与 Go 侧 aiShellInvocation 的 shellName 对齐；空串 = 自动档）
function mockShellLabel(shell: any) {
    switch (String(shell || '').trim().toLowerCase()) {
        case 'gitbash':
        case 'bash':
            return 'Git Bash';
        case 'pwsh':
            return 'PowerShell 7';
        case 'powershell':
            return 'Windows PowerShell';
        case 'cmd':
        case 'cmd.exe':
            return 'Command Prompt';
        default:
            return '';
    }
}

// mockUsageStats 生成一份稳定的演示快照（模块级缓存，多次打开面板数字不跳）。
let mockUsageCache: any = null;
const mockPredictionReviews = new Map<string,import('../core/ai-settings/suggestion-review.ts').SuggestionReview>();
function mockUsageStats() {
    if (mockUsageCache) return mockUsageCache;
    const now = new Date();
    const HEAT_DAYS = 120;
    const heatDays = [];
    const dailyModelUsage = [];
    const modelTotals = new Map();
    const pad = (v: any) => String(v).padStart(2, '0');
    for (let i = HEAT_DAYS - 1; i >= 0; i--) {
        const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        const key = date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate());
        const wave = 0.25 + 0.75 * Math.abs(Math.sin(i * 0.63));
        const idle = i % 6 === 5 ? 0.15 : 1;
        const total = Math.round((4000 + 160000 * wave) * idle);
        const fast = Math.round(total * 0.62);
        const smart = total - fast;
        const requests = total > 0 ? 2 + (i % 7) : 0;
        heatDays.push({date: key, tokens: total, requests});
        dailyModelUsage.push({
            date: key,
            models: total > 0
                ? [{model: 'deepseek-chat', tokens: fast}, {model: 'claude-sonnet', tokens: smart}]
                : [],
        });
        modelTotals.set('deepseek-chat', (modelTotals.get('deepseek-chat') || 0) + fast);
        modelTotals.set('claude-sonnet', (modelTotals.get('claude-sonnet') || 0) + smart);
    }
    const totalTokens = heatDays.reduce((sum, day) => sum + day.tokens, 0);
    const activeDays = heatDays.filter((day) => day.tokens > 0).length;
    const peak = heatDays.reduce((best, day) => (day.tokens > best.tokens ? day : best), {date: '', tokens: 0});
    const modelList = [...modelTotals.entries()]
        .filter(([, tokens]) => tokens > 0)
        .map(([model, tokens]) => ({
            model, tokens,
            inputTokens: Math.round(tokens * 0.72),
            outputTokens: tokens - Math.round(tokens * 0.72),
            requests: Math.max(1, Math.round(tokens / 900)),
            share: totalTokens > 0 ? tokens / totalTokens : 0,
        }))
        .sort((a, b) => b.tokens - a.tokens);
    const todayRow = dailyModelUsage[dailyModelUsage.length - 1];
    const todayModels = (todayRow && todayRow.models) || [];
    const curHour = now.getHours();
    // 24h 滚动窗口逐小时桶：与 Go 侧同口径取「含当前整点小时在内的最近 24 个整点小时」（跨午夜，带 date）。
    const hourlyUsage = Array.from({length: 24}, (_, i) => {
        const slot = new Date(now.getFullYear(), now.getMonth(), now.getDate(), curHour - 23 + i);
        return {
            hour: slot.getHours(),
            date: slot.getFullYear() + '-' + pad(slot.getMonth() + 1) + '-' + pad(slot.getDate()),
            models: todayModels.map((m: any) => ({
                model: m.model,
                tokens: Math.round((m.tokens / 10) * (0.4 + 0.6 * Math.sin(((i + 1) / 24) * Math.PI))),
            })),
        };
    });
    const snapshot = {
        generatedAt: Date.now(),
        range: '30d',
        hourlyUsage,
        summary: {
            totalTokens,
            peakDayTokens: peak.tokens,
            peakDay: peak.date,
            longestSessionMs: 2 * 3600_000 + 13 * 60_000,
            currentStreakDays: 4,
            longestStreakDays: 9,
            activeDays,
            totalSessions: 23,
            totalRequests: heatDays.reduce((sum, day) => sum + day.requests, 0),
            firstDay: heatDays[0].date,
            lastDay: heatDays[heatDays.length - 1].date,
            todayTokens: heatDays[heatDays.length - 1].tokens,
            todayRequests: heatDays[heatDays.length - 1].requests,
        },
        heatmap: {
            startDate: heatDays[0].date,
            endDate: heatDays[heatDays.length - 1].date,
            maxTokens: peak.tokens,
            days: heatDays,
        },
        dailyModelUsage,
        models: modelList,
        allModels: [...new Set([...modelList.map((m) => m.model), 'gpt-5.2'])],
    };
    mockUsageCache = {snapshot};
    return mockUsageCache;
}

// mockUsageRequests 请求日志演示数据：确定性生成 137 条，覆盖分页/缓存/速度/首字。
let mockUsageRequestsCache: any = null;
function mockUsageRequests() {
    if (mockUsageRequestsCache) return mockUsageRequestsCache;
    const now = Date.now();
    const models = [
        {model: 'deepseek-chat', account: 'DeepSeek 官方'},
        {model: 'claude-sonnet', account: 'Anthropic 主账号'},
        {model: 'gpt-5.2', account: 'OpenAI 备用'},
    ];
    const rows = [];
    for (let i = 0; i < 137; i++) {
        const base = models[i % models.length];
        const prompt = 800 + ((i * 137) % 12000);
        const cached = Math.min(prompt, Math.round(prompt * (0.35 + ((i % 6) * 0.1))));
        const cacheWrite = i % 3 === 0 ? Math.round(prompt * 0.05) : 0;
        const ttft = 300 + ((i * 211) % 2400);
        rows.push({
            ts: now - i * 7 * 60 * 1000,
            model: base.model,
            modelAccount: base.account,
            promptTokens: prompt,
            completionTokens: 80 + ((i * 53) % 900),
            cachedTokens: cached,
            cacheWriteTokens: cacheWrite,
            modelMs: ttft + 1200 + ((i * 317) % 6000),
            ttftMs: ttft,
            statusCode: 200,
        });
    }
    mockUsageRequestsCache = rows;
    return rows;
}

// mock 对象刻意用动态属性（this._calls / __mockXxx 钩子、分节覆盖方法），标注 any 让
// dev mock 的自由形态不触发 tsc 的属性检查；生产包不含本模块。
const mockMaps = new Map<string,any>()
const mockBackend: any = {
    async WorkspaceMap(r:any){
        const dir=r.root+'/maps/'
        const path=dir+r.name
        const old=mockMaps.get(path)
        if(r.action==='list')return [...mockMaps.keys()].filter(k=>k.startsWith(dir)).map(k=>k.slice(dir.length))
        if(r.action==='open')return old
        if(['excerpt','discover','locate'].includes(r.action))throw Error('浏览器模拟环境未绑定本地源码')
        if(r.action==='create'?!!old:r.action!=='save'||!old||old.version!==r.version)throw Error('文件冲突')
        const version='v1:'+String(Date.now())
        mockMaps.set(path,{path,name:r.name,content:r.text,version,mtime:version,enc:'utf-8',size:r.text.length})
        return {ok:true,version,mtime:version}
    },
    // 调用记录：OpenSettingsOwnerPage / OpenSettingsWindow 等都用 this._calls.push；
    // 此前只有 mockRt 初始化了 _calls，mockBackend 的方法一调即 TypeError（P5 候选目录跳转实测）。
    _calls: [],
    async AIConfigRead() {
        return mockAIConfigHook();
    },
    async AIConfigWrite(data: any) {
        if ((window as any).__mockAIConfigWriteFail) throw Error('mock AIConfig write denied');
        mockAIConfigText = String(data || '');
        (window as any).__mockAIConfigText = mockAIConfigText;
        return null;
    },
    // 比较-交换写：dev 模式下也要能复现「另一窗口改过配置」的冲突路径。
    async AIConfigWriteIfUnchanged(base: any, data: any) {
        if ((window as any).__mockAIConfigWriteFail) throw Error('mock AIConfig write denied');
        const current = String(mockAIConfigHook() || '');
        if (current !== String(base == null ? '' : base)) {
            return {written: false, current};
        }
        mockAIConfigText = String(data || '');
        (window as any).__mockAIConfigText = mockAIConfigText;
        return {written: true, current: ''};
    },
    // 使用统计 mock：确定性生成的 30 天演示数据（只走面板渲染链路）
    async AIUsageStatsRecord(payload?:string) {
        const {suggestionEvent,review} = JSON.parse(payload || '{}');
        if (suggestionEvent === 'review') mockPredictionReviews.set(review.id,review);
        if (suggestionEvent === 'unreview') mockPredictionReviews.delete(review.id);
        return '';
    },
    async AIUsageStatsSync() {
        return '';
    },
    async AIUsageStatsSnapshot(rangeKey: any) {
        const {snapshot} = mockUsageStats();
        const is24h = rangeKey === '24h';
        const days = is24h ? 2 : rangeKey === '7d' ? 7 : 30;
        const dailyModelUsage = snapshot.dailyModelUsage.slice(-days);
        // 与 Go 侧一致：summary/heatmap 恒为全量，models 按窗口重算
        const totals = new Map();
        for (const row of dailyModelUsage) {
            for (const item of row.models || []) {
                totals.set(item.model, (totals.get(item.model) || 0) + item.tokens);
            }
        }
        const rangeTotal = [...totals.values()].reduce((sum, value) => sum + value, 0);
        const models = [...totals.entries()]
            .map(([model, tokens]) => ({
                model, tokens,
                inputTokens: Math.round(tokens * 0.72),
                outputTokens: tokens - Math.round(tokens * 0.72),
                requests: Math.max(1, Math.round(tokens / 900)),
                share: rangeTotal ? tokens / rangeTotal : 0,
            }))
            .sort((a, b) => b.tokens - a.tokens);
        const since = new Date();
        if (is24h) since.setHours(since.getHours()-23,0,0,0);
        else { since.setHours(0,0,0,0); since.setDate(since.getDate()-days+1); }
        return {
            ...snapshot,
            reviews:[...mockPredictionReviews.values()].filter(r=>r.ts >= since.getTime()).sort((a,b)=>b.ts-a.ts),
            range: is24h ? '24h' : days === 7 ? '7d' : '30d',
            generatedAt: Date.now(),
            dailyModelUsage,
            hourlyUsage: is24h ? snapshot.hourlyUsage : [],
            models,
        };
    },
    async AIUsageStatsRequests(offset: any, limit: any, filterJSON: any) {
        let filter: any = {};
        try { filter = filterJSON ? JSON.parse(String(filterJSON)) : {}; } catch { filter = {}; }
        let rows = mockUsageRequests();
        if (filter.model) rows = rows.filter((r: any) => r.model === filter.model);
        const q = String(filter.query || '').trim().toLowerCase();
        if (q) {
            rows = rows.filter((r: any) => String(r.model).toLowerCase().includes(q)
                || String(r.modelAccount).toLowerCase().includes(q)
                || String(r.provider || '').toLowerCase().includes(q));
        }
        const now = new Date();
        const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        if (filter.range === 'today') rows = rows.filter((r: any) => r.ts >= todayStart);
        else if (filter.range === '7d') rows = rows.filter((r: any) => r.ts >= todayStart - 6 * 86400000);
        else if (filter.range === '30d') rows = rows.filter((r: any) => r.ts >= todayStart - 29 * 86400000);
        const start = Math.max(0, Number(offset) || 0);
        const size = Math.max(1, Math.min(200, Number(limit) || 10));
        return {items: rows.slice(start, start + size), total: rows.length, offset: start, limit: size};
    },
    // 官方白名单引擎 mock：回两条示意余额（dev 调试只看渲染链路）
    async AIUsageQuery() {
        return {
            supported: true,
            provider: 'Mock',
            items: [
                {label: '总额余额（USD）', value: '18.00'},
                {label: '账户可用', value: '是'},
            ],
        };
    },
    // 通用 OAuth 额度 mock：未登录态 + 一份模拟 pool-usage 响应（SenseNova 预设 extractor 可解析）
    async AIOAuthQuotaProviders() {
        return [{id: 'sensenova', name: 'SenseNova'}];
    },
    async AIOAuthQuotaLogin(providerID: any, accountId: any, username: any, password: any, remember: any) {
        return {ok: true, username: String(username || 'mock'), expiresAt: Math.floor(Date.now() / 1000) + 10800, rememberPassword: !!remember};
    },
    async AIOAuthQuotaStatus(providerID: any, accountId: any) {
        return {loggedIn: false, useProxy: false, rememberPassword: true, autoLoginFailures: 0, autoLoginBlocked: false};
    },
    async AIOAuthQuotaLogout(providerID: any, accountId: any) {
        return '';
    },
    async AIOAuthQuotaSetProxy(providerID: any, accountId: any, useProxy: any) {
        return '';
    },
    async AIOAuthQuotaFetch() {
        return {
            status: 200, contentType: 'application/json', bytes: 120, truncated: false,
            body: JSON.stringify({plan: {name: 'Mock Plan'}, pools: [{
                id: 'mock', name: 'Mock 池', window_5h: {limit: '1000000', used: '340000', remaining: '660000', reset_at: ''},
                window_7d: {limit: '5000000', used: '1200000', remaining: '3800000', reset_at: ''},
                grant_balance: '500',
            }]}),
        };
    },
    // 脚本额度查询哑通道 mock：回 200 + 通用 balance 形态（通用模板 extractor 可直接解析）
    async AIUsageHTTPRequest(specJSON: any) {
        let url = '';
        try {
            url = String((JSON.parse(String(specJSON || '{}')) || {}).url || '');
        } catch (_) { /* 规格坏就当空 URL，走下方错误回包 */ }
        return {
            status: url.startsWith('http') ? 200 : 400,
            contentType: 'application/json',
            body: JSON.stringify({is_active: true, balance: 42.5, planName: 'mock plan'}),
            bytes: 64,
            truncated: false,
        };
    },
    async AISessionStoreRoot() {
        return 'mock://appdata/CandySweet/CaDt-DataLens/ai-sessions';
    },
    async AISessionList() {
        return Array.from(mockAISessions.values()).map((item) => item.meta);
    },
    async AISessionPath(id: any) {
        const item = mockAISessions.get(String(id));
        if (!item) throw new Error('session-gone: 会话已被删除');
        return 'C:\\mock\\ai-sessions\\_unbound\\' + String(id) + '\\session.v1.jsonl';
    },
    async AISessionRead(id: any) {
        if (id==='monitor-demo' && globalThis.location?.pathname==='/monitor.html') {
            return JSON.stringify({t:'header',title:'示例会话'})+'\n'+JSON.stringify({t:'msg',mid:'demo',m:{role:'user',content:'只读监控示例。'}});
        }
        const item = mockAISessions.get(String(id));
        // window.__mockSessionTooLarge = true 可模拟超限会话（S2「打开即自动整理」链路的 dev 联调）。
        if (window.__mockSessionTooLarge) {
            throw new Error('session-too-large: 会话正文 300 MB，超过 256 MB 上限（打开时将自动整理归档）');
        }
        return item ? item.log : '';
    },
    async AISessionHistory(id: string, generation: string, offset: number, limit: number) {
        return mockSessionHistory(mockAISessions.get(String(id)), generation, offset, limit);
    },
    async AISessionAppend(id: any, lines: any, allowCreate: any) {
        const key = String(id);
        const existing = mockAISessions.get(key);
        if (!existing && allowCreate === false) throw new Error('session-gone: 会话已被删除');
        const item = existing || {meta: '{}', log: ''};
        item.log += lines;
        item.mtimeMs = Date.now();
        item.bytes = item.log.length;
        item.mtimeMs = Date.now();
        item.bytes = item.log.length;
        mockAISessions.set(key, item);
        return null;
    },
    async AISessionRewrite(id: any, content: any) {
        const key = String(id);
        const item = mockAISessions.get(key) || {meta: '{}', log: ''};
        item.log = content;
        item.mtimeMs = Date.now();
        item.bytes = item.log.length;
        item.mtimeMs = Date.now();
        item.bytes = item.log.length;
        mockAISessions.set(key, item);
        return null;
    },
    async AISessionWriteMeta(id: any, data: any) {
        const key = String(id);
        const item = mockAISessions.get(key) || {meta: '{}', log: ''};
        item.meta = data;
        mockAISessions.set(key, item);
        return null;
    },
    
    // mock：会话回合租约。window.__mockSessionLeaseBusy=true 可模拟另一窗口正在跑。
    
    
    
    async AISessionStat(id: any) {
        const item = mockAISessions.get(String(id));
        if (!item) return {exists: false, mtimeMs: 0, size: 0};
        const stat: any = {exists: true, mtimeMs: Number(item.mtimeMs) || 0, size: Number(item.bytes) || 0};
        if (item.archive) {
            stat.archiveExists = true;
            stat.archiveSize = item.archive.length;
        }
        return stat;
    },
    // mock：会话回合租约。window.__mockSessionLeaseBusy=true 可模拟另一窗口正在跑。
    async AISessionLeaseAcquire(id: any, purpose: any, label: any, timeoutMs: any) {
        const key = String(id);
        if (window.__mockSessionLeaseBusy) {
            return {acquired: false, busy: true, owner: {pid: 999, label: '另一窗口'}, stat: await this.AISessionStat(key)};
        }
        window.__mockSessionLeases = window.__mockSessionLeases || {};
        window.__mockSessionLeases[key] = (window.__mockSessionLeases[key] || 0) + 1;
        return {
            acquired: true,
            busy: false,
            owner: {pid: 1, label: String(label || 'mock')},
            stat: await this.AISessionStat(key),
        };
    },
    async AISessionLeaseRelease(id: any) {
        const key = String(id);
        const leases = window.__mockSessionLeases = window.__mockSessionLeases || {};
        if (leases[key] > 0) leases[key]--;
        return null;
    },
    async AISessionLeaseStatus(id: any) {
        const key = String(id);
        const leases = window.__mockSessionLeases = window.__mockSessionLeases || {};
        if (leases[key] > 0) {
            return {acquired: true, busy: false, owner: {pid: 1, label: 'mock'}, stat: await this.AISessionStat(key)};
        }
        if (window.__mockSessionLeaseBusy) {
            return {acquired: false, busy: true, owner: {pid: 999, label: '另一窗口'}, stat: await this.AISessionStat(key)};
        }
        return {acquired: false, busy: false, stat: await this.AISessionStat(key)};
    },
    async AISessionSaveImage(id: any, name: any, dataURL: any, workspace: any) {
        mockAISessionImages.set(String(id) + '/' + name, dataURL);
        return 'images/' + name;
    },
    async AISessionReadImage(id: any, name: any) {
        return mockAISessionImages.get(String(id) + '/' + name) || '';
    },
    async AISessionSaveVideo(id: any, name: any, dataURL: any, workspace: any) {
        mockAISessionImages.set(String(id) + '/videos/' + name, dataURL);
        return 'videos/' + name;
    },
    async AISessionReadVideo(id: any, name: any) {
        return mockAISessionImages.get(String(id) + '/videos/' + name) || '';
    },
    async AISessionDelete(id: any) {
        mockAISessions.delete(String(id));
        return null;
    },
    async AISessionDeleteAll() {
        mockAISessions.clear();
        return null;
    },
    // —— 会话数据整形 mock（vacuum / 侧车读回 / 临时加载 / 侧车清理，随 Go 绑定同名）——
    async AISessionVacuum(id: any, force: any) {
        const key = String(id);
        const item = mockAISessions.get(key);
        const before = item ? item.log.length : 0;
        const result = {
            skipped: false, changed: false, movedArchived: 0, liveKept: 0, droppedTransient: 0,
            issues: 0, torn: false, beforeBytes: before, afterBytes: before,
            sidecarLines: 0, sidecarAppendedLines: 0, liveDominant: false,
        };
        if (!item) { result.skipped = true; return result; }
        const plan = replayMockSession(item.log);
        result.issues = plan.issues;
        if (!plan.archived.length) {
            result.skipped = true;
            result.liveDominant = before > 256 * 1024 * 1024;
            return result;
        }
        const header = item.log.split('\n').find((line: any) => line.includes('"t":"header"')) || '';
        const out = [header];
        if (plan.summary) out.push(JSON.stringify({v: 1, t: 'meta', patch: {summary: plan.summary}}));
        const stripMid = (message: any) => {
            const copy = Object.assign({}, message);
            delete copy._mid;
            return copy;
        };
        for (const message of plan.live) {
            out.push(JSON.stringify({v: 1, t: 'msg', mid: message._mid, m: stripMid(message)}));
        }
        const sidecarLines = plan.archived.map((message: any) => JSON.stringify({v: 1, t: 'msg', mid: message._mid, a: 1, m: stripMid(message)}));
        item.archive = (item.archive || '') + sidecarLines.join('\n') + '\n';
        item.log = out.filter(Boolean).join('\n') + '\n';
        item.mtimeMs = Date.now();
        item.bytes = item.log.length;
        result.changed = true;
        result.movedArchived = plan.archived.length;
        result.liveKept = plan.live.length;
        result.beforeBytes = before;
        result.afterBytes = item.log.length;
        result.sidecarAppendedLines = sidecarLines.length;
        result.sidecarLines = item.archive.split('\n').filter((line: any) => line.trim()).length;
        result.liveDominant = result.afterBytes > 256 * 1024 * 1024;
        return result;
    },
    async AISessionReadArchive(id: any, offset: any, limit: any) {
        const item = mockAISessions.get(String(id));
        const lines = (item && item.archive ? item.archive.split('\n') : []).filter((line: any) => line.trim());
        const total = lines.length;
        const start = Math.max(0, Math.min(total, Math.max(0, Math.round(Number(offset) || 0))));
        const count = Math.max(0, Math.round(Number(limit) || 0));
        return {total, offset: start, events: lines.slice(start, start + count)};
    },
    async AISessionReadForce(id: any) {
        const item = mockAISessions.get(String(id));
        return item ? item.log : '';
    },
    async AISessionArchiveClear(id: any) {
        const item = mockAISessions.get(String(id));
        if (item) item.archive = '';
        return null;
    },
    // AI 群聊存储（ai-groups，与 Go groupstore 同形）
    async AIGroupList() {
        return Array.from(mockAIGroups.values()).map((item) => item.meta);
    },
    async AIGroupRead(id: any) {
        const item = mockAIGroups.get(String(id));
        return item ? item.log : '';
    },
    async AIGroupAppend(id: any, lines: any) {
        const item = mockAIGroupEnsure(id);
        item.log += lines.endsWith('\n') ? lines : lines + '\n';
        return null;
    },
    async AIGroupRewrite(id: any, content: any) {
        const item = mockAIGroupEnsure(id);
        item.log = content;
        return null;
    },
    async AIGroupWriteMeta(id: any, data: any) {
        const item = mockAIGroupEnsure(id);
        item.meta = data;
        return null;
    },
    async AIGroupDelete(id: any) {
        mockAIGroups.delete(String(id));
        return null;
    },
    async AIGroupDeleteAll() {
        mockAIGroups.clear();
        return null;
    },
    async AIGroupPrivateRead(groupId: any, agentId: any) {
        const item = mockAIGroups.get(String(groupId));
        return item && item.priv[String(agentId)] ? item.priv[String(agentId)] : '';
    },
    async AIGroupPrivateAppend(groupId: any, agentId: any, lines: any) {
        const item = mockAIGroupEnsure(groupId);
        const key = String(agentId);
        item.priv[key] = (item.priv[key] || '') + (lines.endsWith('\n') ? lines : lines + '\n');
        return null;
    },
    async AIGroupPrivateRewrite(groupId: any, agentId: any, content: any) {
        const item = mockAIGroupEnsure(groupId);
        item.priv[String(agentId)] = content;
        return null;
    },
    async GetStartupFiles() {
        if (mockScenario.has('empty')) return [];
        if (mockScenario.has('wsdir')) return [];
        if (mockScenario.has('gbk')) return [mockDir + 'sample-gbk.json'];
        if (mockScenario.has('image')) return [mockDir + 'sample.png'];
        if (mockScenario.has('large')) return [mockDir + 'large.json'];
        if (mockScenario.has('invalid')) return [mockDir + 'invalid.json'];
        if (mockScenario.has('bigcsv')) return [mockDir + 'big.csv'];
        for (const key of ['yaml', 'xml', 'svg', 'brokensvg', 'csv', 'text', 'txt', 'jsonl', 'toml', 'ini', 'gomod', 'gosum', 'bak', 'py', 'md', 'html', 'js', 'go', 'machine']) {
            if (mockScenario.has(key)) return [mockDir + mockFiles[key].name];
        }
        return [mockDir + 'sample.json'];
    },
    async GetStartupTargets() {
        if (mockScenario.has('line')) return [{path: mockDir + 'sample.json', line: 5, column: 3}];
        if (mockScenario.has('wsdir')) return [{path: mockScenario.get('wsdir') || mockDir.slice(0, -1), line: 0, column: 0}];
        const files = await this.GetStartupFiles();
        return files.map((path: any) => ({path, line: 0, column: 0}));
    },
    async GetStartupMemoLocator() { return window.__mockStartupMemoLocator || ''; },
    async GetStartupAISession() {
        return window.__mockStartupAISession || mockScenario.get('aisession') || '';
    },
    async OpenFile(path: any, enc: any) {
        if(mockMaps.has(path))return mockMaps.get(path)
        window.__mockLastOpenEnc = enc;
        const dirKey = String(path || '').replace(/\/+$/, '');
        if (mockTree[dirKey]) {
            return {path: dirKey, name: dirKey.split('/').pop(), isDir: true};
        }
        const base = path.split('/').pop();
        if (base === 'big.csv') {
            if (!window.__mockBigCsv) {
                const rows = ['id,name,count'];
                for (let i = 1; i <= 5000; i++) rows.push(i + ',name-' + i + ',' + (i % 97));
                window.__mockBigCsv = rows.join('\n');
            }
            const content = window.__mockBigCsv;
            return {path, name: base, content, size: content.length, eol: 'lf', hasBom: false, large: false, enc: 'utf-8'};
        }
        if (window.__mockWrites && Object.prototype.hasOwnProperty.call(window.__mockWrites, path)) {
            const content = String(window.__mockWrites[path] || '');
            return {path, name: base, content, size: content.length, eol: 'lf', hasBom: false, large: false, enc: 'utf-8'};
        }
        if (path.includes('new-file') || path.includes('missing')) {
            throw new Error('The system cannot find the file specified.');
        }
        if (base === 'AGENTS.md' &&
            !(window.__mockWrites && Object.prototype.hasOwnProperty.call(window.__mockWrites, path)) &&
            !(window.__mockCreated && window.__mockCreated[path])) {
            throw new Error('The system cannot find the file specified.');
        }
        if (window.__mockCreated && window.__mockCreated[path]) {
            return {path, name: base, content: '', size: 0, eol: 'lf', hasBom: false, large: false, enc: 'utf-8'};
        }
        if (base.toLowerCase().endsWith('.png')) {
            return {path, name: base, content: mockHex, size: 16, eol: 'lf', hasBom: false, large: false, enc: 'binary', binary: true, image: true};
        }
        const fileEnc = path.includes('gbk') ? 'gbk' : 'utf-8';
        const ext = (base.split('.').pop() || '').toLowerCase();
        const byExt = ['yaml', 'yml'].includes(ext) ? 'yaml'
            : ['xml', 'svg'].includes(ext) ? 'xml'
                : ['csv', 'tsv'].includes(ext) ? 'csv'
                    : ['jsonl', 'ndjson'].includes(ext) ? 'jsonl'
                        : ext === 'toml' ? 'toml'
                            : ['ini', 'properties', 'cfg'].includes(ext) ? 'ini'
                                : ['md', 'txt', 'log'].includes(ext) ? 'text' : 'json';
        const key = Object.keys(mockFiles).find(k => mockFiles[k].name === base) || byExt;
        let content = mockFiles[key].content;
        let large = false;
        if (path.includes('large')) large = true;
        if (path.includes('invalid')) content = '{ "broken": [1, 2, ';
        return {
            path, name: base, content,
            size: content.length, eol: 'lf', hasBom: false, large, enc: fileEnc,
        };
    },
    // ---- 阅读模式（浏览器 mock：内存里造一本书，字段名与 Go 的 json tag 一致） ----
    async ScanReadingRoot(root: any) {
        const base = String(root || 'mock://books').replace(/[\\/]+$/, '');
        const file = (name: any, words: any, title: any) => ({
            rel: name, name, ext: name.split('.').pop().toLowerCase(), size: words * 3,
            modTime: 0, encoding: 'utf-8', words,
            headings: title ? [{offset: 1, level: 1, title, words}] : [],
        });
        return {
            root: base, title: '演示书籍', author: '甜澄', intro: '', profile: 'file',
            confidence: 1, warnings: [], scanMs: 1,
            files: [
                file('01-山雨欲来.txt', 800, '第一章 山雨欲来'),
                file('02-夜行.txt', 600, '第二章 夜行'),
                file('03-番外篇.txt', 300, '番外篇 旧梦'),
            ],
        };
    },
    async PrepareReadingEpub(path: any) {
        return {
            id: 'mock-epub', path, title: '演示 EPUB', author: '甜澄',
            cacheDir: '', token: '', modTime: 0,
            chapters: [
                {index: 0, href: 'ch1.xhtml', title: '第一章 山雨欲来', words: 800},
                {index: 1, href: 'ch2.xhtml', title: '第二章 夜行', words: 600},
            ],
        };
    },
    async ReadReadingEpubChapter(id: any, index: any) {
        return {index: Number(index) || 0, title: '演示章节', html: '<p>这是 EPUB 演示章节的正文。</p>', words: 12};
    },
    async ParseReadingDocx() {
        return {
            title: '演示 DOCX',
            author: '甜澄',
            blocks: [
                {kind: 'heading', level: 1, text: '第一章 山雨欲来'},
                {kind: 'p', text: '少年推开柴门，山风扑面而来。'},
                {kind: 'heading', level: 1, text: '第二章 夜行'},
                {kind: 'p', text: '月色如水，照在青石板上。'},
            ],
        };
    },
    async ExtractDocumentText(path: any) {
        const name = String(path || '').replace(/\\/g, '/').split('/').pop() || '';
        const ext = (name.split('.').pop() || '').toLowerCase();
        if (ext === 'xlsx' || ext === 'xlsm') {
            return {kind: 'xlsx', title: '演示工作簿', text: 'Excel 工作簿（1 个工作表）\n\n## Sheet1（2 行 × 2 列）\n名称\t数量\n苹果\t12\n\n（日期 / 时间单元格按原始序列号显示）', truncated: false};
        }
        if (ext === 'pptx') {
            return {kind: 'pptx', title: '演示演示文稿', text: 'PowerPoint 演示文稿（2 页）\n\n## 第 1 页\n封面标题\n\n## 第 2 页\n要点一', truncated: false};
        }
        if (ext === 'docx') {
            return {kind: 'docx', title: '演示 DOCX', text: '# 第一章 山雨欲来\n少年推开柴门，山风扑面而来。', truncated: false};
        }
        if (['zip', 'tar', 'gz', 'tgz', 'bz2'].includes(ext)) {
            return {kind: ext === 'tgz' ? 'gz' : ext, text: '压缩包（2 项）\n[F] a.txt（10 B）\n[F] dir/b.md（4 B）', truncated: false};
        }
        return {kind: ext || 'unknown', text: '（mock）' + name + ' 的提取文本', truncated: false};
    },
    async ReadPreviewFileBase64(path: any) {
        const name = String(path || '').replace(/\\/g, '/').split('/').pop() || '';
        const ext = (name.split('.').pop() || '').toLowerCase();
        if (ext === 'pdf') {
            // 最小单页 PDF：能过 pdf.js 的结构校验（mock 环境没有真实渲染需求）
            const pdf = '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF';
            return btoa(pdf);
        }
        if (ext === 'stl') {
            // ASCII STL：一个三角面（mock 3D 视图用）
            return btoa('solid mock\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid mock');
        }
        if (ext === 'obj') {
            return btoa('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3');
        }
        return '';
    },
    async SearchReadingBook(requestID: any, root: any, query: any) {
        const q = String(query || '');
        const hits = q ? [
            {rel: '01-山雨欲来.txt', offset: 3, before: '少年推开', match: q, after: '，山风扑面而来。', unitOffset: 1, unitTitle: '第一章 山雨欲来'},
            {rel: '02-夜行.txt', offset: 3, before: '月色如水，照在', match: q, after: '上。', unitOffset: 1, unitTitle: '第二章 夜行'},
        ] : [];
        return {hits, filesScanned: 3, filesTotal: 3, truncated: false, elapsedMs: 1};
    },
    async CancelReadingSearch() { return null; },
    async SuggestReadingBooks() {
        return [{root: 'mock://books/demo', name: '演示书籍', bookFiles: 3, namedFiles: 3, bytes: 5100, estWords: 1700, score: 1}];
    },
    // ---- 其余后端能力：给中性返回，避免浏览器 dev 下调用到 undefined ----
    async SQLImport(path: any, kind: any, enc: any, text: any) {
        return {id: 'mock-sql', kind, rows: 2, columns: ['id', 'name'], bytes: String(text || '').length, elapsedMs: 1, truncated: false};
    },
    async SQLQuery() {
        return {
            columns: ['id', 'name'],
            rows: [['1', 'alpha'], ['2', 'beta']],
            nulls: [[false, false], [false, false]],
            truncated: false, elapsedMs: 1, message: '',
        };
    },
    async SQLClose() { return null; },
    // ---- 数据库连接页（internal/dbclient 的同名绑定；dev 下返回静态演示数据）----
    // mockDbSession：演示会话的内存状态（SQLite 打开时的 allowEdit 决定 Describe 的 editable）
    async DBOpen(path: any, allowEdit: any) {
        mockDbSession.editable = !!allowEdit;
        return {id: 'mock-db-sqlite', kind: 'sqlite', name: '演示.db', editable: !!allowEdit, immutable: false};
    },
    async DBReadImportFile(path: any) {
        const w = (window.__mockWrites || {})[String(path || '')];
        if (w != null) return w;
        throw new Error('mock 场景没有该文件的内容（先导出再导入可闭环）');
    },
    async DBCreateSQLite(path: any) {
        mockDbSession.created = String(path || '');
        return null;
    },
    async DBConnect(connectionID: any) {
        // 演示连接管理里保存的 Redis 连接 → redis 会话（键空间树/键查看器/控制台全流程）
        const cfg = mockDbConnections.find((c: any) => c.id === connectionID);
        if (cfg && cfg.kind === 'redis') {
            mockRedis.editable = !!cfg.allowEdit;
            return {
                id: 'mock-db-redis', kind: 'redis', name: cfg.name || '演示 Redis',
                server: (cfg.host || '127.0.0.1') + ':' + (cfg.port || 6379),
                database: 'db' + (Number(cfg.database) || 0), editable: !!cfg.allowEdit,
            };
        }
        return {id: 'mock-db-mysql', kind: 'mysql', name: '演示 MySQL', server: '127.0.0.1:3306', database: 'demo', editable: false};
    },
    // ---------- Redis 键空间（方案 §11.13；演示 store 在 mockRedis） ----------
    async DBRedisScan(id: any, database: any, pattern: any, cursor: any, count: any) {
        const p = String(pattern || '').replace(/\*/g, '');
        let names = Object.keys(mockRedis.data);
        if (p) names = names.filter((n) => n.startsWith(p) || (!p.endsWith(':') && n.includes(p)));
        names.sort();
        const total = names.length;
        const start = Number(cursor) || 0;
        const batch = names.slice(start, start + Math.max(Number(count) || 250, 1));
        const next = start + batch.length;
        return {cursor: next < total ? next : 0, keys: batch.map(mockRedisEntry).filter(Boolean)};
    },
    async DBRedisFetchValue(id: any, database: any, key: any) {
        const d = mockRedis.data[String(key || '')];
        if (!d) return {type: 'none', ttl: -2, length: 0, isBinary: false, text: '', hexText: '', columns: [], rows: [], nulls: [], truncated: false, message: '键不存在（可能已被删除）'};
        const ttl = mockRedis.ttl[String(key)] != null ? mockRedis.ttl[String(key)] : -1;
        const base = {type: d.type, ttl, isBinary: false, text: '', hexText: '', truncated: false, message: ''};
        switch (d.type) {
            case 'string': {
                const bytes = new TextEncoder().encode(String(d.value));
                const hex = [...bytes].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
                return Object.assign(base, {length: bytes.length, text: String(d.value), hexText: hex});
            }
            case 'hash':
                return Object.assign(base, {
                    length: Object.keys(d.value).length, columns: ['field', 'value'],
                    rows: Object.entries(d.value).map(([f, v]) => [f, String(v)]),
                    nulls: Object.keys(d.value).map(() => [false, false]),
                });
            case 'list':
                return Object.assign(base, {
                    length: d.value.length, columns: ['index', 'value'],
                    rows: d.value.map((x: any, i: any) => [String(i), String(x)]),
                    nulls: d.value.map(() => [false, false]),
                });
            case 'set':
                return Object.assign(base, {
                    length: d.value.length, columns: ['member'],
                    rows: d.value.map((x: any) => [String(x)]), nulls: d.value.map(() => [false]),
                });
            case 'zset':
                return Object.assign(base, {
                    length: d.value.length, columns: ['member', 'score'],
                    rows: d.value.map(([m, s]: any[]) => [String(m), String(s)]),
                    nulls: d.value.map(() => [false, false]),
                });
            case 'stream':
                return Object.assign(base, {
                    length: d.value.length, columns: ['id', 'field', 'value'],
                    rows: d.value.map(([sid, f, v]: any[]) => [String(sid), String(f), String(v)]),
                    nulls: d.value.map(() => [false, false, false]),
                });
            default:
                return Object.assign(base, {length: 0, message: '该类型请用查询控制台查看'});
        }
    },
    async DBRedisApply(id: any, ops: any) {
        const rows = mockRedisApplyOps(ops);
        return {columns: ['操作', '结果'], rows, nulls: rows.map(() => [false, false]), truncated: false, elapsedMs: 1, message: '已执行 ' + rows.length + ' 条操作'};
    },
    async DBRedisDeleteByPrefix(id: any, database: any, prefix: any) {
        const p = String(prefix || '').replace(/\*/g, '');
        let deleted = 0;
        for (const name of Object.keys(mockRedis.data)) {
            if (name.startsWith(p)) {
                delete mockRedis.data[name];
                delete mockRedis.ttl[name];
                deleted++;
            }
        }
        return {deleted};
    },
    async DBListDatabases(id: any) {
        // Redis 会话返回连接绑定的库（对齐 Go listDatabasesMeta 的 redis 分支）
        if (id === 'mock-db-redis') return ['db0'];
        return ['main'];
    },
    async DBListObjects() {
        const base = [
            {name: 'products', kind: 'table', rowEstimate: 3, comment: '演示商品表'},
            {name: 'logs', kind: 'table', rowEstimate: 1, comment: ''},
            {name: 'v_summary', kind: 'view', rowEstimate: 0, comment: '汇总视图'},
        ];
        // 建表表单在 mock 会话里新建的表（DBQuery 捕获 CREATE TABLE），让树刷新可见
        const extra = mockDbSession.tables.map((t: any) => ({name: t, kind: 'table', rowEstimate: 0, comment: ''}));
        return base.concat(extra);
    },
    async DBListServerObjects() {
        return {groups: [
            {id: 'collations', label: '排序规则', items: ['utf8mb4_general_ci', 'utf8mb4_unicode_ci', 'utf8mb4_bin']},
            {id: 'users', label: '用户', items: ['root@localhost', 'demo@%']},
            {id: 'sysviews', label: '虚拟视图', items: ['SCHEMATA', 'TABLES']},
        ]};
    },
    async DBDescribe(id: any, database: any, table: any) {
        const hasPk = table !== 'logs';
        return {
            table: String(table || 'products'), database: '', kind: 'table',
            columns: [
                {name: 'id', type: 'INTEGER', notNull: true, pk: hasPk},
                {name: 'name', type: 'TEXT', notNull: false, pk: false},
                {name: 'price', type: 'REAL', notNull: false, pk: false},
            ],
            pk: hasPk ? ['id'] : [],
            indexes: hasPk ? [{name: 'sqlite_autoindex_products_1', unique: true, columns: ['id']}] : [],
            rowEstimate: 3, tableComment: hasPk ? '演示商品表' : '', editable: hasPk && !!mockDbSession.editable,
        };
    },
    async DBBrowse(id: any, req: any) {
        const rows = [
            ['1', 'alpha', '1.5'],
            ['2', 'beta', '2.5'],
            ['3', 'gamma', '3.5'],
        ];
        const want = Number(req && req.limit || 0);
        const truncated = want > 0 && want < rows.length;
        return {
            columns: ['id', 'name', 'price'],
            rows: truncated ? rows.slice(0, want) : rows,
            nulls: rows.map(() => [false, false, false]),
            truncated, elapsedMs: 1, message: '',
        };
    },
    async DBQuery(id: any, queryID: any, query: any, confirmed: any) {
        const q = String(query || '');
        // Redis 会话：按行拆命令，读命令演示真值，写命令走 editable + 确认链（对齐 Go guard 行为）
        if (id === 'mock-db-redis') {
            const lines = q.split('\n').map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
            const results = [];
            for (const line of lines) {
                const toks = line.split(/\s+/);
                const head = (toks[0] || '').toUpperCase();
                let result;
                let wrote = false;
                if (head === 'GET' && mockRedis.data[toks[1]]) {
                    result = {columns: ['结果'], rows: [[String(mockRedis.data[toks[1]].value)]], nulls: [[false]], truncated: false, elapsedMs: 1, message: ''};
                } else if (head === 'PING') {
                    result = {columns: ['结果'], rows: [['PONG']], nulls: [[false]], truncated: false, elapsedMs: 1, message: ''};
                } else if (head === 'TTL' && mockRedis.data[toks[1]]) {
                    const t = mockRedis.ttl[toks[1]] != null ? mockRedis.ttl[toks[1]] : -1;
                    result = {columns: ['结果'], rows: [[String(t)]], nulls: [[false]], truncated: false, elapsedMs: 1, message: ''};
                } else if (head === 'SET' || head === 'DEL' || head === 'EXPIRE' || head === 'HSET' || head === 'HDEL') {
                    if (!mockRedis.editable) {
                        throw new Error('只读连接拒绝写操作；如需编辑请在打开连接时显式开启「允许编辑」');
                    }
                    if (!confirmed && (head === 'DEL' || head === 'EXPIRE')) {
                        return {status: 'confirm', confirm: 'danger', message: '演示模式：写命令需确认后重发。'};
                    }
                    const ops = head === 'SET'
                        ? [{kind: 'setString', Key: toks[1], Value: toks.slice(2).join(' '), TTLSeconds: mockRedis.ttl[toks[1]] != null ? mockRedis.ttl[toks[1]] : -1}]
                        : (head === 'DEL' ? toks.slice(1) : []).map((k) => ({kind: 'delKey', Key: k}));
                    const rows = mockRedisApplyOps(ops);
                    result = {columns: ['结果'], rows: [['OK']], nulls: [[false]], truncated: false, elapsedMs: 1, message: '已执行'};
                    wrote = true;
                } else if (head === 'FLUSHALL' || head === 'FLUSHDB' || head === 'CONFIG' || head === 'SHUTDOWN' || head === 'MULTI') {
                    if (head === 'MULTI') throw new Error('控制台不支持手动事务（MULTI/EXEC）：编辑走「预览并提交」');
                    return {status: 'confirm', confirm: 'danger', message: '演示模式：危险命令需确认后重发。'};
                } else {
                    throw new Error('无法识别的命令（按写拒绝，fail closed）演示：' + line);
                }
                results.push({sql: line.length > 80 ? line.slice(0, 80) + '…' : line, result, wrote});
            }
            const last = results.length ? results[results.length - 1].result : {columns: ['结果'], rows: [], nulls: [], truncated: false, elapsedMs: 1, message: ''};
            return {status: 'ok', result: last, results, statements: results.length, writes: results.filter((r) => r.wrote).length};
        }
        // 建表表单 / 控制台在 mock 会话里的 CREATE TABLE 记进会话，DBListObjects 随之可见
        const m = q.match(/CREATE\s+TABLE\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i);
        if (m && !mockDbSession.tables.includes(m[1])) mockDbSession.tables.push(m[1]);
        if (!confirmed && /update|delete|drop|insert/i.test(q)) {
            return {status: 'confirm', confirm: 'missingWhere', message: '演示模式：写语句需确认。'};
        }
        // 按分号拆语句，每条一个结果（对齐 Go Results 协议的演示形态）
        const stmts = q.split(';').map((s) => s.trim()).filter(Boolean);
        const results = stmts.map((s) => ({
            sql: s.length > 80 ? s.slice(0, 80) + '…' : s,
            result: {
                columns: ['id', 'name'], rows: [['1', 'alpha'], ['2', 'beta']],
                nulls: [[false, false], [false, false]], truncated: false, elapsedMs: 1, message: '',
            },
            wrote: false,
        }));
        return {
            status: 'ok',
            result: results.length ? results[results.length - 1].result : {
                columns: ['id', 'name'], rows: [['1', 'alpha'], ['2', 'beta']],
                nulls: [[false, false], [false, false]], truncated: false, elapsedMs: 1, message: '',
            },
            results,
            statements: stmts.length, writes: 0,
        };
    },
    async DBCancel() { return null; },
    async DBClose() { return null; },
    async DBListConnections() { return mockDbConnections; },
    async DBSaveConnection(cfg: any) {
        const saved = Object.assign({}, cfg, {id: cfg.id || 'mock-dbc-' + Date.now(), updatedAt: Date.now()});
        const at = mockDbConnections.findIndex((c: any) => c.id === saved.id);
        if (at >= 0) mockDbConnections[at] = saved;
        else mockDbConnections.push(saved);
        persistMockConnections(mockDbConnections);
        return saved;
    },
    async DBDeleteConnection(id: any) {
        const at = mockDbConnections.findIndex((c: any) => c.id === id);
        if (at >= 0) mockDbConnections.splice(at, 1);
        persistMockConnections(mockDbConnections);
        return null;
    },
    async DBTestConnection(cfg: any) {
        return cfg && cfg.kind === 'redis' ? 'Redis 7.2（mock）' : 'MySQL 8.0（mock）';
    },
    // 连接配置文件导入（dev 下演示「导入一条 + 跳过一条」，不读磁盘）
    async DBImportConnections(path: any) {
        return {
            imported: [{
                id: 'mock-dbc-imported', name: '导入的演示库（' + String(path || '').split(/[\\/]/).pop() + '）',
                kind: 'mysql', host: '127.0.0.1', port: 3306, database: '', user: 'demo', allowEdit: false, updatedAt: Date.now(),
            }],
            updated: [],
            skipped: [{name: 'demo-redis', reason: '演示模式：跳过条目'}],
        };
    },
    async DBPreviewChanges(id: any, changes: any) {
        return (changes && changes.updates || []).map((u: any) => ({
            kind: 'update',
            sql: 'UPDATE ' + changes.table + ' SET ' + u.column + " = '" + (u.newValue || '') + "' WHERE id = " + ((u.keys && u.keys.id) || '?'),
        }));
    },
    async DBApplyChanges(id: any, changes: any) {
        return {
            updates: (changes && changes.updates || []).length,
            deletes: (changes && changes.deletes || []).length,
            inserts: (changes && changes.inserts || []).length,
            elapsedMs: 2,
        };
    },
    // 插件数据库驱动的通用凭据存取（dev 下内存 Map 模拟 dpapi 表）
    async DBCredentialPut(key: any, plain: any) {
        if (!plain) dbCredentialMock.delete(String(key || ''));
        else dbCredentialMock.set(String(key), String(plain));
        return null;
    },
    async DBCredentialGet(key: any) {
        return dbCredentialMock.get(String(key || '')) || '';
    },
    async TermShells() { return [{id: 'bash', name: 'Git Bash'}]; },
    async DetectToolchain() { return {envs: []}; },
    async PrepareRun(spec: any) {
        return {sourcePath: (spec && spec.srcPath) || 'mock://run/main.py', workDir: 'mock://run', tempDir: '', tempCopy: !!(spec && spec.content)};
    },
    async RunExec(id: any, exe: any, args: any, cwd: any, pathPrepend: any, timeoutMs: any) {
        setTimeout(() => {
            if (rt && rt.EventsEmit) {
                rt.EventsEmit('run-out', {id, stream: 'out', data: '模拟运行输出：' + exe + ' ' + (args || []).join(' ') + '\n'});
                rt.EventsEmit('run-exit', {id, code: 0, durationMs: 12});
            }
        }, 30);
        return null;
    },
    async RunStop() { return null; },
    async RunInput() { return null; },
    async RunEndInput() { return null; },
    async ResolveRunShell() { return {path: 'mock-shell', name: 'Mock Shell'}; },
    async CleanupRunTemp() { return null; },
    async CleanupRunTempStale() { return 0; },
    async DetectRunProject() {
        // ?maven 场景：dev 模式下让 Maven 工具窗口可达（否则 kind 恒为 Mock，面板 mock 全是死代码）
        if (mockScenario.has('maven')) {
            return {root: 'mock://workspace/sky', kind: 'Maven', marker: 'pom.xml', commands: [], note: 'Maven 项目请在侧边栏 Maven 工具窗口里执行目标。'};
        }
        return {root: '', kind: 'Mock', marker: '', commands: [], note: '浏览器 mock 环境没有项目探测'};
    },
    async MavenProjectInfo() {
        return {
            root: 'mock://workspace/sky', pomPath: 'mock://workspace/sky/pom.xml',
            artifactId: 'sky', name: 'sky', packaging: 'pom',
            modules: [
                {name: 'sky-admin', relPath: 'sky-admin', dir: 'mock://workspace/sky/sky-admin', hasPom: true, artifactId: 'sky-admin', modules: []},
                {name: 'sky-common', relPath: 'sky-common', dir: 'mock://workspace/sky/sky-common', hasPom: true, artifactId: 'sky-common', modules: []},
            ],
            settingsPath: 'mock://home/.m2/settings.xml', settingsExists: true,
        };
    },
    async MavenData(workspaceRoot: any, mvnPath: any, timeoutMs: any, kind: any, moduleRelPath: any) {
        if (kind === 'dependency-tree') {
            return [
                'com.sky:sky:jar:1.0.0',
                '+- org.springframework:spring-core:jar:5.3.31:compile',
                '|  \\- org.springframework:spring-jcl:jar:5.3.31:compile',
                '\\- junit:junit:jar:4.13.2:test',
            ].join('\n');
        }
        if (kind === 'effective-pom') {
            return '<project><build><plugins>'
                + '<plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>'
                + '<plugin><groupId>org.springframework.boot</groupId><artifactId>spring-boot-maven-plugin</artifactId></plugin>'
                + '</plugins></build></project>';
        }
        if (kind === 'effective-settings') {
            return '<settings><localRepository>mock://home/.m2/repository</localRepository>'
                + '<mirrors><mirror><id>aliyun</id><url>https://maven.aliyun.com/repository/public</url><mirrorOf>central</mirrorOf></mirror></mirrors>'
                + '</settings>';
        }
        return '';
    },
    async ListLangPackages() { return {packages: [], exists: true}; },
    async GitLineMarksFor() { return []; },
    async GetSystemCursors() { return {}; },
    async RegisterPreviewRoot() { return null; },
    async ExportStructureText() { return null; },
    async DebugConsoleRead(offset: any) {
        const all = window.__mockDebugEntries || [];
        if (globalThis.location?.pathname === '/debug-console.html') {
            const data = all.slice(Math.max(0, Number(offset) || 0)).map((entry: unknown) => JSON.stringify(entry)).join('\n');
            return {offset: all.length, data};
        }
        return all.slice(Number(offset) || 0);
    },
    async WatchWorkspace() { return null; },
    async WatchEditorDirectories() { return null; },
    // git 仓库根监听（真实后端 internal/watch/gitroot.go，事件 git-changed）。mock 没有文件监听，
    // 只回成功：让前端走「监听覆盖 → 60 秒兜底」分支，与真实后端在 Windows 上的行为一致。
    async WatchGitRoot() { return null; },
    // wipe-guard 多根监听（真实后端用合成工作区槽，事件仍是 workspace-changed 带
    // removed/present）。mock 只记订阅表，供 dev 下核对前端有没有多订/漏退。
    async WatchWipeguardRoot(root: any) {
        const list = window.__mockWipeguardRoots || (window.__mockWipeguardRoots = []);
        const key = legacyPathKey(root || '')
        if (key && !list.includes(key)) list.push(key);
        return null;
    },
    async UnwatchWipeguardRoot(root: any) {
        const key = legacyPathKey(root || '')
        window.__mockWipeguardRoots = (window.__mockWipeguardRoots || []).filter((item: any) => item !== key);
        return null;
    },
    // 「本进程已打开过」账本：mock 用同一个 Map 复现首次/重复语义（归一化同真实后端）。

    async WorkspaceSearchLiteral(request: {workspaceId: string; revision: number; scope: 'all' | 'member'; rootId?: string;
        kind: 'name' | 'text'; query: string; caseSensitive: boolean; limit: number}) {
        const p = mockWorkspaceProfiles.get(request.workspaceId);
        if (!p || p.revision !== request.revision) throw Error('工作区配置已变化，请刷新');
        const [major] = p.roots.filter(item => item.id === p.major);
        const sides = p.roots.filter(item => item.id !== p.major);
        const roots = request.scope === 'all' ? [major,...sides] : sides.filter(item => item.id === request.rootId);
        if (!roots.length || roots.some(root => !root)) throw Error('该来源不存在');
        const match = (text: string) => request.caseSensitive ? text.includes(request.query) :
            text.toLowerCase().includes(request.query.toLowerCase());
        const relativePath = 'src/config.json';
        const results = roots.flatMap(root => {
            const text = request.kind === 'name' ? 'config.json' : JSON.stringify({mockSource:root.alias}, null, 2).split('\n')[1];
            if (!match(text)) return [];
            const entry = {workspaceId:p.id,rootId:root.id,relativePath,displayPath:root.alias+'::'+relativePath};
            return [request.kind === 'text' ? {...entry,line:2} : entry];
        }).slice(0,request.limit);
        return {workspaceId:p.id,revision:p.revision,limit:request.limit,reachedLimit:results.length===request.limit,results,
            sources:roots.map(root=>({rootId:root.id,alias:root.alias,state:'searched',skippedNonText:0}))};
    },
    async WorkspacePreviewFile(ref: WorkspaceReference, revision: number, limit: number) {
        const profile = mockWorkspaceProfiles.get(ref.workspaceId);
        const root = profile?.roots.find(item => item.id === ref.rootId);
        if (!root || profile?.revision !== revision) throw Error('工作区配置已变化，请刷新');
        if (ref.relativePath !== 'src/config.json') throw Error('不支持该预览');
        const text = JSON.stringify({mockSource: root.alias}, null, 2);
        const byteCount = new TextEncoder().encode(text).byteLength;
        if (byteCount > limit) throw Error('超出预览文本大小');
        return {...ref, revision, text, byteCount};
    },
    async WorkspaceBrowseFolder(ref: WorkspaceReference, revision: number, limit: number) {
        const profile = mockWorkspaceProfiles.get(ref.workspaceId);
        const root = profile?.roots.find(item => item.id === ref.rootId);
        if (!root || profile?.revision !== revision) throw Error('工作区配置已变化，请刷新');
        const files = ref.relativePath === ''
            ? [{name: 'src', relativePath: 'src', isDir: true}]
            : ref.relativePath === 'src' ? [{name: 'config.json', relativePath: 'src/config.json', isDir: false}] : [];
        return {...ref, revision, entries: files.slice(0, limit), truncated: files.length > limit};
    },
    async WorkspaceWatchMembers(epoch: number, reqs: {ref: WorkspaceReference; revision: number; token: string}[]) {
        if (!Number.isInteger(epoch) || epoch <= 0 || reqs.length > 12) return [];
        return reqs.filter(req => {
            const p = mockWorkspaceProfiles.get(req.ref.workspaceId);
            return p?.revision === req.revision && p.major !== req.ref.rootId && p.roots.some(root => root.id === req.ref.rootId);
        }).map(req => req.token);
    },
    async WorkspaceRepoOwnership(workspaceId: string, revision: number) {
        const profile = mockWorkspaceProfiles.get(workspaceId);
        if (!profile || profile.revision !== revision) throw Error('工作区配置已变化，请重新读取');
        return {
            workspaceId, revision,
            rows: profile.roots.map(root => ({
                rootId: root.id, alias: root.alias, primary: root.id === profile.major, kind: 'unknown',
            })),
        };
    },
    async WorkspaceProfiles() {
        return [...mockWorkspaceProfiles.values()];
    },
    async WorkspaceSaveProfile(raw: WorkspaceProfileDraft) {
        const existing = [...mockWorkspaceProfiles.values()].find(profile => {
            const path = profile.roots.find(root => root.id === profile.major)?.path;
            return !!path && legacyPathKey(path) === legacyPathKey(raw.roots[raw.majorIndex]?.path || '');
        });
        if (!raw.id && existing) return existing;
        const prior = raw.id ? mockWorkspaceProfiles.get(raw.id) : undefined;
        if (raw.id && (!prior || prior.revision !== raw.expectedRevision)) throw Error('工作区配置已变化，请重新读取');
        const roots = raw.roots.map(root => ({...root, id: root.id || crypto.randomUUID()}));
        const id = raw.id || crypto.randomUUID();
        const profile: WorkspaceProfile = {
            id, revision: (prior?.revision || 0) + 1, name: raw.name, icon: raw.icon,
            color: raw.color, major: roots[raw.majorIndex].id, roots,
            retiredAliases: prior?.retiredAliases || [],
            workspaceDataLocation: prior?.workspaceDataLocation || raw.workspaceDataLocation || 'project',
        };
        mockWorkspaceProfiles.set(id, profile);
        return profile;
    },
    async WorkspaceDataRoots(workspace: string) {
        const profile = [...mockWorkspaceProfiles.values()].find(item => {
            const major = item.roots.find(root => root.id === item.major)?.path;
            return !!major && legacyPathKey(major) === legacyPathKey(workspace);
        });
        const location = profile?.workspaceDataLocation || 'project';
        return {
            projectRoot: workspace, memberRoot: workspace,
            workspaceDataRoot: location === 'app'
                ? `C:/AppData/CandySweet/CaDt-DataLens/workspaces/${profile?.id || 'ws'}/.cadt`
                : workspace.replace(/[\\\\/]+$/, '') + '/.cadt',
            workspaceId: profile?.id || '', revision: profile?.revision || 0, location, detached: false,
        };
    },
    async WorkspacePrepareDataMove(id: string, revision: number, location: string) {
        const profile = mockWorkspaceProfiles.get(id);
        if (!profile || profile.revision !== revision) throw Error('工作区配置已变化，请重新读取');
        const current = profile.workspaceDataLocation || 'project';
        if (current === location) throw Error('数据存放位置未变化');
        return {
            ticket: 'mock-move-' + id, from: current === 'app' ? `C:/AppData/workspaces/${id}/.cadt` : 'project/.cadt',
            to: location === 'app' ? `C:/AppData/workspaces/${id}/.cadt` : 'project/.cadt',
            files: 0, bytes: 0, retained: true, adoptCopy: true,
        };
    },
    async WorkspacePrepareProfileDataMove(draft: WorkspaceProfileDraft, location: string) {
        const id = draft?.id || ('ws-mock-' + crypto.randomUUID());
        const current = (id && mockWorkspaceProfiles.get(id)?.workspaceDataLocation) || 'project';
        return {
            ticket: 'mock-profile-move-' + id,
            from: current === 'app' ? `C:/AppData/workspaces/${id}/.cadt` : 'project/.cadt',
            to: location === 'app' ? `C:/AppData/workspaces/${id}/.cadt` : 'project/.cadt',
            files: 0, bytes: 0, retained: true, adoptCopy: true,
        };
    },
    async WorkspaceCancelDataMove() { return null; },
    async WorkspaceApplyDataMove() { throw Error('dev mock 不支持直接应用迁移票据'); },
    async WorkspaceSaveProfileWithDataMove(raw: WorkspaceProfileDraft, ticket: string) {
        const prior = raw.id ? mockWorkspaceProfiles.get(raw.id) : undefined;
        if (!prior || !ticket || prior.revision !== raw.expectedRevision) throw Error('工作区配置已变化，请重新读取');
        const roots = raw.roots.map(root => ({...root, id: root.id || crypto.randomUUID()}));
        const profile: WorkspaceProfile = {
            ...prior, revision: prior.revision + 1, name: raw.name, icon: raw.icon, color: raw.color,
            major: roots[raw.majorIndex].id, roots,
            workspaceDataLocation: raw.workspaceDataLocation || prior.workspaceDataLocation || 'project',
        };
        mockWorkspaceProfiles.set(profile.id, profile);
        return profile;
    },
    async WorkspaceRemoveProfile(id: string, revision: number) {
        if (mockWorkspaceProfiles.get(id)?.revision !== revision) throw Error('工作区配置已变化，请重新读取');
        mockWorkspaceProfiles.delete(id);
    },
    async WorkspaceChooseDataMove() { return null; },
    async WorkspaceDiscoverData() { return []; },
    async WorkspacePrepareRestoreData(draft: WorkspaceProfileDraft, sourceKind: string, sourceId: string, relink: boolean) {
        return {
            ticket: 'mock-restore-' + sourceId, sourceKind, sourceId,
            sourceName: sourceId, targetName: draft?.name || '',
            from: sourceKind === 'backup' ? `C:/AppData/backups/${sourceId}` : `C:/AppData/workspaces/${sourceId}/.cadt`,
            to: 'C:/AppData/workspaces/ws-restored/.cadt', files: 0, bytes: 0,
            targetFiles: 0, targetBytes: 0, skipped: [], skippedCount: 0,
            needsBackup: false, reservedId: 'ws-restored', relink: !!relink,
        };
    },
    async WorkspaceApplyRestoreData(_ticket: string, draft: WorkspaceProfileDraft) {
        const roots = draft.roots.map(root => ({...root, id: root.id || crypto.randomUUID()}));
        const id = crypto.randomUUID();
        const profile: WorkspaceProfile = {
            id, revision: 1, name: draft.name, icon: draft.icon, color: draft.color,
            major: roots[draft.majorIndex].id, roots, retiredAliases: [], workspaceDataLocation: 'app',
        };
        mockWorkspaceProfiles.set(id, profile);
        return {profile, files: 0, bytes: 0, skipped: [], skippedCount: 0, targetRoot: `C:/AppData/workspaces/${id}/.cadt`};
    },
    async WorkspacePrepareImport(targetWorkspaceId: string, targetRevision: number, sourceKind: string, sourceId: string) {
        const target = mockWorkspaceProfiles.get(targetWorkspaceId);
        if (!target || target.revision !== targetRevision) throw Error('工作区配置已变化，请重新读取');
        return {
            ticket: 'mock-import-' + sourceId, sourceKind, sourceId,
            targetWorkspaceId, targetRevision, targetName: target.name,
            from: `C:/AppData/workspaces/${sourceId}/.cadt`, to: `C:/AppData/workspaces/${targetWorkspaceId}/.cadt`,
            files: 0, bytes: 0, source: {exists: true, files: 0, bytes: 0}, target: {exists: true, files: 0, bytes: 0},
            targetFiles: 0, targetBytes: 0, skipped: [], skippedCount: 0, needsBackup: false,
        };
    },
    async WorkspaceApplyImport(_ticket: string) {
        const profile = [...mockWorkspaceProfiles.values()][0];
        if (!profile) throw Error('没有可用于导入的工作区');
        return {profile, files: 0, bytes: 0, skipped: [], skippedCount: 0, targetRoot: ''};
    },
    async WorkspaceDataOverview() {
        return {
            entries: [...mockWorkspaceProfiles.values()].map(profile => {
                const major = profile.roots.find(root => root.id === profile.major)?.path || '';
                const location = profile.workspaceDataLocation || 'project';
                const root = location === 'app' ? `C:/AppData/workspaces/${profile.id}/.cadt` : `${major}/.cadt`;
                return {
                    key: 'active:' + profile.id, kind: 'active', status: 'in_use', workspaceId: profile.id,
                    revision: profile.revision, workspaceName: profile.name, location, majorPath: major,
                    dataRoot: root, viewPath: root, files: 0, bytes: 0, categories: [], sensitiveCount: 0,
                    canRestore: false, canImport: false, canRelink: false, canDelete: false,
                };
            }),
        };
    },
    async WorkspaceDataDelete(key: string) {
        return {key, freedFiles: 0, freedBytes: 0, message: '已删除工作区数据'};
    },

    async WorkspaceMarkOpened(dir: any) {
        const map = window.__mockOpenedWorkspaces || (window.__mockOpenedWorkspaces = {});
        const key = legacyPathKey(dir || '')
        if (!key) return false;
        if (map[key]) return false;
        map[key] = true;
        return true;
    },
    async AppStartMarked() {
        if ((window as any).__mockAppStarted) return false;
        (window as any).__mockAppStarted = true;
        return true;
    },
    async UnwatchWorkspace() { return null; },
    async GetConvertRequest() { return null; },
    async FinishConvert() { return null; },
    // agent 无头运行（datalens agent）：dev 模式没有 CLI 引导，返回 null 让桥接模块直接让路。
    async GetAgentRequest() { return null; },
    async FinishAgentRun() { return null; },
    // Git 守卫（run_command / background_command 起进程前）：dev 模式没有内嵌脚本与本机配置，
    // 返回 null = 「本宿主没有这道闸」，命令照旧走审批链（真机上由 config.json 的 gitGuard.roots 启用）。
    async GitGuardCheck() { return null; },
    // 仓库根探测（AGENTS.md 分层发现的钳制边界）：dev 模式按「去掉最后一段」近似一个父目录，
    // 够上下文面板与注入链路冒烟；真机上由 internal/gitinfo 的 .git 标记上溯给出。
    async GitRepoRootFor(dir: any) {
        const text = String(dir || '').replace(/[\\/]+$/, '');  // 反斜杠与正斜杠都要剥（Windows 路径）
        return text ? text.replace(/[\\/][^\\/]*$/, '') : '';
    },
    // 接口调试（应用页面 http-client）：dev 模式返回固定样例响应，页面链路可完整演示
    async SendHttpRequest(requestJson: any) {
        let id = '';
        let method = 'GET';
        let url = '';
        try {
            const parsed = JSON.parse(String(requestJson || '{}'));
            id = parsed.id || '';
            method = parsed.method || 'GET';
            url = parsed.url || '';
        } catch {
            // dev mock 只做演示：坏 JSON 也返回一个可展示的信封
        }
        const bodyText = JSON.stringify({mock: true, method, url, message: '这是 dev mock 响应'}, null, 2);
        return JSON.stringify({
            id,
            ok: true,
            status: 200,
            statusText: 'OK',
            proto: 'HTTP/1.1',
            headers: [
                {name: 'Content-Type', value: 'application/json; charset=utf-8'},
                {name: 'X-Mock', value: 'true'},
            ],
            body: {kind: 'text', text: bodyText, size: bodyText.length},
            timeMs: 42,
        });
    },
    async AbortHttpRequest() { return true; },
    // 收藏集 / 环境（v2）：dev 模式给一个样例收藏与样例环境（值明文；真实实现里 Go 落盘时 DPAPI 密封）
    async ListHttpCollections() {
        return JSON.stringify({
            ok: true,
            collections: [{
                id: 'col-mock-1', name: '登录接口', group: '认证',
                method: 'POST', url: 'https://api.example.com/login',
                headers: [{name: 'Content-Type', value: 'application/json'}],
                body: {kind: 'raw', text: '{"username":"demo","password":"***"}'},
                timeoutMs: 30000, followRedirects: true, verifyTls: true, ts: Date.now(),
            }],
            environments: [{
                id: 'env-mock-1', name: '测试环境',
                vars: [{key: 'baseUrl', value: 'https://test.example.com'}],
            }],
        });
    },
    async SaveHttpCollection() { return JSON.stringify({ok: true}); },
    async DeleteHttpCollection(id: any) {
        return JSON.stringify(String(id || '').startsWith('col-') || String(id || '').startsWith('env-')
            ? {ok: true} : {ok: false, err: '未找到要删除的条目'});
    },
    // 文件哈希（explorer 右键「计算哈希」）：dev 模式返回确定性伪摘要（mock 恒定前缀 + 路径长度），
    // 只演示链路；真实实现是 Go 侧 internal/filehash 一次读盘四算法
    async ComputeFileHash(path: any, algorithms: any) {
        // 与 Go 行为对齐（审查发现：mock 不校验未知算法会分叉）——未知算法 reject
        const valid = ['md5', 'sha1', 'sha256', 'sha512'];
        const names = (Array.isArray(algorithms) && algorithms.length ? algorithms : ['sha256'])
            .map((a) => String(a).toLowerCase());
        if (names.some((name) => !valid.includes(name))) {
            throw new Error('不支持的算法（可用 md5 / sha1 / sha256 / sha512）');
        }
        const pseudo = (name: any) => name.slice(0, 4) + String(String(path).length).padStart(8, '0').repeat(4);
        return {
            path: String(path || ''),
            size: 0,
            elapsedMs: 1,
            hashes: Object.fromEntries(names.map((name) => [name, pseudo(name)])),
            mock: true,
        };
    },
    // 图片元信息（图片视图「信息」面板 / 右键）：dev 模式返回固定样例（含一条 EXIF 与 GPS 摘要）
    async ReadImageInfo(path: any) {
        return {
            format: 'jpeg',
            width: 6000,
            height: 4000,
            size: 0,
            modTime: '',
            camera: 'Canon EOS R6',
            lens: 'RF24-70 F2.8',
            takenAt: '2024:11:29 10:20:00',
            orientation: 1,
            exposure: '1/250s',
            fNumber: 'f/2.8',
            iso: 1600,
            focalLength: '35mm',
            hasGps: true,
            gpsSummary: 'N39°54′ E116°23′',
            mock: true,
        };
    },
    async IsAIFloatWindow() { return false; },
    async IsDebugConsoleWindow() { return false; },
    async OpenDebugConsoleWindow() { return null; },
    async CaDtRuntimeDiagnostics() { return false; },
    async OpenCaDtDiagnosticSource() { return null; },
    async AITouchStream() { return null; },
    async AISessionSearch() { return []; },
    // 跨会话检索（session_search 工具 / 全局搜索的 AI 会话分类）：直接从 mock 会话日志里搜
    async AISessionSearchScoped(query: any, limit: any, brief: any, workspace?: any) {
        const q = String(query || '').trim().toLowerCase();
        const hits: any[] = [];
        const max = Math.max(1, Number(limit) || 30);
        if (!q) return {hits, truncated: false, brief: !!brief};
        // workspace 归一化口径与 Go 侧一致：\→/、去尾斜杠、小写。空串 = 不过滤。
        // 复用 core/path-key 的唯一实现（legacyPathKey 不 trim，外层先 trim）。
        const wsKey = legacyPathKey(String(workspace || '').trim());
        const wsKeyOf = (v: any) => legacyPathKey(String(v || '').trim());
        for (const [id, item] of mockAISessions) {
            const log = String(item.log || '');
            const at = log.toLowerCase().indexOf(q);
            if (at < 0) continue;
            let title = '';
            let group = '';
            let metaWorkspace = '';
            try {
                const meta = JSON.parse(item.meta || '{}') || {};
                title = meta.title || '';
                group = meta.group || '';
                metaWorkspace = meta.workspace || '';
            } catch (e) {}
            if (wsKey && wsKeyOf(metaWorkspace) !== wsKey) continue;
            hits.push({
                sessionId: id,
                title: title || '(mock 会话)',
                group,
                role: 'user',
                name: '',
                mid: '',
                liveIndex: 0,
                snippet: log.slice(Math.max(0, at - 40), at + q.length + 60).replace(/\s+/g, ' '),
                kind: '',
                ts: 0,
            });
            if (hits.length >= max) break;
        }
        return {hits, truncated: hits.length >= max, brief: !!brief};
    },
    async AISessionIndexStats() { return {exists: true, sessions: 0, messages: 0, dirty: 0, bytes: 0, trigram: false}; },
    async AISessionReindex() { return 0; },
    async GetPathInfo(path: any) {
        const base = String(path || '').split('/').pop();
        const isDir = !!mockTree[String(path || '').replace(/\/+$/, '')];
        return {
            path,
            name: base,
            isDir,
            size: isDir ? 0 : (mockFiles.base || mockFiles.json).content.length,
            modified: Date.now() - 3600 * 1000,
            readOnly: false,
        };
    },
    async OpenFilesDialog() {
        if (mockScenario.has('multi')) return [mockDir + 'sample.json', mockDir + 'sample.yaml'];
        return [mockDir + 'sample.json'];
    },
    async OpenFolderDialog() { return 'mock://samples'; },
    // ---- AI 计时器 mock（类一-11）：内存计时 + 到点广播，供浏览器端验证胶囊与唤醒链路 ----
    async StartTimer(mode: any, seconds: any, label: any) {
        if (mockTimerStore.size >= 5) throw new Error('最多同时运行 5 个计时器，请先停止部分计时器');
        const info: any = {
            id: 't-' + Math.random().toString(36).slice(2, 10),
            mode: mode === 'countup' ? 'countup' : 'countdown',
            label: String(label || '').slice(0, 60),
            startMs: Date.now(),
            endMs: 0,
        };
        if (info.mode === 'countdown') {
            info.endMs = info.startMs + Math.max(1, Math.round(Number(seconds) || 0)) * 1000;
            info._h = setTimeout(() => {
                mockTimerStore.delete(info.id);
                mockRt.EventsEmit('ai-timer-fired', {id: info.id, mode: info.mode, label: info.label, startMs: info.startMs, endMs: info.endMs});
            }, Math.max(1, Math.round(Number(seconds) || 0)) * 1000);
        }
        mockTimerStore.set(info.id, info);
        return {list: mockTimerList(), created: {...info, _h: undefined}};
    },
    async StopTimer(id: any) {
        const info = mockTimerStore.get(id);
        const found = !!info;
        if (found) {
            if (info._h) clearTimeout(info._h);
            mockTimerStore.delete(info.id);
            setTimeout(() => mockRt.EventsEmit('ai-timer-stopped', {id: info.id, mode: info.mode, label: info.label, startMs: info.startMs, endMs: info.endMs}), 0);
        }
        return {
            list: mockTimerList(),
            stopped: info ? {id: info.id, mode: info.mode, label: info.label, startMs: info.startMs, endMs: info.endMs} : {id: String(id || ''), mode: '', label: '', startMs: 0, endMs: 0},
            found,
        };
    },
    async ListTimers() { return mockTimerList(); },
    async StructureDir(dir: any) {
        const norm = String(dir || '').replace(/\/+$/, '');
        const ignored = new Set(['.git', '__pycache__']);
        const lines = [norm.split('/').pop() || norm];
        const walk = (path: any, prefix: any) => {
            const entries = (mockTree[path] || []).filter((entry: any) => !ignored.has(entry.name)).slice();
            entries.sort((a: any, b: any) => {
                if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
                return a.name.localeCompare(b.name, 'zh-CN', {numeric: true, sensitivity: 'base'});
            });
            entries.forEach((entry: any, index: any) => {
                const last = index === entries.length - 1;
                lines.push(prefix + (last ? '└── ' : '├── ') + entry.name);
                if (entry.isDir) walk(entry.path, prefix + (last ? '    ' : '│   '));
            });
        };
        walk(norm, '');
        window.__mockStructuredDir = lines.join('\n');
        return window.__mockStructuredDir;
    },
    async ExportStructureDir(dir: any) {
        const text = await this.StructureDir(dir);
        const name = (String(dir || '').replace(/\/+$/, '').split('/').pop() || '目录') + '-目录结构.txt';
        // 浏览器 mock 没有系统保存对话框，用 prompt 模拟选择路径（测试可通过 __mockExportPath 指定）
        let path;
        if (window.__mockExportPath !== undefined) path = window.__mockExportPath;
        else path = window.prompt('导出结构化目录到（模拟路径）', 'mock://' + name);
        if (path == null || !String(path).trim()) return '';
        path = String(path).trim();
        await this.SaveFile(path, text, 'lf', false, 'utf-8');
        return path;
    },
    async ReadDir(path: any, limit: any) {
        const key = String(path || '').replace(/\/+$/, '');
        let entries = mockTree[key];
        if (!entries) throw new Error('目录不存在');
        if (mockScenario.has('many') && key === 'mock://samples') {
            const many = Array.from({length: 240}, (_, i) => {
                const name = 'data-' + String(i + 1).padStart(3, '0') + '.json';
                return {name, path: 'mock://samples/' + name, isDir: false};
            });
            entries = entries.concat(many);
        }
        const cap = limit > 0 ? limit : 1000;
        return {entries: entries.slice(0, cap), truncated: entries.length > cap, mtime: 0};
    },
    async ReadDirTree(path: any, depth: any) {
        // 与 app_fs.go ReadDirTree 同语义的 mock：跳过垃圾目录、400 项预算、深度钳 1–8
        const key = String(path || '').replace(/\/+$/, '');
        if (!mockTree[key]) throw new Error('目录不存在');
        const skip = new Set(['.git', '.svn', '.hg', '.idea', '.vscode', 'node_modules', '__pycache__']);
        const maxDepth = Math.max(1, Math.min(8, Math.round(Number(depth) || 1)));
        let budget = 400;
        let total = 0;
        let truncated = false;
        const walk = (dir: any, remaining: any) => {
            const node: any = {name: dir.split('/').pop() || dir, isDir: true, children: []};
            if (remaining <= 0) return node;
            const entries = mockTree[dir];
            if (!entries) return node;
            const sorted = entries.slice().sort((a: any, b: any) => ((b.isDir ? 1 : 0) - (a.isDir ? 1 : 0)) || a.name.localeCompare(b.name));
            for (const entry of sorted) {
                if (entry.isDir && skip.has(entry.name)) continue;
                if (budget <= 0) {
                    node.omitted = true;
                    truncated = true;
                    return node;
                }
                budget -= 1;
                total += 1;
                const child: any = {name: entry.name, isDir: !!entry.isDir};
                if (!entry.isDir) child.size = 128;
                node.children.push(child);
                if (entry.isDir) {
                    const sub = walk(entry.path, remaining - 1);
                    child.children = sub.children;
                    child.omitted = sub.omitted;
                }
            }
            return node;
        };
        const root = walk(key, maxDepth);
        return {root, depth: maxDepth, total, truncated};
    },
    async DirMtime(path: any) {
        const key = String(path || '').replace(/\/+$/, '');
        if (!mockTree[key]) throw new Error('目录不存在');
        return 0;
    },
    async CreateEntry(dir: any, name: any, isDir: any) {
        const key = String(dir || '').replace(/\/+$/, '');
        const entries = mockTree[key];
        if (!entries) throw new Error('目录不存在');
        const clean = String(name || '').trim();
        if (!clean) throw new Error('名称不能为空');
        if (/[\\/]/.test(clean)) throw new Error('名称不能包含路径分隔符');
        if (entries.some((e: any) => e.name.toLowerCase() === clean.toLowerCase())) throw new Error('“' + clean + '”已存在');
        const path = key + '/' + clean;
        entries.push({name: clean, path, isDir: !!isDir});
        if (isDir) mockTree[path] = [];
        else (window.__mockCreated || (window.__mockCreated = {}))[path] = true;
        return path;
    },
    async RenameEntry(path: any, newName: any) {
        const clean = String(newName || '').trim();
        if (!clean) throw new Error('名称不能为空');
        if (/[\\/]/.test(clean)) throw new Error('名称不能包含路径分隔符');
        const slash = path.lastIndexOf('/');
        const parent = path.slice(0, slash);
        const entries = mockTree[parent];
        if (!entries) throw new Error('目录不存在');
        const index = entries.findIndex((e: any) => e.path === path);
        if (index < 0) throw new Error('文件不存在');
        if (entries[index].name === clean) return path;
        if (entries.some((e: any) => e.path !== path && e.name.toLowerCase() === clean.toLowerCase())) {
            throw new Error('“' + clean + '”已存在');
        }
        const target = parent + '/' + clean;
        const wasDir = entries[index].isDir;
        entries[index] = {name: clean, path: target, isDir: wasDir};
        if (wasDir) {
            const moved: Record<string, any> = {};
            for (const [key, value] of Object.entries(mockTree)) {
                if (key !== path && !key.startsWith(path + '/')) continue;
                moved[target + key.slice(path.length)] = value.map((entry) => ({
                    ...entry,
                    path: target + entry.path.slice(path.length),
                }));
                delete mockTree[key];
            }
            Object.assign(mockTree, moved);
        }
        if (window.__mockCreated && window.__mockCreated[path]) {
            window.__mockCreated[target] = true;
            delete window.__mockCreated[path];
        }
        return target;
    },
    async SuggestCopyName(dir: any, name: any, isDir: any) {
        const key = String(dir || '').replace(/\/+$/, '');
        const entries = mockTree[key];
        if (!entries) throw new Error('目录不存在');
        if (!entries.some((e: any) => e.name.toLowerCase() === String(name).toLowerCase())) return name;
        let stem = name;
        let ext = '';
        if (!isDir) {
            const dot = name.lastIndexOf('.');
            if (dot > 0) {
                stem = name.slice(0, dot);
                ext = name.slice(dot);
            }
        }
        for (let i = 1; i <= 500; i++) {
            const candidate = stem + (i === 1 ? ' - 副本' : ' - 副本 ' + i) + ext;
            if (!entries.some((e: any) => e.name.toLowerCase() === candidate.toLowerCase())) return candidate;
        }
        throw new Error('无法生成可用的名称');
    },
    async CopyEntry(src: any, destDir: any, name: any) {
        const key = String(destDir || '').replace(/\/+$/, '');
        if (!mockTree[key]) throw new Error('目录不存在');
        const found = mockFindEntry(src);
        if (!found) throw new Error('源文件不存在');
        if (mockTree[key].some((e: any) => e.name.toLowerCase() === String(name).toLowerCase())) throw new Error('“' + name + '”已存在');
        return mockPasteNode(found.entry, key, name);
    },
    async MoveEntry(src: any, destDir: any, name: any) {
        const key = String(destDir || '').replace(/\/+$/, '');
        if (!mockTree[key]) throw new Error('目录不存在');
        const found = mockFindEntry(src);
        if (!found) throw new Error('源文件不存在');
        if (mockTree[key].some((e: any) => e.name.toLowerCase() === String(name).toLowerCase())) throw new Error('“' + name + '”已存在');
        const target = mockPasteNode(found.entry, key, name);
        mockDropPath(src);
        return target;
    },
    async DeleteEntry(path: any) {
        const key = String(path || '').replace(/\/+$/, '');
        if (!mockFindEntry(key)) throw new Error('文件不存在');
        mockDropPath(key);
    },
    // AI delete_path 专用（真实后端进系统回收站；mock 内存 FS 直接移除，语义一致）
    async DeleteEntryRecycle(path: any) {
        return this.DeleteEntry(path);
    },
    // 彻底删除通道（真实后端不进回收站；mock 内存 FS 无回收站概念，行为一致）
    async DeleteEntryPermanent(path: any) {
        return this.DeleteEntry(path);
    },
    async RestoreEntry(path: any) {
        // mock 后端是内存文件系统，没有系统回收站可还原
        throw new Error('调试模式不支持从回收站还原：' + String(path || ''));
    },
    async SearchWorkspace(root: any, query: any, caseSensitive: any, maxResults: any) {
        const text = String(query == null ? '' : query);
        const limit = Math.max(1, Math.min(Number(maxResults) || 400, 1000));
        const hits: any[] = [];
        if (!text) return {hits, truncated: false, files: 0};
        const needle = caseSensitive ? text : text.toLowerCase();
        let files = 0;
        for (const item of Object.values(mockFiles) as any[]) {
            files++;
            const lines = String(item.content || '').split('\n');
            for (let i = 0; i < lines.length && hits.length < limit; i++) {
                const line = lines[i].replace(/\r$/, '');
                if (!line) continue;
                const hay = caseSensitive ? line : line.toLowerCase();
                let from = 0;
                while (hits.length < limit) {
                    const idx = hay.indexOf(needle, from);
                    if (idx < 0) break;
                    hits.push({
                        path: mockDir + item.name,
                        name: item.name,
                        dir: 'samples',
                        line: i + 1,
                        column: idx + 1,
                        length: text.length,
                        preview: line,
                        matchStart: idx,
                        matchEnd: idx + text.length,
                    });
                    from = idx + Math.max(1, needle.length);
                }
            }
        }
        return {hits, truncated: hits.length >= limit, files};
    },
    async SearchWorkspaceFuzzy(root: any, query: any, caseSensitive: any, maxResults: any) {
        const text = String(query == null ? '' : query);
        const limit = Math.max(1, Math.min(Number(maxResults) || 400, 1000));
        const hits: any[] = [];
        if (!text) return {hits, truncated: false, files: 0};
        const needle = caseSensitive ? text : text.toLowerCase();
        const pushHit = (item: any, lineNo: any, line: any, start: any, end: any) => hits.push({
            path: mockDir + item.name,
            name: item.name,
            dir: 'samples',
            line: lineNo,
            column: start + 1,
            length: end - start,
            preview: line,
            matchStart: start,
            matchEnd: end,
        });
        let files = 0;
        for (const item of Object.values(mockFiles) as any[]) {
            files++;
            const lines = String(item.content || '').split('\n');
            for (let i = 0; i < lines.length && hits.length < limit; i++) {
                const line = lines[i].replace(/\r$/, '');
                if (!line) continue;
                const hay = caseSensitive ? line : line.toLowerCase();
                const before = hits.length;
                let from = 0;
                while (hits.length < limit) {
                    const idx = hay.indexOf(needle, from);
                    if (idx < 0) break;
                    pushHit(item, i + 1, line, idx, idx + needle.length);
                    from = idx + Math.max(1, needle.length);
                }
                // 整行没有字面命中时才做子序列匹配（与 Go 侧一致），每行至多一条
                if (hits.length === before) {
                    const [start, end] = mockFuzzyWindow(line, text, caseSensitive);
                    if (start >= 0) pushHit(item, i + 1, line, start, end);
                }
            }
        }
        return {hits, truncated: hits.length >= limit, files};
    },
    async SearchWorkspaceFiltered(root: any, query: any, caseSensitive: any, maxResults: any, pattern: any) {
        const pat = String(pattern || '').trim();
        // mock 里文件都在 samples 一层，先取大窗再按通配过滤即可
        const res = await this.SearchWorkspace(root, query, caseSensitive, 1000);
        const hits = pat ? (res.hits || []).filter((hit: any) => mockGlobMatch(pat, hit.name || '', hit.name || '')) : (res.hits || []);
        const limit = Math.max(1, Math.min(Number(maxResults) || 400, 1000));
        return {hits: hits.slice(0, limit), truncated: !!res.truncated || hits.length > limit, files: res.files || 0};
    },
    // 与 Go SearchWorkspaceAdvanced 同参数面的 mock：dev 模式下 AI 调高级搜索不会崩，
    // 且 regex / wholeWord / excludePattern / outputMode / context / maxResults / includeIgnored 的行为可调试。
    // includeIgnored：mockFiles 都是样本文件、无目录忽略表，接收参数但无需过滤（对齐参数面）。
    async SearchWorkspaceAdvanced(root: any, query: any, opts: any = {}) {
        const text = String(query == null ? '' : query);
        // 分页：offset/limit 与 Go 同口径；旧 maxResults 作为 limit 兼容别名。
        const legacy = Number(opts.maxResults);
        const limitRaw = Number(opts.limit) || (Number.isFinite(legacy) && legacy > 0 ? legacy : 50);
        const limit = Math.max(1, Math.min(limitRaw, 1000));
        const offset = Math.max(0, Number(opts.offset) || 0);
        if (!text) return {hits: [], truncated: false, files: 0, total: 0, returned: 0, offset};
        const caseSensitive = !!opts.caseSensitive;
        const context = Math.max(0, Math.min(Number(opts.context) || 0, 3));
        const mode = ['content', 'files', 'count'].includes(opts.outputMode) ? opts.outputMode : 'content';
        let re = null;
        if (opts.regex) {
            let src = text;
            if (opts.wholeWord) src = '\\b(?:' + src + ')\\b';
            try {
                re = new RegExp(src, caseSensitive ? '' : 'i');
            } catch (e) {
                throw new Error('正则表达式无效：' + (e as any).message);
            }
        }
        const needle = caseSensitive ? text : text.toLowerCase();
        const isWord = (ch: any) => !!ch && /[\w\u0080-\uffff]/.test(ch);
        const hits: any[] = [];
        let files = 0;
        // fileOnly：root 是单个文件时只扫该文件（与真实 Go 后端同语义）
        const fileOnlyName = opts.fileOnly ? String(root || '').split('/').pop() : '';
        for (const item of Object.values(mockFiles) as any[]) {
            const name = String(item.name || '');
            if (opts.fileOnly && name !== fileOnlyName) continue;
            if (opts.pattern && !mockGlobMatch(opts.pattern, name, name)) continue;
            if (opts.excludePattern && mockGlobMatch(opts.excludePattern, name, name)) continue;
            files++;
            const lines = String(item.content || '').split('\n').map((line) => line.replace(/\r$/, ''));
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i];
                if (!line) continue;
                const spans = [];
                if (re) {
                    re.lastIndex = 0;
                    let m;
                    while ((m = re.exec(line)) !== null) {
                        spans.push([m.index, m.index + m[0].length]);
                        if (!m[0]) re.lastIndex++;
                    }
                } else {
                    const hay = caseSensitive ? line : line.toLowerCase();
                    let from = 0;
                    while (from <= hay.length) {
                        const idx = hay.indexOf(needle, from);
                        if (idx < 0) break;
                        const end = idx + needle.length;
                        if (!opts.wholeWord || (!isWord(line[idx - 1]) && !isWord(line[end]))) spans.push([idx, end]);
                        from = idx + Math.max(1, needle.length);
                    }
                }
                for (const [start, end] of spans) {
                    const before = [];
                    const after = [];
                    for (let n = i - context; n < i; n++) if (n >= 0) before.push({line: n + 1, text: lines[n]});
                    for (let n = i + 1; n <= i + context && n < lines.length; n++) after.push({line: n + 1, text: lines[n]});
                    hits.push({
                        path: mockDir + name,
                        name,
                        dir: 'samples',
                        line: i + 1,
                        column: start + 1,
                        length: end - start,
                        preview: line,
                        matchStart: start,
                        matchEnd: end,
                        before,
                        after,
                    });
                }
            }
        }
        const total = hits.length;
        const page = hits.slice(offset, offset + limit);
        const result: any = {hits: page, truncated: total > offset + limit, files, total, returned: page.length, offset};
        if (mode === 'files') {
            // 与 Go applyPagination 同口径：先对全量命中去重成文件清单，再按 offset/limit 切文件。
            const allFiles = [...new Set(hits.map((hit) => hit.path))];
            result.fileList = allFiles.slice(offset, offset + limit);
            result.total = allFiles.length;
            result.returned = result.fileList.length;
            result.hits = [];
        } else if (mode === 'count') {
            const index = new Map();
            for (const hit of hits) index.set(hit.path, (index.get(hit.path) || 0) + 1);
            const allCounts = [...index].map(([path, count]) => ({path, count}));
            result.counts = allCounts.slice(offset, offset + limit);
            result.total = allCounts.length;
            result.returned = result.counts.length;
            result.hits = [];
        }
        return result;
    },
    // 与 Go Searcher.CancelSearch 对齐：dev mock 无后台任务，恒返回 false（幂等、不抛错）。
    async CancelSearch(requestID: any) { return false; },
    async FindFiles(root: any, pattern: any, maxResults: any) {
        const pat = String(pattern || '*').trim() || '*';
        const limit = Math.max(1, Math.min(Number(maxResults) || 300, 1000));
        const files = [];
        for (const item of Object.values(mockFiles) as any[]) {
            const name = String(item.name || '');
            if (!mockGlobMatch(pat, name, name)) continue;
            files.push({path: name, name, dir: '', size: String(item.content || '').length});
            if (files.length >= limit) break;
        }
        files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        return {files, truncated: files.length >= limit, scanned: Object.keys(mockFiles).length};
    },
    
    
    async SaveFileDialog(name: any) { return 'mock://' + (window.__mockSaveDialogName || name); },
    async ShowSaveFileDialog(title: any, defaultName: any, filter: any) {
        return 'mock://' + (window.__mockExportName || defaultName || 'export.json');
    },
    async ShowOpenFileDialog(title: any, filter: any) {
        return window.__mockOpenDialogPath || 'mock://import-ai-config.json';
    },
    async ExportDebugConsoleLog(defaultName: any, content: any) {
        const path = 'mock://' + (window.__mockExportName || defaultName || 'debug-console.log');
        window.__mockWrites = window.__mockWrites || {};
        window.__mockWrites[path] = String(content == null ? '' : content);
        window.__mockSaves = (window.__mockSaves || []).concat([{path, content, eol: 'lf', hasBom: false, enc: 'utf-8'}]);
        window.__mockLastSavePath = path;
        return path;
    },
    async SaveFile(path: any, content: any, eol: any, hasBom: any, enc: any) {
        window.__mockLastSaveEnc = enc;
        window.__mockLastSavePath = path;
        window.__mockSaves = (window.__mockSaves || []).concat([{path, content, eol, hasBom, enc}]);
        window.__mockWrites = window.__mockWrites || {};
        window.__mockWrites[path] = String(content == null ? '' : content);
        try {
            const idx = String(path).lastIndexOf('/');
            const dir = idx > 0 ? String(path).slice(0, idx) : '';
            const name = idx > 0 ? String(path).slice(idx + 1) : String(path);
            if (dir && mockTree[dir] && !mockTree[dir].some((entry: any) => entry.name === name)) {
                mockTree[dir].push({name, path, isDir: false});
            }
        } catch (e) {}
        localStorage.setItem(MOCK_SAVE_KEY, content);
    },
    // .cadt/** 内务文件的原子落盘（真实后端走临时文件 + fsync + 替换）；
    // mock 复用 SaveFile 的记录语义，另记一条原子写清单供测试断言。
    async SaveFileAtomic(path: any, content: any, eol: any, hasBom: any, enc: any) {
        await this.SaveFile(path, content, eol, hasBom, enc);
        window.__mockAtomicSaves = (window.__mockAtomicSaves || []).concat([{path, content, eol, hasBom, enc}]);
    },
    async SetDirty(flag: any) {},
    async SetWindowBg(r: any, g: any, b: any) { window.__mockWindowBg = [r, g, b]; },
    async GetOpenMode() {
        if (!window.__mockOpenMode) window.__mockOpenMode = 'tab';
        return window.__mockOpenMode;
    },
    async SetOpenMode(mode: any) { window.__mockOpenMode = mode; },
    async GetOnboarding() {
        // 忽略原因：mock 只在浏览器调试里用，localStorage 读失败等同于「没走过向导」，
        // 走默认值即可，不值得打断调试。
        try {
            const raw = localStorage.getItem('__mockOnboarding');
            if (raw) return JSON.parse(raw);
        } catch (e) {
            return {done: false};
        }
        return {done: false};
    },
    async SetOnboarding(mode: any) {
        // 忽略原因：同上，写不进去就当作 mock 每次启动都弹向导，不影响功能验证。
        try {
            localStorage.setItem('__mockOnboarding', JSON.stringify({done: true, mode: mode || '', at: new Date().toISOString()}));
        } catch (e) {
            console.warn('[mock] onboarding 写入失败', e);
        }
    },
    async GetAutoStartState() {
        return {supported:true,enabled:mockAutoStart,registered:mockAutoStart,blocked:false,path:''};
    },
    async SetAutoStart(on: boolean) {
        mockAutoStart=on;
        return {supported:true,enabled:on,registered:on,blocked:false,path:''};
    },
    async GetCloseAction() {
        if (!window.__mockCloseAction) window.__mockCloseAction = 'ask';
        return window.__mockCloseAction;
    },
    async SetCloseAction(action: any) { window.__mockCloseAction = action === 'tray' || action === 'ask' ? action : 'exit'; },
    async MinimizeToTray() { window.__mockMinimizeToTray = (window.__mockMinimizeToTray || 0) + 1; return true; },
    async QuitApp() { this._calls.push('quit-app'); },
    async ForceQuitAll() { window.__mockForceQuitAll = (window.__mockForceQuitAll || 0) + 1; },
    // --quit 优雅退出的窗口 ack（真实后端按窗口名去重；mock 记数即可）
    // DEV 不持有原生退出尝试，不能伪造持仓窗口批准。
    async MemoCloseVote(_id: string, _status: string) { return false; },
    // DEV 不持有原生设置退出审查；未建立真实原生关闭合同前拒绝所有设置票。
    async SettingsSaveVote(_id: string, _status: string) { return false; },
    // DEV 不建立原生窗口设置账本；仅记录上报形状，不构成持仓证明。
    async SettingsCloseLedger(_generation: string, _revision: number, _present: boolean) { return false; },
    async AppGracefulQuitAck(_round: string) { window.__mockGracefulQuitAck = (window.__mockGracefulQuitAck || 0) + 1; },
    async GetIntegrationStatus() {
        if (!window.__mockIntegration) {
            window.__mockIntegration = {fileAssoc: false, contextMenu: false};
        }
        return {
            executable: 'D:\\Tools\\CaDt-DataLens.exe',
            pathRegistered: !!(window.__mockIntegration && window.__mockIntegration.pathCmd),
            fileAssoc: !!window.__mockIntegration.fileAssoc,
            contextMenu: !!window.__mockIntegration.contextMenu,
        };
    },
    async SetPathRegistered(enabled: any) {
        if (!window.__mockIntegration) {
            window.__mockIntegration = {fileAssoc: false, contextMenu: false};
        }
        window.__mockIntegration.pathCmd = !!enabled;
    },
    async SetFileAssociation(enabled: any) {
        if (!window.__mockIntegration) {
            window.__mockIntegration = {fileAssoc: false, contextMenu: false};
        }
        window.__mockIntegration.fileAssoc = !!enabled;
    },
    async SetContextMenu(enabled: any) {
        if (!window.__mockIntegration) {
            window.__mockIntegration = {fileAssoc: false, contextMenu: false};
        }
        window.__mockIntegration.contextMenu = !!enabled;
    },
    async GetAgentSkillStatus() {
        if (!window.__mockSkill) {
            window.__mockSkill = {registered: false};
        }
        return {
            home: 'C:\\Users\\demo',
            targets: [
                {dir: 'C:\\Users\\demo\\.agents\\skills', registered: !!window.__mockSkill.registered},
                {dir: 'C:\\Users\\demo\\.claude\\skills', registered: !!window.__mockSkill.registered},
            ],
        };
    },
    async SetAgentSkill(enabled: any) {
        if (!window.__mockSkill) {
            window.__mockSkill = {registered: false};
        }
        window.__mockSkill.registered = !!enabled;
    },
    async TermCreate(cols: any, rows: any, shell: any, cwd: any) {
        window.__mockTermSeq = (window.__mockTermSeq || 0) + 1;
        const id = 'term-' + window.__mockTermSeq;
        const usedShell = shell || 'pwsh';
        window.__mockTermIds = (window.__mockTermIds || []).concat([id]);
        window.__mockTermShells = window.__mockTermShells || {};
        window.__mockTermShells[id] = usedShell;
        window.__mockTermLogs = window.__mockTermLogs || {};
        window.__mockTermPush = window.__mockTermPush || {};
        let end = 0;
        const push = (data: any) => {
            end += new TextEncoder().encode(data).length;
            window.__mockTermLogs[id] = String(window.__mockTermLogs[id] || '') + data;
            if (rt && rt.EventsEmit) rt.EventsEmit('term-out', {id, data, end: String(end)});
        };
        window.__mockTermPush[id] = push;
        setTimeout(() => {
            push('CaDt-DataLens 模拟终端（开发预览）\r\nPS ' + (cwd || 'C:\\') + '> ');
        }, 200);
        return {id, shell: usedShell};
    },
    async TermWrite(id: any, data: any) {
        const push = (window.__mockTermPush || {})[id];
        if (!push || !data) return;
        // 带回车 = 执行一行：回显命令并给一句模拟结果（AI 的 terminal send/read 在 dev 下可用）
        if (data.includes('\r') || data.includes('\n')) {
            const command = data.replace(/[\r\n]+$/, '');
            push((command || '') + '\r\n[mock] 执行：' + (command || '') + '\r\nPS > ');
        } else {
            push(data);
        }
    },
    async TermRead(id: any, maxChars: any, since: any) {
        const text = String((window.__mockTermLogs || {})[id] || '');
        const limit = Math.max(1, Math.min(Number(maxChars) || 4000, 20000));
        const total = text.length;
        const wantSince = Number(since);
        if (Number.isFinite(wantSince) && wantSince >= 0) {
            const start = Math.max(0, Math.min(Math.floor(wantSince), total));
            const end = Math.min(total, start + limit);
            return {
                id,
                shell: String((window.__mockTermShells || {})[id] || 'pwsh'),
                cwd: '',
                text: text.slice(start, end),
                truncated: false,
                exited: false,
                exitCode: 0,
                bytes: total,
                start,
                end,
                missed: 0,
                busy: false,
            };
        }
        const truncated = text.length > limit;
        const start = truncated ? text.length - limit : 0;
        return {
            id,
            shell: String((window.__mockTermShells || {})[id] || 'pwsh'),
            cwd: '',
            text: text.slice(start),
            truncated,
            exited: false,
            exitCode: 0,
            bytes: total,
            start,
            end: total,
            missed: 0,
            busy: false,
        };
    },
    async TermList() {
        const logs = window.__mockTermLogs || {};
        return (window.__mockTermIds || []).map((id: any) => {
            const text = String(logs[id] || '');
            const lines = text.split(/\r?\n/).filter((line) => line.trim());
            return {
                id,
                shell: String((window.__mockTermShells || {})[id] || 'pwsh'),
                cwd: '',
                exited: false,
                exitCode: 0,
                bytes: text.length,
                last: (lines[lines.length - 1] || '').slice(-160),
            };
        });
    },
    async PopOutTerminal(id: any) { this._calls.push('popout-terminal:' + id); },
    async IsTerminalWindow() { return !!window.__mockTerminalWindow; },
    async GetStartupTermID() { return window.__mockTerminalTermId || ''; },
    // 辅助独立窗（便签/会话监控/文件对比，aux_windows.go）：dev 浏览器调试按普通窗口处理，
    // 弹出动作只记调用；要调试窗口形态本身请用真实 exe。
    async GetAuxWindowKind() { return window.__mockAuxWindowKind || ''; },
    async PopOutMemo(scope: any, workspace: any) { this._calls.push('popout-memo:' + scope + ':' + (workspace || '')); },
    async PopOutSession(sessionId: any, kind: any, workspace: any) { this._calls.push('popout-session:' + kind + ':' + sessionId); },
    async OpenDiffWindow(pathA: any, pathB: any) { this._calls.push('open-diff:' + pathA + '|' + pathB); },
    async GetSingleFileLaunchMode() {return localStorage.getItem('mock-single-file-launch')==='light'?'light':'full';},
    async SetSingleFileLaunchMode(mode: string) {localStorage.setItem('mock-single-file-launch',mode==='light'?'light':'full');},
    async WindowRoutesReady() {return;},
    async ManageLightEditor(action:string,_windowId:string,_path:string,_line:number,_column:number,_expectedDocument:number) {
        return action==='list_light_windows'?{status:'listed',windows:[]}:{status:'unconfirmed'};
    },
    async OpenLightEditor(path: string) { this._calls.push('light-editor:' + path); },
    async LightEditor(_cmd: string, _generation: number, _revision: number, _text: string) {
        throw new Error('请在原生窗口使用轻量编辑');
    },
    async OpenLightView(path: any) { this._calls.push('open-light:' + path); },
    async OpenLivePreview(path: any) { this._calls.push('open-preview:' + path); },
    async GetStartupMemo() { return (window.__mockAuxWindowKind === 'memo' || globalThis.location?.pathname === '/memo.html') ? {scope: 'global', workspace: ''} : null; },
    async GetStartupMonitorSession() {
        return globalThis.location?.pathname === '/monitor.html'
            ? {sessionId: 'monitor-demo', kind: 'session', origin: 'main', workspace: ''} : null;
    },
    async GetStartupDiff() {
        if (globalThis.location?.pathname === '/diff.html') return {left: mockDir + 'sample.json', right: mockDir + 'sample.yaml'};
        return null;
    },
    async GetStartupLight() {
        if (globalThis.location?.pathname === '/light-view.html') return {path: mockDir + 'sample.json'};
        return window.__mockAuxWindowKind === 'light' ? {path: ''} : null;
    },
    async GetStartupPreview() {
        if (globalThis.location?.pathname === '/preview.html') return {path: mockDir + 'notes.md', origin: 'main'};
        return window.__mockAuxWindowKind === 'preview' ? {path: '', origin: ''} : null;
    },
    async PeerRoomCreate(title: string,names: string[]) { return mockPeer.PeerRoomCreate(title,names); },
    async PeerRooms() { return mockPeer.PeerRooms(); },
    async PeerSend(command: PeerCommand) { return mockPeer.PeerSend(command); },
    async PeerSnapshot(room: string,after: number) { return mockPeer.PeerSnapshot(room,after); },
    async PeerStop(room: string,id: string) { return mockPeer.PeerStop(room,id); },
    // 群讨论租约（multi-instance-sync P6）：mock 恒成功（dev 单窗口）
    async GroupLeaseAcquire(id: any, label: any) { this._calls.push('group-lease-acquire:' + id); return {acquired: true}; },
    async GroupLeaseRelease(id: any) { this._calls.push('group-lease-release:' + id); },
    async GroupLeaseStatus(id: any) { return {acquired: false, busy: false}; },
    async WindowList() {
        return (window.__mockWindows || [{name: 'main', mode: 'main', self: '1'}]).slice();
    },
    async WindowFocusByName(name: any) { this._calls.push('focus-window:' + name); return true; },
    async IsWorkspaceOpen(dir: any) { return !!(window.__mockWorkspaceOpenDirs || []).some((d: any) => d === dir); },
    async TermResize() {},
    async TermClose() {},
    async RunCommandSync(exe: any, args: any, cwd: any, timeoutMs: any) {
        return {code: 0, stdout: '[mock] ' + exe + ' ' + (args || []).join(' ') + (cwd ? ' (cwd ' + cwd + ')' : ''), stderr: ''};
    },
    // 插件后台服务（mock）：状态存内存，供插件设置面板/服务 API 在 dev 模式调试。
    async AppServiceSync(specs: any) {
        const st = window.__mockAppServices || (window.__mockAppServices = {});
        const wanted = new Set((specs || []).map((s: any) => s.id));
        for (const id of Object.keys(st)) if (!wanted.has(id)) delete st[id];
        for (const s of specs || []) {
            if (!st[s.id]) st[s.id] = {id: s.id, state: 'stopped', pid: 0, healthOK: !s.healthURL, logs: [], spec: s};
        }
    },
    async AppServiceStart(id: any) {
        const st = window.__mockAppServices || (window.__mockAppServices = {});
        const svc = st[id] || (st[id] = {id, state: 'stopped', pid: 0, healthOK: false, logs: []});
        svc.state = 'running';
        svc.pid = 4242 + Object.keys(st).length;
        svc.healthOK = true;
        svc.logs.push('[mock] service started');
    },
    async AppServiceStop(id: any) {
        const st = window.__mockAppServices || {};
        if (st[id]) { st[id].state = 'stopped'; st[id].pid = 0; st[id].logs.push('[mock] service stopped'); }
    },
    async AppServiceStatus(id: any) {
        const st = window.__mockAppServices || {};
        const svc = st[id];
        if (!svc) return {id, state: 'stopped', pid: 0, healthOK: false};
        return {id: svc.id, state: svc.state, pid: svc.pid, healthOK: svc.healthOK};
    },
    async AppServiceList() {
        const st: Record<string, any> = window.__mockAppServices || {};
        return Object.values(st).map((s) => ({id: s.id, state: s.state, pid: s.pid, healthOK: s.healthOK}));
    },
    async AppServiceLogs(id: any) {
        const st = window.__mockAppServices || {};
        return st[id] ? [...st[id].logs] : [];
    },
    async GetEnvVars() {
        if (!window.__mockEnvVars) {
            window.__mockEnvVars = {
                encrypted: true,
                supported: true,
                vars: [{name: 'DEMO_API_KEY', value: 'sk-demo-123', description: '演示密钥（mock）', enabled: true}],
            };
        }
        return JSON.parse(JSON.stringify(window.__mockEnvVars));
    },
    async SetEnvVars(vars: any) {
        if (!window.__mockEnvVars) window.__mockEnvVars = {encrypted: true, vars: []};
        window.__mockEnvVars.vars = JSON.parse(JSON.stringify(vars || []));
        return null;
    },
    async SetEnvVarEncrypted(on: any) {
        if (!window.__mockEnvVars) window.__mockEnvVars = {encrypted: false, vars: []};
        window.__mockEnvVars.encrypted = !!on;
        return null;
    },
    async AIRunShellCommand(command: any, cwd: any, timeoutMs: any, runId: any, shell: any) {
        (window.__mockShellLog || (window.__mockShellLog = [])).push({command, cwd, timeoutMs, shell});
        await new Promise((resolve) => setTimeout(resolve, 200));
        // 显式 shell 时如实回显该 shell（与真后端一致：指定了就一定用它）
        const explicit = mockShellLabel(shell);
        return {
            shell: explicit || 'Git Bash',
            exe: explicit === 'PowerShell 7' ? 'C:/Program Files/PowerShell/7/pwsh.exe'
                : explicit === 'Windows PowerShell' ? 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'
                    : explicit === 'Command Prompt' ? 'C:/Windows/System32/cmd.exe'
                        : 'C:/Program Files/Git/bin/bash.exe',
            code: 0,
            stdout: '[mock] ' + command + (cwd ? '\n(cwd ' + cwd + ')' : ''),
            stderr: '',
            timedOut: false,
            durationMs: 200,
        };
    },
    async AIRunShellCommandConfined(command: any, cwd: any, timeoutMs: any, runId: any, mode: any, workspaceRoot: any, shell: any) {
        (window.__mockShellLog || (window.__mockShellLog = [])).push({command, cwd, timeoutMs, mode, workspaceRoot, shell});
        await new Promise((resolve) => setTimeout(resolve, 200));
        const sandboxed = mode !== 'danger-full-access';
        const explicit = mockShellLabel(shell);
        return {
            // 沙箱档的 shell 是 PowerShell（Git Bash 在受限令牌下起不来），如实回显
            shell: sandboxed ? (explicit || 'PowerShell 7') : (explicit || 'Git Bash'),
            exe: sandboxed ? 'C:/Program Files/PowerShell/7/pwsh.exe' : 'C:/Program Files/Git/bin/bash.exe',
            code: 0,
            stdout: '[mock] ' + command + (cwd ? '\n(cwd ' + cwd + ')' : ''),
            stderr: '',
            timedOut: false,
            durationMs: 200,
            ...(sandboxed ? {sandboxMode: mode, enforcement: 'partial', tempDir: 'C:/Temp/cadt-sandbox-mock'} : {}),
        };
    },
    async SandboxScan(root: any) {
        return {root, workspaceSid: 'S-1-4-1001-2002', granted: false, denyPresent: false, labeled: false};
    },
    async SandboxRevoke(root: any) {
        // mock 里没有真实 ACL：直接回一个「已清空」的状态
        return {root, workspaceSid: 'S-1-4-1001-2002', granted: false, denyPresent: false, labeled: false};
    },
    async AICommandStart(command: any, cwd: any, shell: any) {
        const jobs = window.__mockBgJobs || (window.__mockBgJobs = new Map());
        const id = 'bg-mock-' + nextMockBgSeq();
        const job: any = {id, state: 'running', code: null, output: [], startedAtMs: Date.now()};
        jobs.set(id, job);
        const emit = (name: any, data: any) => {
            if (rt && rt.EventsEmit) rt.EventsEmit(name, data);
        };
        setTimeout(() => {
            const line = '[mock] $ ' + command + (cwd ? '  (cwd ' + cwd + ')' : '');
            job.output.push(line);
            emit('cmd-out', {id, stream: 'out', data: line});
        }, 60);
        for (let i = 1; i <= 3; i++) {
            setTimeout(() => {
                if (job.state !== 'running') return;
                const line = '[mock] line ' + i + ' / ' + command;
                job.output.push(line);
                emit('cmd-out', {id, stream: 'out', data: line});
            }, 60 + i * 220);
        }
        setTimeout(() => {
            if (job.state !== 'running') return;
            job.state = 'exited';
            job.code = 0;
            emit('cmd-exit', {id, code: '0'});
        }, 950);
        return {jobId: id, shell: mockShellLabel(shell) || 'Git Bash'};
    },
    async AICommandStartConfined(command: any, cwd: any, mode: any, workspaceRoot: any, shell: any) {
        // 沙箱档的后台作业：结构与 AICommandStart 相同，额外回显档位与写根
        const started = await this.AICommandStart(command, cwd, shell);
        const sandboxed = mode !== 'danger-full-access';
        if (!sandboxed) return started;
        return {
            ...started,
            shell: mockShellLabel(shell) || 'PowerShell 7',
            sandboxMode: mode,
            enforcement: 'partial',
            tempDir: 'C:/Temp/cadt-sandbox-mock',
            workspaceRoot,
        };
    },
    async AICommandStatus(jobId: any, since: any) {
        const jobs = window.__mockBgJobs || (window.__mockBgJobs = new Map());
        const job = jobs.get(jobId);
        if (!job) {
            return {jobId, state: 'notfound', code: -1, durationMs: 0, output: '', cursor: 0, truncated: false, startedAtMs: 0};
        }
        const text = job.output.length ? job.output.join('\n') + '\n' : '';
        const cursor = text.length;
        return {
            jobId,
            state: job.state,
            code: job.code == null ? -1 : job.code,
            durationMs: Math.max(0, Date.now() - job.startedAtMs),
            output: since < cursor ? text.slice(since) : '',
            cursor,
            truncated: false,
            startedAtMs: job.startedAtMs,
        };
    },
    async AICommandStop(jobId: any) {
        const jobs = window.__mockBgJobs || (window.__mockBgJobs = new Map());
        const job = jobs.get(jobId);
        if (!job) {
            return {jobId, state: 'notfound', code: -1, durationMs: 0, output: '', cursor: 0, truncated: false, startedAtMs: 0};
        }
        if (job.state === 'running') {
            job.state = 'exited';
            job.code = -1;
            if (rt && rt.EventsEmit) rt.EventsEmit('cmd-exit', {id: jobId, code: '-1'});
        }
        return this.AICommandStatus(jobId, 0);
    },
    async AIScheduleList() {
        return [...(window.__mockSchedules || (window.__mockSchedules = new Map())).values()]
            .sort((a, b) => (a.nextRunAt || 0) - (b.nextRunAt || 0));
    },
    async AIScheduleCreate(input: any) {
        const store = window.__mockSchedules || (window.__mockSchedules = new Map());
        const kind = String(input.kind || 'once');
        const now = Date.now();
        const schedule = {
            id: 'sch-mock-' + nextMockSchedSeq(),
            name: String(input.name || '').trim() || String(input.prompt || '').trim().slice(0, 30) || '未命名任务',
            kind,
            at: String(input.at || ''),
            intervalMinutes: Number(input.intervalMinutes) || 0,
            cron: String(input.cron || ''),
            prompt: String(input.prompt || ''),
            sessionId: String(input.sessionId || ''),
            scope: ['inherit', 'read', 'edit', 'auto', 'full', 'chat'].includes(input.scope)
                ? (input.scope === 'chat' ? 'inherit' : input.scope) : 'inherit',
            profileId: String(input.profileId || ''),
            modelId: String(input.modelId || ''),
            enabled: true,
            createdAt: now,
            lastRunAt: 0,
            nextRunAt: kind === 'once'
                ? (input.at ? Date.parse(input.at) || now + 60000 : now + (Number(input.delayMinutes) || 1) * 60000)
                : (kind === 'interval' ? now + (Number(input.intervalMinutes) || 1) * 60000 : now + 60000),
            runCount: 0,
            maxRuns: kind === 'once' ? 1 : (Number(input.maxRuns) || 0),
            lastResult: '',
        };
        store.set(schedule.id, schedule);
        if (rt && rt.EventsEmit) rt.EventsEmit('schedules-changed', {changed: true});
        return JSON.parse(JSON.stringify(schedule));
    },
    async AIScheduleUpdate(id: any, input: any) {
        const store = window.__mockSchedules || (window.__mockSchedules = new Map());
        const schedule = store.get(id);
        if (!schedule) throw new Error('定时任务不存在：' + id);
        Object.assign(schedule, {
            name: String(input.name || '').trim() || schedule.name,
            kind: String(input.kind || schedule.kind),
            at: String(input.at || ''),
            intervalMinutes: Number(input.intervalMinutes) || 0,
            cron: String(input.cron || ''),
            prompt: String(input.prompt || schedule.prompt),
            scope: ['inherit', 'read', 'edit', 'auto', 'full', 'chat'].includes(input.scope)
                ? (input.scope === 'chat' ? 'inherit' : input.scope) : schedule.scope,
            profileId: String(input.profileId || ''),
            modelId: String(input.modelId || ''),
            maxRuns: Number(input.maxRuns) || 0,
            nextRunAt: Date.now() + 60000,
        });
        if (rt && rt.EventsEmit) rt.EventsEmit('schedules-changed', {changed: true});
        return JSON.parse(JSON.stringify(schedule));
    },
    async AIScheduleDelete(id: any) {
        const store = window.__mockSchedules || (window.__mockSchedules = new Map());
        if (!store.delete(id)) throw new Error('定时任务不存在：' + id);
        if (rt && rt.EventsEmit) rt.EventsEmit('schedules-changed', {changed: true});
        return null;
    },
    async AIScheduleToggle(id: any, enabled: any) {
        const store = window.__mockSchedules || (window.__mockSchedules = new Map());
        const schedule = store.get(id);
        if (!schedule) throw new Error('定时任务不存在：' + id);
        schedule.enabled = enabled !== false;
        if (schedule.enabled) schedule.nextRunAt = Date.now() + 60000;
        if (rt && rt.EventsEmit) rt.EventsEmit('schedules-changed', {changed: true});
        return JSON.parse(JSON.stringify(schedule));
    },
    async AIScheduleSetResult(id: any, ok: any, note: any) {
        const store = window.__mockSchedules || (window.__mockSchedules = new Map());
        const schedule = store.get(id);
        if (schedule) schedule.lastResult = (ok ? '执行成功' : '执行失败') + (note ? '：' + note : '');
        return null;
    },
    async StartCommand(id: any, exe: any, args: any) {
        setTimeout(() => {
            if (rt && rt.EventsEmit) {
                rt.EventsEmit('cmd-out', {id, stream: 'out', data: '[mock] ' + exe + ' ' + (args || []).join(' ')});
                rt.EventsEmit('cmd-exit', {id, code: '0'});
            }
        }, 150);
        return null;
    },
    async StopCommand() {},
    async BrowserOpen(id: any, url: any, profileKey: any, persist: any) {
        if (!window.__mockBrowserTabs) window.__mockBrowserTabs = new Map();
        // 与 Go 侧同口径：persist 实例不占 4 个名额；满额先淘汰最久未用、且不在 120s 宽限期内的后台实例
        const taken = () => [...window.__mockBrowserTabs.values()].filter((t: any) => !t.persist);
        if (!persist && taken().length >= 4) {
            const now = Date.now();
            const eligible = taken().filter((t: any) => {
                const place = (window.__mockBrowserPlace && window.__mockBrowserPlace.get(t.id)) || {};
                return place.place !== 'attached' && (!t.lastUsed || now - t.lastUsed >= 120000);
            }).sort((a: any, b: any) => (a.lastUsed || 0) - (b.lastUsed || 0));
            const victim = eligible[0];
            if (!victim) {
                const attached = taken().filter((t: any) => {
                    const place = (window.__mockBrowserPlace && window.__mockBrowserPlace.get(t.id)) || {};
                    return place.place === 'attached';
                }).length;
                throw new Error(attached >= taken().length
                    ? '浏览器标签页最多同时 4 个（当前 4 个都在内容区里打开着，没有可自动回收的后台实例）：请先关闭一个浏览器标签，或用 persist=true 创建不占名额的持久化浏览器'
                    : '浏览器标签页最多同时 4 个：后台的实例最近 120 秒内刚被使用过，暂不自动回收；请稍后再试，或关闭一个不需要的浏览器标签、用 persist=true 创建不占名额的持久化浏览器');
            }
            window.__mockBrowserTabs.delete(victim.id);
            if (window.__mockBrowserPlace) window.__mockBrowserPlace.delete(victim.id);
            if (rt && rt.EventsEmit) rt.EventsEmit('browser-closed', {id: victim.id, reason: 'capacity'});
        }
        const title = (url && url !== 'about:blank') ? '[mock] ' + url.replace(/^https?:\/\//, '') : '[mock] 新标签页';
        window.__mockBrowserTabs.set(id, {id, url: url || 'about:blank', title, persist: !!persist, lastUsed: Date.now()});
        // 与 Go 侧一致：创建后即离屏停靠（Show 但不在内容区），后台也能操作
        if (!window.__mockBrowserPlace) window.__mockBrowserPlace = new Map();
        window.__mockBrowserPlace.set(id, {place: 'stowed', visible: true});
        return {id, url: url || 'about:blank', title};
    },
    async BrowserNavigate(id: any, url: any) {
        const tab = window.__mockBrowserTabs && window.__mockBrowserTabs.get(id);
        if (!tab) throw new Error('浏览器标签页不存在');
        tab.url = url;
        tab.lastUsed = Date.now();
        tab.dataset.tip = '[mock] ' + url.replace(/^https?:\/\//, '');
        return null;
    },
    async BrowserGoBack(id: any) { return null; },
    async BrowserGoForward(id: any) { return null; },
    async BrowserReload(id: any) { return null; },
    async BrowserStop(id: any) { return null; },
    async BrowserState(id: any) {
        const tab = window.__mockBrowserTabs && window.__mockBrowserTabs.get(id);
        if (!tab) throw new Error('浏览器标签页不存在');
        const placeInfo = (window.__mockBrowserPlace && window.__mockBrowserPlace.get(id)) || {place: 'detached', visible: false};
        return {id, url: tab.url, title: tab.title, canGoBack: false, canGoForward: false, loading: false, persist: !!tab.persist, ...placeInfo};
    },
    async BrowserAction() { return {status: 'not_sent', reason: 'native_browser_required'}; },
    async BrowserCancelAction() {},
    async BrowserConfigureActions() {throw new Error('需要原生浏览器');},
    async BrowserEval(id: any, script: any) {
        const s = String(script);
        // browser_wait / scroll / hover / select / 按文本点击都靠 JSON.stringify({ok:...}) 回执：
        // dev 模式直接给成功回执，让这些工具链在 mock 里能走通（不模拟真实 DOM 效果）
        if (s.includes('JSON.stringify({ok:')) {
            return JSON.stringify({ok: true, tag: 'MOCK', text: 'mock', scrollY: 0, scrollHeight: 1000, value: 'mock', label: 'mock', count: 3});
        }
        return JSON.stringify({result: {value: '[mock eval] ' + s.slice(0, 60)}});
    },
    async BrowserCallCDP(id: any, method: any, paramsJSON: any) {
        throw new Error('CDP 通道暂不可用（' + method + '）');
    },
    // 页面元素拾取（真实实现注入 WebView2；dev 无原生控件，桩只保证调用链不崩）
    async BrowserStartPick(id: any, script: any) {
        if (window.__mockBrowserPick) window.__mockBrowserPick.set(id, String(script || ''));
        return null;
    },
    async BrowserStopPick(id: any) {
        if (window.__mockBrowserPick) window.__mockBrowserPick.delete(id);
        return null;
    },
    async BrowserCaptureScreenshot(id: any) {
        const tab = window.__mockBrowserTabs && window.__mockBrowserTabs.get(id);
        window.__mockShotUrl = tab ? tab.url : id;
        return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    },
    async BrowserSnapshot(id: any) {
        // 前端定格帧：dev 桩没有原生 WebView2，给一张 1×1 占位图以便走通显隐链路
        return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    },
    // viewportWidth/viewportHeight > 0：页面 CSS 视口（固定分辨率），0 = 自适应
    async BrowserSetBounds(id: any, x: any, y: any, w: any, h: any, viewportWidth: any, viewportHeight: any) {
        if (!window.__mockBrowserBounds) window.__mockBrowserBounds = new Map();
        window.__mockBrowserBounds.set(id, {x, y, w, h, viewportWidth, viewportHeight});
        if (!window.__mockBrowserVisible) window.__mockBrowserVisible = new Map();
        if (!window.__mockBrowserPlace) window.__mockBrowserPlace = new Map();
        if (w > 0 && h > 0) {
            window.__mockBrowserVisible.set(id, true);
            window.__mockBrowserPlace.set(id, {place: 'attached', visible: true});
        } else {
            // 内容区没有矩形：停靠到离屏继续渲染（与 Go 侧一致）
            window.__mockBrowserPlace.set(id, {place: 'stowed', visible: true});
        }
        return null;
    },
    async BrowserSetVisible(id: any, visible: any) {
        if (!window.__mockBrowserVisible) window.__mockBrowserVisible = new Map();
        if (!window.__mockBrowserPlace) window.__mockBrowserPlace = new Map();
        window.__mockBrowserVisible.set(id, !!visible);
        window.__mockBrowserPlace.set(id, visible ? {place: 'stowed', visible: true} : {place: 'detached', visible: false});
        return null;
    },
    // 停靠到客户区之外（Show，页面继续渲染）：标签页不在前台时编辑器走这里
    async BrowserStow(id: any, viewportWidth: any, viewportHeight: any) {
        if (!window.__mockBrowserPlace) window.__mockBrowserPlace = new Map();
        window.__mockBrowserPlace.set(id, {place: 'stowed', visible: true});
        if (viewportWidth > 0 && viewportHeight > 0) {
            if (!window.__mockBrowserViewport) window.__mockBrowserViewport = new Map();
            window.__mockBrowserViewport.set(id, {width: viewportWidth, height: viewportHeight});
        }
        return null;
    },
    // 后台标签页（还没有编辑器 DOM）的页面视口：Go 侧按视口换算物理尺寸并重放缩放
    async BrowserSetViewport(id: any, width: any, height: any) {
        if (!window.__mockBrowserViewport) window.__mockBrowserViewport = new Map();
        window.__mockBrowserViewport.set(id, {width, height});
        return null;
    },
    async BrowserFocus(id: any) { return null; },
    async BrowserClose(id: any) {
        if (window.__mockBrowserTabs) window.__mockBrowserTabs.delete(id);
        return null;
    },
    // 后台隐藏式只读浏览器（AI 的 hidden_browser_read）：dev mock 不拉浏览器，返回一页假正文
    async BrowserReadHidden(sessionID: any, url: any, waitMs: any, maxChars: any) {
        // 模拟一个「读完后空闲保留」的实例，让「终端」弹层里的后台浏览器行在 dev 也能看到
        window.__mockHiddenBrowser = {url: String(url || ''), title: 'mock 页面', reading: true, startedAt: Date.now()};
        setTimeout(() => {
            if (window.__mockHiddenBrowser) window.__mockHiddenBrowser.reading = false;
        }, 1500);
        return {
            title: 'mock 页面', url: String(url || ''), settled: true, truncated: false, elapsedMs: 12,
            text: '这是 dev mock 的后台浏览器正文（脚本已渲染）。'.repeat(3),
            links: ['https://example.com/'],
        };
    },
    async BrowserHiddenStatus(sessionID: any) {
        const st = window.__mockHiddenBrowser;
        if (!st) return {live: false};
        return {
            live: true, reading: !!st.reading, ready: true, url: st.url, title: st.title,
            ageMs: Date.now() - st.startedAt, idleMs: st.reading ? 0 : 1200,
        };
    },
    async BrowserHiddenStop(sessionID: any) {
        window.__mockHiddenBrowser = null;
        return null;
    },
    async BrowserHiddenRelease(sessionID: any) { return null; },
    // Browser mock has no real local filesystem. Never report an unperformed write.
    async IsolationMode() { return mockScenario.has('gitmock') ? 'git' as const : 'snapshot' as const; },
    async IsolationList() { return []; },
    async IsolationCreate(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async IsolationStatus(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async IsolationPreview(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async IsolationApply(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async IsolationDetail(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async IsolationArchive(): Promise<never> { throw new Error('目录快照需要桌面端'); },
    async GitWorktreeList(dir: any) {
        const items = (window.__mockWorktrees || []).map((w: any) => ({
            path: dir + '\\.cadt\\worktree\\' + w.name,
            relPath: '.cadt/worktree/' + w.name,
            branch: 'cadt/wt/' + w.name,
            head: w.baseSha || 'mock-head',
            underCadt: true,
        }));
        return {available: mockScenario.has('gitmock'), root: dir, items};
    },
    async GitWorktreeAdd(dir: any, label: any, sessionKey: any, carry: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        const slug = String(label || 'wt').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'wt';
        const idPart = String(sessionKey || '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8);
        const name = (slug + (idPart ? '-' + idPart : '')).slice(0, 41);
        const entry = {name, baseSha: 'mock-base-' + (window.__mockWorktrees || []).length};
        window.__mockWorktrees = (window.__mockWorktrees || []).concat([entry]);
        return {
            name,
            branch: 'cadt/wt/' + name,
            path: dir + '\\.cadt\\worktree\\' + name,
            baseSha: carry ? entry.baseSha + '-carried' : entry.baseSha,
            deps: ['node_modules'],
            depErrors: [],
            includeCopied: 1,
            includeErrors: [],
            carried: carry ? 3 : 0,
        };
    },
    async GitWorktreeRemove(dir: any, name: any, deleteBranch: any) {
        window.__mockWorktrees = (window.__mockWorktrees || []).filter((w: any) => w.name !== name);
        return null;
    },
    async GitWorktreePrune(dir: any) {
        return null;
    },
    async GitWorktreeStat(dir: any, name: any, baseSha: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        if (mockScenario.has('wtempty')) return '';
        return ' sample.js | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)';
    },
    async GitWorktreeDiff(dir: any, name: any, baseSha: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        if (mockScenario.has('wtempty')) throw new Error('worktree 没有改动');
        return 'diff --git a/sample.js b/sample.js\n--- a/sample.js\n+++ b/sample.js\n@@ -1,1 +1,2 @@\n old line\n+new line from worktree\n';
    },
    async GitGraphCommits(dir: any, ref: any, limit: any, skip: any) {
        if (!mockScenario.has('gitmock')) {
            return {available: false, reason: 'mock 无 git', commits: [], laneCount: 0, hasMore: false, nextSkip: 0};
        }
        const n = Math.min(limit || 500, 20);
        const commits: any[] = [];
        for (let i = 0; i < n; i++) {
            const idx = (skip || 0) + i;
            const isMerge = idx % 7 === 3;
            const parents = isMerge ? ['p' + (idx + 1), 'side' + idx] : (idx < 19 ? ['p' + (idx + 1)] : []);
            commits.push({
                sha: 'c' + idx.toString().padStart(6, '0'),
                parents,
                refs: idx === 0 ? 'HEAD -> mock/main, origin/mock/main' : (idx % 5 === 0 ? 'tag: v1.0.' + idx : ''),
                author: 'CandySweet',
                email: 'candy@example.com',
                date: '2026-11-' + String(8 - (idx % 8)).padStart(2, '0') + ' 12:00',
                subject: (isMerge ? 'Merge branch ' : '提交 ') + idx,
                dotPos: 0,
                dotFlow: 1,
            });
        }
        // 简单泳道：字形直译模型（与 Go 侧 --graph 解析一致：dotPos=圆点字形位，
        // rows=组行数，glyphs=[{r,p,c,f}] 组内字形，前端按 Gitea 映射逐字形画段）
        commits.forEach((c, i) => {
            const isMerge = c.parents.length > 1;
            c.dotPos = 0;
            c.dotFlow = 1;
            c.rows = 1;
            c.glyphs = [{ r: 0, p: 0, c: '*', f: 1 }];
            if (isMerge) {
                c.rows = 2;
                c.glyphs = [
                    { r: 0, p: 0, c: '*', f: 1 },
                    { r: 1, p: 0, c: '|', f: 1 },
                    { r: 1, p: 1, c: '\\', f: 2 },
                ];
            } else if (i % 11 === 5) {
                c.dotPos = 2;
                c.dotFlow = 2;
                c.glyphs = [{ r: 0, p: 2, c: '*', f: 2 }];
            }
        });
        return {
            available: true, root: dir, headBranch: window.__mockBranch || 'mock/main',
            ref: ref || '', commits, laneCount: 2,
            hasMore: (skip || 0) + n < 100, nextSkip: (skip || 0) + n,
        };
    },
    async GitGraphRefs(dir: any) {
        if (!mockScenario.has('gitmock')) {
            return {available: false, reason: 'mock 无 git', local: [], remote: [], tags: [], worktrees: []};
        }
        const current = window.__mockBranch || 'mock/main';
        return {
            available: true, root: dir, current, headSha: 'c000000',
            local: [
                {name: 'mock/main', sha: 'c000000', current: current === 'mock/main'},
                {name: 'mock/feature', sha: 'c000003', current: current === 'mock/feature'},
                {name: 'hotfix/1.0.1', sha: 'c000005', current: current === 'hotfix/1.0.1'},
            ],
            remote: [
                {name: 'origin/mock/main', sha: 'c000000'},
                {name: 'origin/mock/feature', sha: 'c000003'},
            ],
            tags: [
                {name: 'v1.1.0', sha: 'c000002'},
                {name: 'v1.0.1', sha: 'c000005'},
                {name: 'v1.0.0', sha: 'c000009'},
            ],
            worktrees: (window.__mockWorktrees || []).map((w: any) => ({
                name: 'cadt/wt/' + w.name, sha: w.baseSha, worktree: '.cadt/worktree/' + w.name,
            })),
        };
    },
    async GitStatusFor(dir: any) {
        if (!mockScenario.has('gitmock')) {
            return {available: false, reason: 'mock 无 git', entries: []};
        }
        const branch = window.__mockBranch || 'mock/main';
        return {
            available: true,
            root: dir,
            branch,
            // 与真实后端同形（internal/gitinfo/status.go）：head 供色条判断对比基线是否变了；
            // rev 是内容指纹，没变时前端跳过整轮重贴。mock 的条目固定，指纹只随分支变。
            head: 'mock-head',
            rev: 'mock:' + branch,
            changesTotal: 5,
            untrackedTotal: 1,
            truncated: false,
            entries: [
                {path: dir + '\\sample.json', state: 'modified'},
                {path: dir + '\\sample.yaml', state: 'added'},
                {path: dir + '\\sample.toml', state: 'deleted'},
                {path: dir + '\\sample.ini', state: 'conflict'},
                {path: dir + '\\config\\nested.yaml', state: 'modified'},
                {path: dir + '\\新文件.md', state: 'untracked'},
                {path: dir + '\\secrets.bin', state: 'ignored'},
                {path: dir + '\\cache', state: 'ignored'},
            ],
        };
    },
    async GitBranchesFor(dir: any, includeRemote: any) {
        window.__mockBranchCalls = (window.__mockBranchCalls || []).concat([{includeRemote: !!includeRemote}]);
        if (!mockScenario.has('gitmock')) {
            return {available: false, reason: 'mock 无 git', recent: [], local: [], remote: [], tags: []};
        }
        const current = window.__mockBranch || 'mock/main';
        return {
            available: true,
            root: dir,
            current,
            recent: ['mock/feature', 'hotfix/1.0.1'],
            local: [
                {name: 'hotfix/1.0.1', current: current === 'hotfix/1.0.1', upstream: 'origin/hotfix/1.0.1', ahead: 0, behind: 3},
                {name: 'mock/feature', current: current === 'mock/feature', upstream: 'origin/mock/feature', ahead: 2, behind: 1},
                {name: 'mock/main', current: current === 'mock/main', upstream: 'origin/mock/main', ahead: 0, behind: 0},
                {name: 'feature/api', current: current === 'feature/api', upstream: 'origin/feature/api', ahead: 1, behind: 0},
                {name: 'feature/ui', current: current === 'feature/ui', upstream: 'origin/feature/ui', ahead: 0, behind: 0},
            ],
            remote: includeRemote ? [
                {name: 'origin/mock/main', current: false},
                {name: 'origin/mock/feature', current: false},
                {name: 'origin/feature/api', current: false},
                {name: 'origin/release/2.0', current: false},
            ] : [],
            tags: ['v1.0.0', 'v1.0.1', 'v1.1.0'],
        };
    },
    async GitCheckoutBranch(dir: any, name: any, remote: any) {
        const branch = remote ? name.replace(/^[^/]+\//, '') : name;
        window.__mockBranch = branch;
        return {success: true, output: '[mock] switched to ' + branch, branch};
    },
    async GitCreateBranch(dir: any, name: any) {
        window.__mockBranch = name;
        return {success: true, output: '[mock] created ' + name, branch: name};
    },
    async GitCheckoutRefFor(dir: any, ref: any) {
        return {success: true, output: '[mock] checkout ' + ref, branch: ref};
    },
    async GitGraphCheckout(dir: any, ref: any) {
        window.__mockBranch = ref;
        return {success: true, output: '[mock] 图谱签出 ' + ref, branch: ref};
    },
    async GitGraphReset(dir: any, sha: any, mode: any) {
        return {success: true, output: '[mock] 重置（' + mode + '）到 ' + sha};
    },
    async GitGraphCherryPick(dir: any, sha: any) {
        return {success: true, output: '[mock] cherry-pick ' + sha};
    },
    async GitGraphCreateBranch(dir: any, name: any, sha: any, checkout: any) {
        if (checkout) window.__mockBranch = name;
        return {success: true, output: '[mock] branch ' + name + ' @ ' + sha, branch: name};
    },
    async GitGraphCheckoutForce(dir: any, ref: any) {
        window.__mockBranch = ref;
        return {success: true, output: '[mock] checkout -f ' + ref, branch: ref};
    },
    async GitGraphCheckoutSmart(dir: any, ref: any) {
        window.__mockBranch = ref;
        return {success: true, output: '[mock] stash + checkout + stash pop ' + ref, branch: ref};
    },
    async GitGraphCommitBody(dir: any, sha: any) {
        return 'mock 正文第 1 行\n\nmock 正文第 2 行';
    },
    async GitGraphCommitFiles(dir: any, sha: any) {
        return [
            {path: 'frontend/src/git-graph/git-graph.ts', status: 'M'},
            {path: 'internal/gitinfo/graph.go', status: 'M'},
            {path: 'docs/finished-plans/graph-lanes.md', status: 'A'},
            {path: 'frontend/src/dev/mock-backend.ts', status: 'M'},
            {path: 'old-name.js', oldPath: 'legacy.js', status: 'R'},
        ];
    },
    async GitGraphCommitFileDiff(dir: any, sha: any, path: any, maxLines: any) {
        return {
            hasChanges: true,
            diff: 'diff --git a/' + path + ' b/' + path + '\n--- a/' + path + '\n+++ b/' + path + '\n@@ -1 +1 @@\n-旧内容\n+新内容（' + sha + ' 的 mock diff）\n',
        };
    },
    async GitPullFor(dir: any) {
        return {success: true, output: '[mock] Already up to date.'};
    },
    async GitPushFor(dir: any) {
        return {success: true, output: '[mock] Everything up-to-date'};
    },
    async GitChangedPathsFor(dir: any) {
        return ['src/a.ts'];
    },
    async GitPrepareRepoExec(grant: any) {
        if (!grant || !Array.isArray(grant.entries) || !grant.entries.length) {
            throw new Error('Git 执行计划为空');
        }
        return 'mock-git-ticket';
    },
    async GitCommitAndPushToFor(token: any, dir: any, message: any, paths: any, remote: any, branch: any) {
        return {
            success: true, output: '[mock] 已提交并推送', committed: true, commitSha: 'mock1234567890',
            parentSha: 'mock0000000000', nothingToCommit: false, committedPaths: paths || [], uncommittedPaths: [],
            pushed: true, pushSucceeded: true, pushOutput: '[mock] pushed', remote, branch,
            remoteHeadSha: 'mock1234567890', remoteHeadKnown: true,
        };
    },
    async GitCommitOnlyFor(token: any, dir: any, message: any, paths: any) {
        return {
            success: true, output: '[mock] 已提交', committed: true, commitSha: 'mock1234567890',
            parentSha: 'mock0000000000', nothingToCommit: false, committedPaths: paths || [], uncommittedPaths: [],
            pushSucceeded: false, remoteHeadKnown: false,
        };
    },
    async GitPushToFor(token: any, dir: any, remote: any, branch: any) {
        return {
            success: true, output: '[mock] pushed', pushSucceeded: true, pushOutput: '[mock] pushed',
            remote, branch, remoteHeadSha: 'mock1234567890', remoteHeadKnown: true,
        };
    },
    async GitRemoteBranchHead(token: any, dir: any, remote: any, branch: any) {
        return 'mock1234567890';
    },
    async GitFetchFor(dir: any) {
        return {success: true, output: '[mock] fetched'};
    },
    async GitCloneRepository(url: any, target: any) {
        return {success: true, output: '[mock] cloned ' + url, path: target};
    },
    async GitRollbackFor(dir: any, paths: any, untracked: any) {
        return null;
    },
    async GitFileHistoryFor(dir: any, path: any, limit: any) {
        return '[mock] a1b2c3d | 2026-11-08 12:00 | CandySweet | 提交 ' + path;
    },
    async GitRecentLogFor(dir: any, limit: any) {
        return '[mock] a1b2c3d | 2026-11-08 12:00 | CandySweet | 提交一';
    },
    async GitCommitChanges(dir: any, message: any, paths: any, amend: any, push: any) {
        return {success: true, output: '[mock] ' + (amend ? '修正提交' : '提交') + ' ' + (paths || []).length + ' 个文件' + (push ? ' 并推送' : '')};
    },
    async GitDiffFor(dir: any, path: any) {
        return {
            hasChanges: true,
            diff: 'diff --git a/' + path + ' b/' + path + '\n--- a/' + path + '\n+++ b/' + path + '\n@@ -1 +1 @@\n-旧内容\n+新内容（mock）\n',
        };
    },
    async ReadImageAsDataURL(path: any) {
        return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mNkYPjPgAyYGBgYmRgAHPoBG0gGtMUAAAAASUVORK5CYII=';
    },
    // read_video 的读取通道：mock 环境造不出真 mp4（magic 校验过不了），直接报错
    async ReadVideoAsDataURL(path: any) {
        throw new Error('mock 环境不读取视频');
    },
    // read_image 的网图通道：dev 下给一张 8×8 png 占位，不真联网
    async WebFetchImage(url: any, timeoutMs: any) {
        window.__mockWebFetchImage = {url, timeoutMs};
        return {
            url,
            finalUrl: url,
            status: 200,
            contentType: 'image/png',
            name: '',
            bytes: 68,
            dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR42mNkYPjPgAyYGBgYmRgAHPoBG0gGtMUAAAAASUVORK5CYII=',
        };
    },
    async GetAppVersion() {
        return 'v1.0.0';
    },
    async CheckForUpdates() {
        if (mockScenario.has('updateerror')) throw new Error('模拟网络错误');
        if (mockScenario.has('updatenorelease')) {
            return {currentVersion: 'v1.0.0', hasUpdate: false, status: 'no-release', pageUrl: 'https://gitee.com/candysweet-cdt/CaDt-DataLens/releases'};
        }
        if (mockScenario.has('updatenone')) {
            return {currentVersion: 'v1.0.0', latestVersion: 'v1.0.0', hasUpdate: false, status: 'ok', pageUrl: 'https://gitee.com/candysweet-cdt/CaDt-DataLens/releases'};
        }
        return {
            currentVersion: 'v1.0.0',
            latestVersion: 'v1.1.0',
            hasUpdate: true,
            status: 'ok',
            title: 'CaDt-DataLens 1.1.0',
            notes: '## 本次更新\n\n- 新增检查更新与帮助菜单\n- 优化文件属性对话框\n- 修复若干问题',
            pageUrl: 'https://gitee.com/candysweet-cdt/CaDt-DataLens/releases/tag/v1.1.0',
            downloadUrl: 'https://gitee.com/candysweet-cdt/CaDt-DataLens/releases',
            downloadName: 'CaDt-DataLens-1.1.0-amd64-installer.exe',
            publishedAt: '2026-11-20T10:00:00+08:00',
        };
    },
    // 内置更新下载（真实实现在 internal/update/download.go）：dev 模式用计时器模拟进度，
    // 不写盘、不启动安装程序，只把 app-update-progress 事件按真实形状推给前端。
    async DownloadUpdate() {
        if (mockScenario.has('updateerror')) throw new Error('模拟下载失败');
        const state = {state: 'downloading', version: 'v1.1.0', fileName: 'CaDt-DataLens-1.1.0-amd64-installer.exe', received: 0, total: 41943040, percent: 0};
        window.__mockUpdateDownload = state;
        if (window.__mockUpdateTimer) clearInterval(window.__mockUpdateTimer);
        window.__mockUpdateTimer = setInterval(() => {
            const cur = window.__mockUpdateDownload;
            if (!cur || cur.state !== 'downloading') return;
            cur.received = Math.min(cur.total, cur.received + cur.total / 20);
            cur.percent = Math.round(cur.received * 100 / cur.total);
            if (cur.received >= cur.total) {
                cur.state = 'done';
                cur.percent = 100;
                clearInterval(window.__mockUpdateTimer);
                window.__mockUpdateTimer = 0;
            }
            rt.EventsEmit('app-update-progress', {...cur});
        }, 150);
        setTimeout(() => rt.EventsEmit('app-update-progress', {...state}), 0);
        return {...state};
    },
    async GetUpdateDownload() {
        return window.__mockUpdateDownload || {state: 'idle'};
    },
    async CancelUpdateDownload() {
        if (window.__mockUpdateTimer) { clearInterval(window.__mockUpdateTimer); window.__mockUpdateTimer = 0; }
        window.__mockUpdateDownload = {state: 'canceled'};
        return {...window.__mockUpdateDownload};
    },
    async InstallUpdate() {
        if (!window.__mockUpdateDownload || window.__mockUpdateDownload.state !== 'done') throw new Error('还没有下载完成的安装包');
        window.__mockUpdateInstalled = true;
    },
    async OpenDevTools() {
        window.__mockDevTools = true;
    },
    async GetPlugins() {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        if (!st.present) return [];
        return [{
            id: 'demo-format',
            name: '演示插件',
            version: '1.0.0',
            author: 'CandySweet',
            description: '注册 .bak 为 JSON 查看，并演示工具命令与主题',
            dir: 'C:\\plugins\\demo-format',
            entry: 'main.js',
            extensions: ['bak'],
            homepage: 'https://gitee.com/cadt-datalens-plugins',
            repository: 'https://gitee.com/cadt-datalens-plugins/bak-json',
            license: 'MIT',
            keywords: ['示例', 'json'],
            minAppVersion: '1.0.0',
            iconData: 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="3" fill="#ef86aa"/></svg>'),
            enabled: !st.disabled['demo-format'],
            entryOk: true,
        }];
    },
    async GetPluginsDir() {
        return 'C:\\plugins';
    },
    async OpenPluginsDir() {
        window.__mockOpenPluginsDir = (window.__mockOpenPluginsDir || 0) + 1;
    },
    async GetPluginsPathMode() {
        return (window.__mockPlugins || {}).mode || 'appdata';
    },
    async SetPluginsPathMode(mode: any) {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata', source: 'gitee'});
        st.mode = mode === 'appdata' ? 'appdata' : 'portable';
    },
    async GetDataSource() {
        return (window.__mockPlugins || {}).source === 'github' ? 'github' : 'gitee';
    },
    async SetDataSource(source: any) {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata', source: 'gitee'});
        st.source = source === 'github' ? 'github' : 'gitee';
    },
    async AddPluginFromFolder() {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        st.present = true;
        delete st.disabled['demo-format'];
        const list = await this.GetPlugins();
        return list[0];
    },
    async ImportPluginFromZip() {
        return this.AddPluginFromFolder();
    },
    async InstallPluginFromUrl(rawUrl: any) {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        st.present = true;
        delete st.disabled['demo-format'];
        const list = await this.GetPlugins();
        return list[0];
    },
    // 与 Go 侧同名：返回是否真的取消了某个进行中的安装。
    // 浏览器 dev 模式没有真实下载，恒 false（真实环境由 internal/plugins 的登记表判定）。
    async CancelPluginInstall(target: any) {
        return false;
    },
    async DeletePlugin(id: any) {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        if (id === 'demo-format') st.present = false;
    },
    async SetPluginEnabled(id: any, enabled: any) {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        if (enabled) delete st.disabled[id];
        else st.disabled[id] = true;
    },
    async GetPluginSources() {
        const st = window.__mockPlugins || (window.__mockPlugins = {present: true, disabled: {}, mode: 'appdata'});
        if (!st.present || st.disabled['demo-format']) return [];
        return [{
            id: 'demo-format',
            name: '演示插件',
            version: '1.0.0',
            dir: 'C:\\plugins\\demo-format',
            code: [
                "cadt.registerFormat({",
                "  id: 'demo-bak-json',",
                "  name: 'JSON 备份',",
                "  extensions: ['bak'],",
                "  parse: (text) => JSON.parse(text),",
                "  stringify: (value) => JSON.stringify(value, null, 2),",
                "});",
                "cadt.addCommand({",
                "  id: 'char-count',",
                "  label: '统计当前文件字符数',",
                "  run() {",
                "    const f = cadt.getActiveFile();",
                "    const t = cadt.getActiveText();",
                "    cadt.flash((f ? f.name : '无文件') + ' 共 ' + (t ? t.length : 0) + ' 字符');",
                "  },",
                "});",
                "cadt.addTheme({",
                "  id: 'plugin-demo',",
                "  name: '演示主题',",
                "  bg: '#241f31',",
                "  accent: '#c58af9',",
                "  css: 'html[data-theme=\"plugin-demo\"] { --bg: #241f31; --text: #e8e3f2; --muted: #9d94b8; --border: #3a3350; --hover: #2e2842; --accent: #c58af9; --on-accent: #1b1626; }',",
                "});",
            ].join('\n'),
        }];
    },
    async GetPluginMarket() {
        if (window.__mockMarketError) throw new Error(window.__mockMarketError);
        const items = [
            {
                id: 'bak-json',
                name: 'JSON 备份查看',
                version: '1.0.0',
                author: 'CandySweet',
                description: '把 .bak 文件按 JSON 解析；解析失败时自动退回文本视图，并附演示命令与主题',
                repo: 'cadt-datalens-plugins/bak-json',
                url: 'https://gitee.com/cadt-datalens-plugins/bak-json',
                updatedAt: '2026-11-08T20:34:34+08:00',
                stars: 2,
                minAppVersion: '1.0.0',
                manifestOk: true,
                installed: true,
                installedVersion: '0.9.0',
            },
            {
                id: 'git-flow',
                name: 'Git 工作流',
                version: '1.0.0',
                author: 'CandySweet',
                description: '变更列表 / 历史 / 文件历史 / 差异 / 分支，只读查询',
                repo: 'cadt-datalens-plugins/git-flow',
                url: 'https://gitee.com/cadt-datalens-plugins/git-flow',
                updatedAt: '2026-11-08T20:34:34+08:00',
                stars: 0,
                manifestOk: true,
                installed: false,
            },
        ];
        if (mockScenario.has('marketmany')) {
            for (let i = 1; i <= 3; i += 1) {
                items.push({...items[0], id: 'bak-json-' + i, name: 'JSON 备份查看 ' + i});
            }
        }
        // 数据源为 GitHub 时，展示镜像地址（与真实后端 GetPluginMarket 行为一致）
        if (this.GetDataSource && (await this.GetDataSource()) === 'github') {
            for (const it of items) {
                it.url = it.url.replace('https://gitee.com/', 'https://github.com/');
            }
        }
        return items;
    },
    async ReadPluginAsset(pluginId: any, relPath: any) {
        if (!relPath) throw new Error('资产路径为空');
        window.__mockPluginAssets = (window.__mockPluginAssets || []).concat([pluginId + ':' + relPath]);
        return mockImageDataUrl;
    },
    async OpenNewWindow() { window.__mockNewWindow = (window.__mockNewWindow || 0) + 1; },
    async OpenHarnessWindow() { window.__mockHarnessWindow = (window.__mockHarnessWindow || 0) + 1; },
    async UpdatePluginFromUrl(id: any, url: any) {
        window.__mockUpdated = (window.__mockUpdated || []).concat([[id, url]]);
        return {id, name: 'JSON 备份查看', version: '1.0.0'};
    },
    async OpenInNewWindows(paths: any) { window.__mockNewWindows = (window.__mockNewWindows || []).concat([paths]); },
    async OpenDirInNewWindow(dir: any) { window.__mockNewWindowDir = dir; window.__mockNewWindows = (window.__mockNewWindows || []).concat([[dir]]); },
    async OpenWorkspaceForConversation(dir: any, sessionId: any) {
        window.__mockSoftSwitch = {dir, sessionId: sessionId || ''};
        window.__mockNewWindows = (window.__mockNewWindows || []).concat([[dir]]);
    },
    // 窗口注册表 / 跨窗口会话复用（window_app.go）：浏览器 dev 无跨窗口概念，全部空实现
    async WindowRegister(workspace: any, seq: any) { window.__mockWindowReg = workspace || ''; window.__mockWindowRegSeq = Number(seq) || 0; },
    // --harness 窗口探测（不恢复工作区、独立会话快照槽）：mock 下默认关，dev 可置位验证
    async GetWindowHarness() { return !!window.__mockHarnessWindow; },
    async WindowReuseForSession(workspace: any, sessionId: any) {
        window.__mockWindowReuse = {workspace, sessionId: sessionId || ''};
        return ''; // mock 永远没有可用窗口：走软切换行为
    },
    async WindowReuseResult(reqId: any, status: any) { window.__mockWindowReuseResult = {reqId, status}; },
    async RegisterEventOwner(kind: any, id: any) { window.__mockEventOwners = (window.__mockEventOwners || []).concat([[kind, id]]); },
    async UnregisterEventOwner(kind: any, id: any) { window.__mockEventOwnerOff = {kind, id}; },
    async WindowActivate() { window.__mockWindowActivated = true; },
    async ShowInFolder(path: any) { window.__mockShowInFolder = path; },
    // 操作记录（应用页面 → 操作记录）：合成一批记录，覆盖「有参数 / 长对象 / 短对象」三种形态，
    // 让列表、展开区、复制、分页在 dev 浏览器里都能实测（缺这条 mock 时该页永远走「旧版后端」分支）。
    async ActivityRead(queryJSON: any) {
        const q = JSON.parse(queryJSON || '{}');
        const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 500);
        let list = mockActivityEntries();
        const actions = Array.isArray(q.actions) ? q.actions.filter(Boolean) : [];
        if (actions.length) {
            list = list.filter((e) => actions.some((a: any) => e.action === a || e.action.startsWith(a + '.')));
        }
        if (q.actor) list = list.filter((e) => e.actor === q.actor);
        if (q.keyword) {
            const kw = String(q.keyword).toLowerCase();
            list = list.filter((e) => (e.action + ' ' + e.target + ' ' + JSON.stringify(e.detail || '')).toLowerCase().includes(kw));
        }
        if (q.beforeTs > 0) {
            list = list.filter((e) => (q.beforeSeq > 0
                ? e.ts < q.beforeTs || (e.ts === q.beforeTs && e.seq < q.beforeSeq)
                : e.ts < q.beforeTs));
        }
        if (q.sinceTs > 0) list = list.filter((e) => e.ts >= q.sinceTs);
        return JSON.stringify({
            entries: list.slice(0, limit),
            truncated: list.length > limit,
            files: ['2026-11.jsonl'],
        });
    },
    async ActivityAppend(entriesJSON: any) {
        window.__mockActivityAppends = (window.__mockActivityAppends || []).concat([entriesJSON]);
    },
    async ActivityPath() { return 'C:\\Users\\dev\\AppData\\Roaming\\CandySweet\\CaDt-DataLens\\activity'; },
    async ActivityClear() { window.__mockActivityCleared = (window.__mockActivityCleared || 0) + 1; },
    async OpenWithDefaultApp(path: any) { window.__mockOpenWithDefaultApp = path; },
    async StorageScan(root: any) { return buildMockStorageReport(root); },
    async StorageClear(ids: any, root: any) { return applyMockStorageClear(ids, root); },
    // 计划文件（.cadt/plan）：dev 模式没有真实工作区磁盘内容，用内存态模拟
    // window.__mockPlanFiles = [{name, mtimeMs, size}]；删除按 mtime 二次校验后从内存里移除。
    
    
    // 计划「已清除」墓碑（Go 侧是会话目录里的独立标记文件）：dev 内存态
    
    
    // 计划文件（设置 → 存储与清理）：mock 只有两个孤儿 + 一个在用会话的计划，
    // 供 dev 模式手工验证「默认只勾孤儿」与删除后的会话收尾。
    async StorageScanPlanFiles(root: any) {
        const now = Date.now();
        return [
            {name: 'plan-session-mock-orphan-old.md', mtimeMs: now - 45 * 86400000, size: 4096},
            {name: 'plan-session-mock-orphan.md', mtimeMs: now - 2 * 86400000, size: 2048},
            {name: 'plan-session-mock-live.md', mtimeMs: now - 3600000, size: 8192},
        ];
    },
    async StorageReadPlanFile(_root: string, name: string, _mtimeMs: number) {
        return '# 测试计划\n\n' + name;
    },
    async StorageClearPlanFiles(root: any, items: any) {
        const removed = (items || []).map((item: any) => item && item.name).filter(Boolean);
        window.__mockPlanCleared = (window.__mockPlanCleared || []).concat(removed);
        return removed.map((name: any) => ({name, status: 'deleted'}));
    },
    async AISessionPlanClearedAt(id: any) {
        const marks = window.__mockPlanClearedAt = window.__mockPlanClearedAt || {};
        return Number(marks[id]) || 0;
    },
    async AISessionMarkPlanCleared(ids: any) {
        const at = Date.now();
        const marks = window.__mockPlanClearedAt = window.__mockPlanClearedAt || {};
        for (const id of ids || []) marks[id] = at;
        return at;
    },
    async LogFrontend(level: any, message: any) { (window.__mockLogs = window.__mockLogs || []).push(level + ': ' + message); },
    async GetDeveloperMode() { return !!window.__mockDevMode; },
    async SetDeveloperMode(on: any) { window.__mockDevMode = !!on; },
    async GetLogPath() { return 'C:\\Users\\dev\\AppData\\Roaming\\CandySweet\\CaDt-DataLens\\logs\\2026-11-09_13-00-00.txt'; },
    async GetAppDataDir() { return 'C:\\Users\\dev\\AppData\\Roaming\\CandySweet\\CaDt-DataLens'; },
    async OpenLogDir() { window.__mockOpenLogDir = (window.__mockOpenLogDir || 0) + 1; },
    async CopyText(text: any) { window.__mockCopied = text; window.__mockClipboard = text; },
    async SaveDataURL(path: any) { window.__mockSaved = path; return path; },
    async CopyFileTo(srcPath: any) { return srcPath; },
    async GetClipboardText() { return window.__mockClipboard || ''; },
    // mock：浏览器调试时没有系统剪贴板图片，用 window.__mockClipboardImage 模拟 data URL。
    async GetClipboardImage() { return window.__mockClipboardImage || ''; },
    // mock：文件剪贴板（跨应用 CF_HDROP）。__mockClipboardFiles = {paths:[], cut:false} 模拟
    // 系统剪贴板里的文件列表：CopyFilesToClipboard 写入、ReadClipboardFiles 读回。
    // 浏览器里没有真实磁盘可 stat，条目一律 isDir:false、missing:0（需要失效场景就手工改它）。
    async CopyFilesToClipboard(paths: any, cut: any) {
        window.__mockClipboardFiles = {paths: (paths || []).slice(), cut: !!cut};
    },
    async ReadClipboardFiles() {
        const state = window.__mockClipboardFiles;
        if (!state || !Array.isArray(state.paths) || !state.paths.length) {
            return {entries: [], cut: false, missing: 0};
        }
        return {
            entries: state.paths.map((path: any) => ({
                path,
                name: path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || path,
                isDir: false,
            })),
            cut: !!state.cut,
            missing: 0,
        };
    },
    // mock：快捷便签存储。内存态按「作用域+工作区」键缓存，CAS 只对 mtime 做等值比较。
    async MemoLoad(scope: any, workspace: any) {
        const store = window.__mockMemo = window.__mockMemo || {};
        const key = scope + '|' + (workspace || '');
        if (!store[key]) store[key] = {data: '{"version":1,"updatedAt":0,"blocks":[]}', mtimeMs: 0};
        return JSON.stringify({data: store[key].data, mtimeMs: store[key].mtimeMs});
    },
    async MemoSave(scope: any, workspace: any, doc: any, baseMtimeMs: any) {
        const store = window.__mockMemo = window.__mockMemo || {};
        const key = scope + '|' + (workspace || '');
        const cur = store[key];
        if (baseMtimeMs > 0 && (!cur || cur.mtimeMs !== baseMtimeMs)) {
            return {ok: false, conflict: true, error: 'conflict: 快捷便签已在其他窗口修改'};
        }
        if (baseMtimeMs === 0 && cur && cur.mtimeMs > 0) {
            return {ok: false, conflict: true, error: 'conflict: 快捷便签已在其他窗口创建'};
        }
        store[key] = {data: String(doc || ''), mtimeMs: Date.now()};
        return {ok: true, mtimeMs: store[key].mtimeMs};
    },
    async MemoSaveImage(scope: any, workspace: any, dataURL: any) {
        window.__mockMemoImages = window.__mockMemoImages || [];
        window.__mockMemoImages.push({scope, workspace, bytes: String(dataURL || '').length});
        return 'img/img-' + Date.now().toString(36) + '.png';
    },
    // mock：便签写权租约。window.__mockMemoLeaseBusy=true 可模拟另一窗口正在编辑。

    // mock：认知索引三件（CognitionRead / CognitionEdit / CognitionStatus）。dev 浏览器调试
    // 用——卷是 3 条样例条目（含目录条目），让「认知索引」应用页面在 dev 下有东西可看；
    // 指纹按工作区稳定（CAS base 自洽），edit 模拟成功。
    async CognitionRead(workspace: any, reqJSON: any) {
        const req = JSON.parse(reqJSON || '{}');
        const sample = [
            {path: 'frontend/src/core/app-pages.ts', labels: ['registry'], f: '应用页面注册表：可开成内容区标签页的功能页单一来源', r: 'frontend/src/bridge/bridge-app-page-view.ts', a: 'APP_PAGES / appPageOf / appPageGroups', s: '视图工厂不进表（core/ 不反向依赖域）'},
            {path: 'frontend/src/ai/', labels: ['domain', 'dir'], dir: true, f: 'AI 域模块目录：面板、群聊、调度、认知索引等'},
            {path: 'internal/cognition/service.go', f: '认知索引引擎：Read / Edit（CAS）/ Status / 清理门闩', a: 'CognitionRead 收发 JSON 字符串', s: '写路径全部在同一把独占租约内（src=service.go 头注释）'},
        ];
        const prefixes = (Array.isArray(req.paths) ? req.paths : []).map((p: any) => String(p || '').toLowerCase().replace(/\\/g, '/')).filter(Boolean);
        const labels = (Array.isArray(req.labels) ? req.labels : []).map((l: any) => String(l || '').toLowerCase()).filter(Boolean);
        const query = String(req.query || '').trim().toLowerCase();
        const filterOn = prefixes.length > 0 || labels.length > 0 || query !== '';
        const hit = sample.filter((e) => {
            const key = e.path.toLowerCase();
            if (prefixes.length && !prefixes.some((pre: any) => key.startsWith(pre))) return false;
            if (labels.length && !(e.labels || []).some((t) => labels.includes(String(t).toLowerCase()))) return false;
            if (query && ![e.f, e.r, e.a, e.s].some((v) => v && String(v).toLowerCase().includes(query))) return false;
            return true;
        });
        if (filterOn) {
            return JSON.stringify({
                exists: true,
                mode: 'entries',
                text: '命中 ' + hit.length + ' 条：\n' + hit.map((e) => e.path + '\t' + (e.labels || []).join(' ')).join('\n'),
                hitCount: hit.length,
                hitEntries: hit,
                fingerprint: 'mock' + String(workspace || '').length.toString(16) + 'deadbeef',
            });
        }
        return JSON.stringify({
            exists: true,
            mode: 'overview',
            text: '认知索引 overview：' + sample.length + ' 条（mock dev 环境样例卷）',
            fingerprint: 'mock' + String(workspace || '').length.toString(16) + 'deadbeef',
            scene: 'code',
            entries: sample.length,
            bytes: 1024,
            lines: sample.map((e) => ({path: e.path, labels: e.labels, dir: !!e.dir})),
        });
    },
    async CognitionEdit(workspace: any, reqJSON: any) {
        const req = JSON.parse(reqJSON || '{}');
        const warnings = ['mock dev 环境：未写真实卷'];
        if (typeof req.ignore === 'string' && req.ignore.trim()) {
            warnings.push('mock dev 环境：ignore 参数已受理（未写真实卷），排除表不生效');
        }
        return JSON.stringify({
            applied: true,
            fingerprint: 'mock' + Date.now().toString(16),
            entries: Array.isArray(req.entries) ? req.entries.length : 0,
            bytes: 0,
            bookkept: 0,
            warnings,
        });
    },
    async CognitionStatus(workspace: any, verbose: any) {
        return JSON.stringify({
            exists: true,
            scene: 'code',
            entries: 3,
            bytes: 1024,
            budgetEntries: 600,
            budgetBytes: 262144,
            fingerprint: 'mock' + String(workspace || '').length.toString(16) + 'deadbeef',
            hasBaseline: true,
            // 样例非 0：让应用页面的 drift 徽标在 dev 下有形态可看
            missing: {total: 1},
            orphan: {total: 0},
            stale: {total: 1},
            unbaselined: {total: 0},
        });
    },
    // mock：便签写权租约。window.__mockMemoLeaseBusy=true 可模拟另一窗口正在编辑。
    async MemoLeaseAcquire(scope: any, workspace: any, label: any) {
        const key = scope + '|' + (workspace || '');
        if (window.__mockMemoLeaseBusy) {
            return {acquired: false, busy: true, owner: {pid: 999, label: '另一窗口'}};
        }
        window.__mockMemoLeases = window.__mockMemoLeases || {};
        window.__mockMemoLeases[key] = (window.__mockMemoLeases[key] || 0) + 1;
        return {acquired: true, busy: false, owner: {pid: 1, label: String(label || 'mock')}};
    },
    async MemoLeaseRelease(scope: any, workspace: any) {
        const key = scope + '|' + (workspace || '');
        const leases = window.__mockMemoLeases = window.__mockMemoLeases || {};
        if (leases[key] > 0) leases[key]--;
        return null;
    },
    async MemoLeaseStatus(scope: any, workspace: any) {
        const key = scope + '|' + (workspace || '');
        const leases = window.__mockMemoLeases = window.__mockMemoLeases || {};
        if (leases[key] > 0) return {acquired: true, busy: false, owner: {pid: 1, label: 'mock'}};
        if (window.__mockMemoLeaseBusy) return {acquired: false, busy: true, owner: {pid: 999, label: '另一窗口'}};
        return {acquired: false, busy: false};
    },
    async ForceClose() { window.__mockForceClosed = (window.__mockForceClosed || 0) + 1; },
    async SetWindowCollapsed(collapsed: any) { window.__mockWindowCollapsed = !!collapsed; },
    async WebMTTranslate(text: string, targetLang: string, sourceLang: string, engine: string) {
        return {text: '（mock 翻译）' + String(text || ''), engine: engine || 'webmt-google', targetLang, sourceLang};
    },
    async WebSearch(query: any, maxResults: any, timeoutMs: any, useSystemProxy?: any) {
        window.__mockWebSearch = {query, maxResults, timeoutMs, useSystemProxy: useSystemProxy === true};
        return {
            query,
            engine: 'bing',
            endpoint: 'https://www.bing.com/search?format=rss&q=' + encodeURIComponent(query),
            results: [
                {
                    title: 'Wails v2 发布 | Wails 框架',
                    url: 'https://wails.io/zh-Hans/blog/wails-v2-released/',
                    snippet: 'Wails v2 正式发布：用 Go 与 Web 前端构建桌面应用，内置原生窗口与单文件打包。',
                    published: 'Sat, 12 Sep 2026 17:27:00 GMT',
                },
                {
                    title: 'The Wails Project | Wails',
                    url: 'https://wails.io/zh-Hans/',
                    snippet: 'Wails v2 turns what used to be tedious and painful into a delightfully simple process.',
                    published: 'Mon, 26 Oct 2026 03:20:00 GMT',
                },
            ].slice(0, maxResults || 8),
        };
    },
    async WebFetch(url: any, maxChars: any, timeoutMs: any) {
        window.__mockWebFetch = {url, maxChars, timeoutMs};
        return {
            url,
            finalUrl: url,
            status: 200,
            contentType: 'text/html',
            charset: 'utf-8',
            title: 'Wails v2 发布 | Wails 框架',
            text: 'Wails v2 正式发布\n\nWails v2 允许使用 Go 和任意前端技术栈构建桌面应用。\n它内置原生窗口、WebView2 与单一可执行文件打包。\n\n（mock 页面正文）',
            links: [
                {text: '快速开始', url: 'https://wails.io/zh-Hans/docs/gettingstarted/installation'},
                {text: 'GitHub 仓库', url: 'https://github.com/wailsapp/wails'},
            ],
            truncated: false,
            bytes: 2048,
        };
    },
    // ---- 跨 harness 消息信箱：dev 模式下只在内存里跑通链路（无 watcher、无落盘） ----
    async BridgeTake(ownedSessionIDs: string[]) {
        return window.__mockBridgeInbound || [];
    },
    async BridgeAck(id: string, status: string) {
        window.__mockBridgeAcks = Object.assign({}, window.__mockBridgeAcks, {[id]: status});
    },
    async BridgeOutbound(participant: string, content: string, replyTo: string, fromSession: string) {
        window.__mockBridgeOutbound = window.__mockBridgeOutbound || [];
        window.__mockBridgeOutbound.push({participant, content, replyTo, fromSession});
    },
    async BridgeSetEnabled(enabled: boolean) {
        // 开关真源在 tools.json（v2）的 bridgeMailboxEnabled；dev 无落盘，内存镜像即可。
        window.__mockBridgeEnabled = !!enabled;
    },
    async BridgeEnabled() {
        return window.__mockBridgeEnabled === true;
    },
    // OAuth 静默续期：dev 内存态没有真令牌，照 Go 返回结构回一份「无刷新」结果。
    async ToolsConfigOAuthRefresh(_sourceID: string) {
        return {sourceId: _sourceID, expiresAt: 0, scope: ''};
    },
    // ---- 外部工具配置 v3（tools.json）：P0 只建内存快照，P1 起前端设置页消费 ----
    async ToolsConfigGetV2() {
        return window.__mockToolConfigV2 || {
            config: {
                version: 3, enabled: true, sources: {}, searchCount: 10,
                // 与 Go toolconfig.Default() 一致：搜索 Bing / 抓取自写内置，其余关闭。
                capabilities: {
                    search: {autoFallback: false, backends: [{name: 'bing', builtin: 'bing'}]},
                    fetch: {autoFallback: false, backends: [{name: 'fetcher', builtin: 'fetcher'}]},
                    ocr: {autoFallback: false, backends: []}, asr: {autoFallback: false, backends: []},
                    translate: {autoFallback: false, backends: []}, tts: {autoFallback: false, backends: []},
                    image: {autoFallback: false, backends: []}, video: {autoFallback: false, backends: []},
                },
            },
            migrated: false,
            keyStore: false,
            // 预设列表：与 Go presetInfos() 同构（hidden 的不进下拉）。dev 下给一条真实 id，
            // 让「一键接入常用平台」在浏览器 mock 里可走完整链路。
            presets: [
                {
                    id: 'deepseek', name: 'DeepSeek', group: '常用平台',
                    baseUrl: 'https://api.deepseek.com/v1/tools', authEnv: 'BRIDGE_API_KEY',
                    tools: ['search', 'fetch', 'ocr', 'asr', 'tts'], slots: ['search', 'fetch', 'ocr', 'asr', 'tts'],
                },
            ],
            bridges: {},
            // 目录元信息（与 Go presetCatalogMeta 同形）：dev 下只有内置版本，同步走内存镜像。
            presetCatalog: window.__mockPresetCatalog || {
                version: '2026.12.13', source: '内置', fetchedAt: 0,
                builtinVersion: '2026.12.13', path: '', count: 2,
            },
        };
    },
    async ToolsConfigAddPreset(presetID: string, apiKey: string, slots: string[]) {
        const base = await this.ToolsConfigGetV2();
        const cfg: any = Object.assign({}, base.config);
        const sourceID = 'bridge-' + presetID;
        cfg.sources = Object.assign({}, cfg.sources || {}, {
            [sourceID]: {transport: 'stdio', command: 'datalens.exe', args: ['mcp-bridge', '--config', 'bridge-' + presetID + '.json'], enabledTools: []},
        });
        for (const slot of slots) {
            cfg.capabilities = Object.assign({}, cfg.capabilities || {}, {
                [slot]: {autoFallback: false, backends: [{name: slot, source: sourceID, tool: slot}]},
            });
        }
        window.__mockToolConfigV2 = Object.assign({}, base, {config: cfg, migrated: true});
        return {sourceId: sourceID, config: cfg, keyRef: apiKey ? 'dpapi:mock' : ''};
    },
    // 自定义接口：与 Go ToolsConfigAddBridge 同构（建 stdio 来源 + bridge-<id>.json 骨架）。
    async ToolsConfigAddBridge(name: string) {
        const base = await this.ToolsConfigGetV2();
        const cfg: any = Object.assign({}, base.config);
        const sourceID = 'bridge-' + name;
        const bridgePath = sourceID + '.json';
        cfg.sources = Object.assign({}, cfg.sources || {}, {
            [sourceID]: {
                transport: 'stdio', command: 'datalens.exe', args: ['mcp-bridge', '--config', bridgePath],
                env: {BRIDGE_API_KEY: ''}, enabledTools: ['ping'],
            },
        });
        const bridges = Object.assign({}, (base as any).bridges || {}, {
            [sourceID]: {
                path: bridgePath,
                content: JSON.stringify({baseUrl: 'https://api.example.com/v1', auth: {type: 'bearer', env: 'BRIDGE_API_KEY'}, tools: {ping: {path: '/ping', method: 'POST', request: 'json', result: {text: 'text'}}}}, null, 2),
                tools: ['ping'],
            },
        });
        window.__mockToolConfigV2 = Object.assign({}, base, {config: cfg, bridges, migrated: true});
        return {sourceId: sourceID, bridgePath, config: cfg};
    },
    // 预设目录：dev 无网络，缓存走 window 内存镜像，形状照 presetcatalog.Blob / presetCatalogMeta。
    async ToolsPresetCatalogCached() {
        const base = await this.ToolsConfigGetV2();
        const meta = (base as any).presetCatalog || {};
        return {text: '{}', fetchedAt: Number(meta.fetchedAt) || 0};
    },
    // 预设目录同步：dev 无网络，直接把当前内置目录当成「刚同步」的镜像。
    async ToolsPresetCatalogSync(_url: string) {
        const base = await this.ToolsConfigGetV2();
        const meta = Object.assign({}, (base as any).presetCatalog || {}, {
            source: '同步', fetchedAt: Math.floor(Date.now() / 1000),
        });
        (window as any).__mockPresetCatalog = meta;
        return {text: '{}', fetchedAt: meta.fetchedAt};
    },
    // 预设目录复位：dev 下丢掉内存镜像，回到内置目录元信息。
    async ToolsPresetCatalogReset() {
        (window as any).__mockPresetCatalog = null;
    },
    async ToolsConfigSaveBridge(sourceID: string, content: string) {
        JSON.parse(content || '{}');
        const base = await this.ToolsConfigGetV2();
        return {config: base.config, tools: []};
    },
    async ToolsConfigSetSourceEnvSecret(_sourceID: string, _envKey: string, _value: string) {},
    async ToolsConfigClearSourceEnvSecret(_sourceID: string, _envKey: string) {},
    async ToolsConfigPatchV2(patchJSON: string) {
        const base = await this.ToolsConfigGetV2();
        const patch = JSON.parse(patchJSON || '{}');
        const cfg: any = Object.assign({}, base.config);
        cfg.sources = Object.assign({}, cfg.sources, patch.sources || {});
        for (const id of patch.deletedSourceIds || []) delete cfg.sources[id];
        cfg.capabilities = Object.assign({}, cfg.capabilities || {}, patch.capabilities || {});
        if (typeof patch.searchCount === 'number') cfg.searchCount = patch.searchCount;
        if (typeof patch.enabled === 'boolean') cfg.enabled = patch.enabled;
        if (typeof patch.bridgeMailboxEnabled === 'boolean') cfg.bridgeMailboxEnabled = patch.bridgeMailboxEnabled;
        const next = Object.assign({}, base, {config: cfg, migrated: true});
        window.__mockToolConfigV2 = next;
        return next;
    },
    async ToolsConfigValidateV2(configJSON: string) {
        // dev 只看 JSON 合法性：真正的归一化/校验在 Go 侧。
        JSON.parse(configJSON || '{}');
    },
    // v2 远程来源 Bearer 令牌（dev 内存态：只维护 tokenRef 掩码）。
    async ToolsConfigSetSourceToken(sourceID: string, token: string) {
        const base = await this.ToolsConfigGetV2();
        const cfg: any = Object.assign({}, base.config);
        cfg.sources = Object.assign({}, cfg.sources || {});
        const src = cfg.sources[sourceID];
        if (!src) throw new Error('工具来源不存在：' + sourceID);
        if (String(src.transport || '').toLowerCase() !== 'http') throw new Error('不是远程来源，无需令牌');
        if (!String(token || '').trim()) throw new Error('令牌不能为空');
        cfg.sources[sourceID] = Object.assign({}, src, {auth: {kind: 'bearer', tokenRef: 'dpapi:source-' + sourceID}});
        window.__mockToolConfigV2 = Object.assign({}, base, {config: cfg, migrated: true});
    },
    async ToolsConfigClearSourceToken(sourceID: string) {
        const base = await this.ToolsConfigGetV2();
        const cfg: any = Object.assign({}, base.config);
        cfg.sources = Object.assign({}, cfg.sources || {});
        const src = cfg.sources[sourceID];
        if (!src) throw new Error('工具来源不存在：' + sourceID);
        if (src.auth) cfg.sources[sourceID] = Object.assign({}, src, {auth: Object.assign({}, src.auth, {tokenRef: ''})});
        window.__mockToolConfigV2 = Object.assign({}, base, {config: cfg, migrated: true});
    },
    // v2 OAuth（dev：Begin 返回一个本地假授权地址；Finish 直接把来源标成 oauth）。
    async ToolsConfigOAuthBegin(sourceID: string) {
        const base = await this.ToolsConfigGetV2();
        const src = (base.config.sources || {})[sourceID];
        if (!src) throw new Error('工具来源不存在：' + sourceID);
        if (String(src.transport || '') !== 'http') throw new Error('不是远程来源，无需 OAuth');
        return {flowId: 'mock-flow-1', authUrl: 'https://example.com/oauth/authorize?mock=1'};
    },
    async ToolsConfigOAuthFinish(sourceID: string, flowID: string) {
        const base = await this.ToolsConfigGetV2();
        const cfg: any = Object.assign({}, base.config);
        cfg.sources = Object.assign({}, cfg.sources || {});
        const src = cfg.sources[sourceID];
        if (!src) throw new Error('工具来源不存在：' + sourceID);
        if (!flowID) throw new Error('缺少流程标识');
        cfg.sources[sourceID] = Object.assign({}, src, {auth: {kind: 'oauth', tokenRef: 'dpapi:source-' + sourceID}});
        window.__mockToolConfigV2 = Object.assign({}, base, {config: cfg, migrated: true});
        return {sourceId: sourceID, expiresAt: 0, scope: '', hasRefresh: false};
    },
    // ---- wipe-guard（工作区破坏防护）：内存态 mock，够 dev 模式冒烟 ----
    async WipeGuardConfigure(settings: any) {
        window.__mockWipeGuard = Object.assign({enabled: true, snapshots: true, backupRoot: ''}, window.__mockWipeGuard, settings || {});
        return window.__mockWipeGuard;
    },
    async WipeGuardFingerprint(ws: any) {
        return {rootEntries: 8, depth1Dirs: 5, markers: {'.git': true, 'go.mod': true}, fileCount: 1611, sampled: false};
    },
    async WipeGuardCompare(before: any, after: any) {
        if (after && before && after.rootEntries <= 1 && before.rootEntries >= 5) {
            return {level: 'critical', reason: '整仓顶层条目被清空（' + before.rootEntries + ' → ' + after.rootEntries + '）'};
        }
        return {level: '', reason: ''};
    },
    async WipeGuardAlarm(level: any, reason: any, detail: any) {
        window.__mockWipeGuardAlarms = window.__mockWipeGuardAlarms || [];
        window.__mockWipeGuardAlarms.push({level, reason, detail, at: Date.now()});
    },
    async WipeGuardBackup(call: any) {
        window.__mockWipeGuardRows = window.__mockWipeGuardRows || [];
        const row = {
            id: 'b-' + Date.now() + '-mock',
            ws: 'mock0000', session: call && call.sessionId, tool: (call && call.tool) || 'write_file',
            rel: (call && call.relPath) || '', blob: (call && call.existed) ? '9f86d081884c7d65' : '',
            bytes: call && call.existed ? (call.content || '').length : 0,
            at: Date.now(), skipped: (call && call.existed && (call.content || '').length > 4 * 1024 * 1024) ? 'too-large' : '',
        };
        window.__mockWipeGuardRows.push(row);
        return {entryId: row.id, skipped: row.skipped, bytes: row.bytes};
    },
    async WipeGuardList(ws: any) { return (window.__mockWipeGuardRows || []).slice().reverse(); },
    async WipeGuardRestore(entryId: any, ws: any) { return 'D:\\mock\\' + entryId; },
    async WipeGuardClear() { window.__mockWipeGuardRows = []; },
    async WipeGuardStatus(ws: any) { return {mode: 'git', reason: '有版本控制'}; },
    async WipeGuardSnapshot(ws: any) { return {mode: 'git', name: '20260119-010000.tar', path: 'D:\\mock\\snap.tar', files: -1, bytes: 550000}; },
    async WipeGuardSnapshotList(ws: any) {
        return [{name: '20260119-010000.tar', kind: 'tar', at: Date.now() - 600000, bytes: 550000}];
    },
    async WipeGuardSnapshotRestore(ws: any, name: any) { return 'D:\\mock\\' + name; },
    async MCPSamplesList() {
        const installed = window.__mockMcpInstalled || new Set();
        const base = [
            {id: 'tts_sapi', name: 'Windows 语音合成（SAPI）', description: '用系统 SAPI 把文本合成 WAV 文件，离线、零安装。', capability: 'tts', serverName: 'tts_sapi', toolName: 'tts_sapi', publicToolName: 'mcp__tts_sapi__tts_sapi', prerequisites: ['Windows PowerShell 5.1（Win10/11 自带，无需另装 PowerShell 7）'], envKeys: [], scriptPath: 'C:\\mock\\builtin-mcp-samples\\tts-sapi.ps1', scriptExists: false, commandPreview: 'powershell -NoProfile -ExecutionPolicy Bypass -File C:\\mock\\tts-sapi.ps1', clientEnabled: true},
            {id: 'ocr_windows', name: 'Windows OCR（系统引擎）', description: '用 Windows.Media.Ocr 识别图片中的文字。', capability: 'ocr', serverName: 'ocr_windows', toolName: 'ocr_windows', publicToolName: 'mcp__ocr_windows__ocr_windows', prerequisites: ['Windows PowerShell 5.1', 'OCR 语言包'], envKeys: [], scriptPath: 'C:\\mock\\builtin-mcp-samples\\ocr-windows.ps1', scriptExists: false, commandPreview: 'powershell -File C:\\mock\\ocr-windows.ps1', clientEnabled: true},
            {id: 'asr_whisper', name: 'whisper.cpp 语音识别', description: '用本机 whisper.cpp 把音频转成文字。', capability: 'asr', serverName: 'asr_whisper', toolName: 'asr_whisper', publicToolName: 'mcp__asr_whisper__asr_whisper', prerequisites: ['Python 3.9+', 'whisper.cpp', 'ggml 模型'], envKeys: ['WHISPER_CLI', 'WHISPER_MODEL'], scriptPath: 'C:\\mock\\builtin-mcp-samples\\asr-whisper.py', scriptExists: false, commandPreview: 'python -u C:\\mock\\asr-whisper.py', clientEnabled: true},
        ];
        return base.map((item) => Object.assign({}, item, {installed: installed.has(item.id)}));
    },
    async MCPInstallSample(id: any) {
        window.__mockMcpInstalled = window.__mockMcpInstalled || new Set();
        window.__mockMcpInstalled.add(id);
        return {installed: true, id, publicToolName: 'mcp__' + id + '__' + id, note: 'mock 安装完成'};
    },
    // MCP 配置读口（桌面控制可用性判定 + 外部工具页共用）：mock 维护一份最小配置，
    // 已装的内置示例写进对应行，让 dev 模式的「装没装」判定走真实路径——
    // 缺这个方法时 refreshDesktopAvailability 会把 configKnown=false、判定退化成 FAILED。
    // 桌面行与后端一致：desktopGo=true，windows 是运行时合成的内置执行器行。
    async MCPGetConfig() {
        const installed = window.__mockMcpInstalled || new Set();
        const mcpServers: Record<string, any> = {};
        if (installed.has('tts_sapi')) {
            mcpServers.tts_sapi = {command: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\mock\\tts-sapi.ps1'], enabledTools: ['tts_sapi']};
        }
        if (installed.has('ocr_windows')) {
            mcpServers.ocr_windows = {command: 'powershell', args: [], enabledTools: ['ocr_windows']};
        }
        if (installed.has('asr_whisper')) {
            mcpServers.asr_whisper = {command: 'python', args: ['-u', 'C:\\mock\\asr-whisper.py'], enabledTools: ['asr_whisper']};
        }
        mcpServers.windows = {command: 'C:\\mock\\CaDt-DataLens.exe', args: ['--desktop-worker'], enabled: true,
            enabledTools: ['Observe', 'Act', 'Verify', 'Batch', 'Snapshot', 'Screenshot', 'Find', 'Click', 'Type']};
        return {version: 1, desktopGo: true, desktopOverlay: (window as any).__mockDesktopOverlay !== false, mcpServers};
    },
    // MCP 运行态快照：mock 没有真实 server 进程，返回空列表 + enabled=true，
    // 让 getState().loaded=true，桌面判定不会因「快照没拉到」误报。
    async MCPSnapshot() {
        return {enabled: true, servers: []};
    },
    async MCPRecordingTools() {
        return [];
    },
    async MCPTranscribeRecording() {
        throw new Error('mock 环境没有 MCP 转写服务器');
    },
    // 内置桌面执行器的工具清单：与 Go 侧 internal/desktopmcp.workerCatalog 同形。
    async MCPDesktopApps(action: string, data: string) {
        const state = window as any;
        const defaults = {revision: 0, allow: ['Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',
            'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App', 'Microsoft.Paint_8wekyb3d8bbwe!App'], block: []};
        if (action === 'defaults') return defaults;
        if (action === 'save') {
            const next = JSON.parse(data);
            if ((state.__mockDesktopApps?.revision || 0) !== next.revision) throw new Error('应用名单已更新');
            state.__mockDesktopApps = {...next, revision: next.revision + 1};
        }
        return state.__mockDesktopApps || defaults;
    },
    async MCPDesktopPlan() {
        return {
            serverName: 'windows',
            workerTools: [
                {name: 'Observe', note: '精简观察与控件引用，可显式请求视觉兜底'},
                {name: 'Act', risk: 'high', note: '操作前台唯一控件'},
                {name: 'Verify', note: '只读复核操作结果'},
                {name: 'Batch', risk: 'high', note: '连续执行最多 8 步，失败即停'},
                {name: 'AppRead', note: '只读获取前台资源管理器、浏览器或 Excel 内容'},
                {name: 'ListWindows', note: '列出可见窗口'},
                {name: 'Snapshot', note: '屏幕截图 + 可交互元素树'},
                {name: 'Screenshot', note: '纯截图，不提取元素'},
                {name: 'DisplayInventory', note: '显示器清单与坐标系'},
                {name: 'Click', note: '点击 / 双击 / 右键'},
                {name: 'Type', note: '输入文本（可按元素编号定位）'},
                {name: 'Scroll', note: '滚动'},
                {name: 'Move', note: '移动指针 / 拖拽'},
                {name: 'Shortcut', note: '键盘快捷键'},
                {name: 'Wait', note: '固定时长等待'},
                {name: 'WaitFor', note: '等元素 / 窗口 / 文本出现'},
                {name: 'Find', note: '按名字找元素并直接点击 / 输入'},
                {name: 'Clipboard', risk: 'high', note: '读写系统剪贴板'},
                {name: 'Scrape', note: '读取浏览器可访问性树中的页面正文'},
                {name: 'MultiSelect', note: '批量点选'},
                {name: 'MultiEdit', risk: 'high', note: '批量填充输入框'},
                {name: 'App', risk: 'high', note: '启动已登记应用、切换或调整窗口'},
                {name: 'ControlStatus', note: '查看急停键与失败冷却时间'},
            ],
        };
    },
    async ExternalSearch() { throw new Error('mock 环境不调用外部服务'); },
    async ExternalFetch() { throw new Error('mock 环境不调用外部服务'); },
    async ExternalOCR() { throw new Error('mock 环境不调用外部服务'); },
    async ExternalTTS() { throw new Error('mock 环境不调用外部服务'); },
    async ExternalASR() { throw new Error('mock 环境不调用外部服务'); },
    async ExternalASRRecording() { throw new Error('mock 环境不调用外部服务'); },
    async ReadAudioDataURL() { throw new Error('mock 环境不读取音频'); },
    async AISendChat(sessionId: any, cfg: any, messages: any, tools: any, retryMax: any) {
        const run: any = {stopped: false, timers: []};
        window.__mockAiRuns = window.__mockAiRuns || new Map();
        window.__mockAiRuns.set(sessionId, run);
        const emit = (name: any, payload: any) => {
            if (typeof window.__mockAiEmit !== 'function') return;
            // 普通成功的 mock 完成事件也携带权威终态：预测检查点只认这两个标记。
            if (name === 'ai-done' && payload && payload.finishReason === 'stop') {
                payload = {...payload, naturalEnd: true, sourceReusable: true};
            }
            try { window.__mockAiEmit(name, payload); } catch (e) {}
        };
        // 预测下一句：独立分支，先于普通场景分发与断言记录（不污染 __mockAiLast*）。
        // 默认成功；?aipredicterr 只让预测失败，主请求仍走正常成功路径。
        if (String(sessionId || '').startsWith('ai-predict-')) {
            const map = window.__mockAiRuns || new Map();
            if (mockScenario.has('aipredicterr')) {
                run.timers.push(setTimeout(() => {
                    if (run.stopped) return;
                    emit('ai-error', {id: sessionId, message: '模拟预测失败（地址栏加 ?aipredicterr）'});
                    map.delete(sessionId);
                }, 120));
                return null;
            }
            const text = '继续完善这个函数，并补上测试。';
            const chunks = text.match(/.{1,6}/g) || [];
            chunks.forEach((chunk: any, i: any) => {
                run.timers.push(setTimeout(() => {
                    if (run.stopped) return;
                    emit('ai-chunk', {id: sessionId, delta: chunk});
                }, 40 + i * 24));
            });
            run.timers.push(setTimeout(() => {
                if (run.stopped) return;
                emit('ai-done', {id: sessionId, finishReason: 'stop', naturalEnd: true, sourceReusable: true});
                map.delete(sessionId);
            }, 60 + chunks.length * 24));
            return null;
        }
        const last = (messages || []).filter((m: any) => m.role === 'user').pop();
        const prompt = last ? String(last.content || '') : '';
        window.__mockAiLastCfg = cfg;
        window.__mockAiLastMessages = messages;
        window.__mockAiLastTools = tools;
        const systemMessage = (messages || []).find((message: any) => message.role === 'system');
        window.__mockAiSystemLog = (window.__mockAiSystemLog || []).concat([systemMessage ? systemMessage.content : '']);
        window.__mockAiToolsLog = (window.__mockAiToolsLog || []).concat([(tools || []).map((tool: any) => tool.name)]);
        if (mockScenario.has('aierr')) {
            run.timers.push(setTimeout(() => {
                if (run.stopped) return;
                emit('ai-error', {
                    id: sessionId,
                    message: '模拟错误：API Key 无效（地址栏加 ?aierr）',
                });
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, 120));
            return null;
        }
        const slow = mockScenario.has('aislow') ? 180 : 24;
        const retryLead = mockScenario.has('airetry');
        const leadDelay = retryLead ? 2000 : 0;
        const reasoningText = mockScenario.has('aithink') ? '先读取用户的问题，再给出简洁回答。' : '';
        // 群成员只读工具（G5）：roundId 的 # 后不是数字（群命名空间）且下发了 read_file 时模拟一轮工具调用；
        // 真正的读取由面板 execMemberTool 走 mock OpenFile 完成，这里只负责「模型决定调工具」。
        // schedule 在下方定义，工具模拟统一挪到 schedule 之后（见 hasReadTool 分支）
        let content = '这是浏览器 mock 回复：已收到「' + prompt.slice(0, 60) + '」。\n\n';
        content += '在地址栏加 `?aithink` 可预览思考链，`?aierr` 预览错误，`?aislow` 测试停止按钮。';
        const thinkChunks = reasoningText ? reasoningText.match(/[^\n]{1,4}/g) || [] : [];
        const contentChunks = content.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
        let delay = 30 + leadDelay;
        const schedule = (fn: any, ms: any) => {
            const timer = setTimeout(() => {
                if (run.stopped) return;
                fn();
            }, ms);
            run.timers.push(timer);
        };
        if (retryLead) {
            schedule(() => emit('ai-retry', {id: sessionId, attempt: 1, max: 5, delayMs: 1500, reason: 'HTTP 429'}), 60);
        }
        // 群成员只读工具（G5）：roundId 的 # 后不是数字（群命名空间 `<群id>#<成员id>-<序号>`，
        // 主席 `#chair-`、压缩 `#compress-`）且下发了 read_file 时模拟一轮工具调用。主面板与子代理的
        // 回合 id 是 `<会话id>#<轮次>-<步数>`，同样带 #——只看「有没有 #」会把它们一并劫持成 read_file。
        // 真正的读取由面板 execMemberTool 走 mock OpenFile 完成，这里只负责「模型决定调工具」
        const isGroupRound = /#(?!\d)/.test(String(sessionId || ''));
        // 接力轮（G7）：接力焦点（棒次/回问/纪要）出现时不走 G5 工具模拟，让链能推进
        const relayRound = isGroupRound && /接力第|【交棒】|成果纪要/.test(prompt);
        const hasReadTool = (tools || []).some((tool: any) => tool && tool.name === 'read_file');
        const lastIsToolResult = !!(messages || []).length && ((messages[messages.length - 1] || {}).role === 'tool');
        if (isGroupRound && !relayRound && hasReadTool && !lastIsToolResult) {
            const mention = (prompt.match(/[\w\u4e00-\u9fff-]+\.(?:md|json|txt|csv|yaml)/) || [])[0] || 'sample.json';
            const gmArgs = '{"path": "' + mention + '"}';
            const gmChunks = gmArgs.match(/.{1,16}/gs) || [];
            schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先读一下工作区里的这份文件。\n\n'}), 20);
            gmChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: i === 0 ? 'call_mock_gm_read' : '',
                    name: i === 0 ? 'read_file' : '',
                    argsDelta: chunk,
                }), 60 + i * 40);
            });
            schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 90 + gmChunks.length * 40 + 50);
            return null;
        }
        if (isGroupRound && !relayRound && hasReadTool && lastIsToolResult) {
            const toolMsg = messages[messages.length - 1];
            const finalText = '（mock）已用 read_file 读了「' + String(toolMsg.name || 'file') + '」，结果开头：\n\n> '
                + String(toolMsg.content || '').split('\n').slice(0, 6).join('\n> ')
                + '\n\n成员先读文件再发言——G5 只读工具链路工作正常。';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop', usage: {promptTokens: 40, completionTokens: 56, totalTokens: 96, cachedTokens: 0}});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        // 接力模式（G7）：带接力焦点时按棒次产出可区分的 mock 回复——常规棒末尾带
        // 【交棒】（链能推进到下一棒）；被回问的回答与链尾成果纪要不带标记
        if (relayRound) {
            const isAnswer = prompt.includes('不要写【交棒】');
            const isSummary = prompt.includes('成果纪要');
            const stageMatch = /接力第 (\d+)\/(\d+) 棒/.exec(prompt);
            let relayText;
            if (isSummary) {
                relayText = '## 成果纪要（mock）\n\n- 目标：完成本次接力任务\n- 各棒产出：见上方各成员发言\n- 最终成果：mock 汇总完成\n- 遗留问题：无';
            } else if (isAnswer) {
                relayText = '（mock 回答）就你回问的点：按共享对话里已有产出，可以直接接着做。';
            } else if (stageMatch) {
                relayText = `〔mock 第 ${stageMatch[1]}/${stageMatch[2]} 棒〕已按需求产出本棒结果（mock 演示）。\n\n【交棒】`;
            } else {
                relayText = '〔mock 成员〕已产出本棒结果（mock 演示）。\n\n【交棒】';
            }
            const relayChunks = relayText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let relayDelay = 30;
            relayChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), relayDelay + i * slow);
            });
            relayDelay += relayChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop', usage: {promptTokens: 40, completionTokens: 56, totalTokens: 96, cachedTokens: 0}});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, relayDelay + 40);
            return null;
        }
        if (mockScenario.has('aibrowser')) {
            const lastMsg = (messages || [])[messages.length - 1];
            const isToolRound = !!(lastMsg && lastMsg.role === 'tool');
            const emitToolcall = (name: any, args: any) => {
                const argChunks = args.match(/.{1,16}/gs) || [];
                argChunks.forEach((chunk: any, i: any) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_browser' : '',
                        name: i === 0 ? name : '',
                        argsDelta: chunk,
                    }), 60 + i * 40);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 90 + argChunks.length * 40 + 50);
            };
            const hasBrowserTool = (messages || []).some((m: any) => m.role === 'tool' && /^browser_/.test(m.name || ''));
            if (!isToolRound && !hasBrowserTool) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我来打开页面并截图。' + String.fromCharCode(10) + String.fromCharCode(10)}), 20);
                emitToolcall('browser_navigate', '{"url": "https://mock.example.com"}');
                return null;
            }
            // 按最后一个工具名推进（中间可能插入带图 user 消息，不能用最后一条消息判断）
            const lastTool = [...(messages || [])].reverse().find((m) => m.role === 'tool');
            const prevName = lastTool ? lastTool.name : '';
            if (prevName === 'browser_navigate') {
                emitToolcall('browser_snapshot', '{}');
                return null;
            }
            if (prevName === 'browser_snapshot') {
                emitToolcall('browser_screenshot', '{}');
                return null;
            }
            const finalText = '浏览器链路完成：' + String.fromCharCode(10, 10, 96, 96, 96) + String(lastMsg.content || '').slice(0, 200) + String.fromCharCode(96, 96, 96, 10) + 'mock browser 链路结束。';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop', usage: {promptTokens: 32, completionTokens: 48, totalTokens: 80, cachedTokens: 0}});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aicreateenv')) {
            // 只有「最后一条消息是工具结果」才算工具回传轮，避免历史 tool 消息造成误判
            const lastMsg = (messages || [])[messages.length - 1];
            const isToolRound = !!(lastMsg && lastMsg.role === 'tool');
            if (!isToolRound) {
                const wantList = /env_list|列出环境变量|有哪些变量/.test(prompt);
                const args = wantList ? '{}' : '{"name": "USER_SECRET_TOKEN", "description": "AI 请求创建的演示变量（mock 场景）"}';
                const argChunks = args.match(/.{1,16}/gs) || [];
                schedule(() => emit('ai-chunk', {id: sessionId, delta: wantList ? '我列一下已配置的环境变量。\n\n' : '我来帮你创建一个环境变量。\n\n'}), 20);
                argChunks.forEach((chunk, i) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_env_1' : '',
                        name: i === 0 ? (wantList ? 'env_list' : 'env_create') : '',
                        argsDelta: chunk,
                    }), 70 + i * 50);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 90 + argChunks.length * 50 + 60);
                return null;
            }
            const finalText = 'env 工具返回：\n\n```\n' + String(lastMsg.content || '') + '\n```\n\nmock env 工具链路完成。';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {
                    id: sessionId,
                    finishReason: 'stop',
                    usage: {promptTokens: 24, completionTokens: 40, totalTokens: 64, cachedTokens: 0},
                });
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aiweb')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const emitToolcall = (name: any, args: any) => {
                const argChunks = args.match(/.{1,16}/gs) || [];
                argChunks.forEach((chunk: any, i: any) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_web_' + name : '',
                        name: i === 0 ? name : '',
                        argsDelta: chunk,
                    }), 70 + i * 40);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 90 + argChunks.length * 40 + 50);
            };
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先联网查一下 Wails v2 的资料。\n\n'}), 20);
                emitToolcall('web_search', JSON.stringify({query: 'Wails v2 发布时间', maxResults: 3}));
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            if (lastTool.name === 'web_search') {
                emitToolcall('web_fetch', JSON.stringify({url: 'https://wails.io/zh-Hans/blog/wails-v2-released/', maxChars: 4000}));
                return null;
            }
            const finalText = [
                '查到了：Wails v2 于 2022 年 9 月正式发布，支持 Go + Web 前端构建桌面应用。',
                '',
                '来源：',
                '- [Wails v2 发布 | Wails 框架](https://wails.io/zh-Hans/blog/wails-v2-released/)',
                '- [The Wails Project](https://wails.io/zh-Hans/)',
                '',
                '（mock 联网检索链路结束）',
            ].join('\n');
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aisearchfile')) {
            // search_text 单文件起点：path 直接给文件，结果应只含该文件
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我在单个文件里搜一下。\n\n'}), 20);
                const args = '{"query":"name","path":"mock://samples/sample.json"}';
                const argChunks = args.match(/.{1,16}/gs) || [];
                argChunks.forEach((chunk, i) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_search' : '',
                        name: i === 0 ? 'search_text' : '',
                        argsDelta: chunk,
                    }), 60 + i * 40);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 120 + argChunks.length * 40);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '搜索完成：' + String(lastTool.content || '').slice(0, 200);
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aiapproval')) {
            // 高危动作审批链路：发一条 app_control set_setting_row（子代理层级，high 风险），
            // 由真实面板弹 composer 接管卡；批准/拒绝后继续收尾。
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我来调整子代理层级上限。\n\n'}), 20);
                const args = '{"action":"set_setting_row","params":{"id":"ai-opt-subagent-depth","value":6}}';
                const argChunks = args.match(/.{1,16}/gs) || [];
                argChunks.forEach((chunk, i) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_approval' : '',
                        name: i === 0 ? 'app_control' : '',
                        argsDelta: chunk,
                    }), 60 + i * 40);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 120 + argChunks.length * 40);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '设置动作已处理：' + String(lastTool.content || '').slice(0, 120);
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aitool')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先查看一下目录。\n\n'}), 20);
                const argChunks = ['{"pa', 'th": "."}'];
                argChunks.forEach((chunk, i) => {
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: i === 0 ? 'call_mock_1' : '',
                        name: i === 0 ? 'list_dir' : '',
                        argsDelta: chunk,
                    }), 70 + i * 50);
                });
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 210);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const summary = String(lastTool.content || '').split('\n').slice(0, 8).join('\n');
            const finalText = '工具返回结果：\n\n```\n' + summary + '\n```\n\n这是 mock 工具链路的最终回复。';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                const promptTokens = Math.ceil(prompt.length / 4);
                const completionTokens = Math.ceil(finalText.length / 4);
                emit('ai-done', {
                    id: sessionId,
                    finishReason: 'stop',
                    usage: {
                        promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
                        cachedTokens: Math.ceil(promptTokens * 0.75),
                    },
                });
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('airun')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                // ?airun&aithink：模拟「只有思考链、没有正文」的工具轮（回归：工具执行期间思考链不能消失）
                if (mockScenario.has('aithink')) {
                    const think = '先确认仓库状态，再执行命令。';
                    const thinkChunks = think.match(/[^\n]{1,3}/g) || [];
                    thinkChunks.forEach((chunk, i) => schedule(() => emit('ai-think', {id: sessionId, delta: chunk}), 20 + i * slow));
                    const base = 20 + thinkChunks.length * slow;
                    schedule(() => emit('ai-toolcall', {
                        id: sessionId,
                        index: 0,
                        callId: 'call_mock_runcmd',
                        name: 'run_command',
                        argsDelta: JSON.stringify({command: 'git status --short'}),
                    }), base + 50);
                    schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), base + 160);
                    return null;
                }
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先执行一条命令确认环境。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_runcmd',
                    name: 'run_command',
                    argsDelta: JSON.stringify({command: 'git status --short'}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '命令输出：\n\n```\n' + String(lastTool.content || '').slice(0, 400) + '\n```\n\n（mock run_command 链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aibg')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我在后台启动一个耗时命令。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_bgcmd',
                    name: 'background_command',
                    argsDelta: JSON.stringify({command: 'npm run build'}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            if (toolMessages.length === 1) {
                const jobId = (String(toolMessages[toolMessages.length - 1].content || '').match(/jobId=([\w-]+)/) || [])[1] || 'bg-mock-1';
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_bgcheck',
                    name: 'check_command',
                    argsDelta: JSON.stringify({jobId}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '后台命令已结束：\n\n```\n' + String(lastTool.content || '').slice(0, 400) + '\n```\n\n（mock background_command 链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aispawn')) {
            const isSub = String(sessionId).startsWith('sub-');
            if (isSub) {
                // 子代理第一轮直接给结论（不发起工具调用）
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '探索完成：工作区包含 sample.json（时空纪元 v1.0.0，2 个数据项），结构完好，无异常字段。'}), 40);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'stop'}), 160);
                return null;
            }
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我派一个子代理去做只读探索。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_spawn',
                    name: 'spawn_agent',
                    argsDelta: JSON.stringify({name: '探索员', task: '查看工作区数据文件并总结内容', maxRounds: 5}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '子代理返回：\n\n' + String(lastTool.content || '').slice(0, 400) + '\n\n（mock spawn_agent 链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('airunseq')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const steps = ['git status --short', 'git status --porcelain'];
            if (toolMessages.length < steps.length) {
                const index = toolMessages.length;
                schedule(() => emit('ai-chunk', {id: sessionId, delta: index ? '再执行一条同类命令。\n\n' : '先执行一条命令。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_runcmd_seq_' + index,
                    name: 'run_command',
                    argsDelta: JSON.stringify({command: steps[index]}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '两条命令都已执行：\n\n```\n' + String(lastTool.content || '').slice(0, 400) + '\n```\n\n（mock 命令放行链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('airunpower')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const steps = [
                'powershell -NoProfile -Command "Get-Process"',
                'powershell -NoProfile -Command "Get-Date"',
                'powershell -NoProfile -Command "Get-Process"',
            ];
            if (toolMessages.length < steps.length) {
                const index = toolMessages.length;
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '执行第 ' + (index + 1) + ' 条 PowerShell 命令。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_runcmd_power_' + index,
                    name: 'run_command',
                    argsDelta: JSON.stringify({command: steps[index]}),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = 'PowerShell 命令已执行：\n\n```\n' + String(lastTool.content || '').slice(0, 400) + '\n```\n\n（mock 精确命令放行链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aiask')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我需要你确认一下方案。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_ask',
                    name: 'ask_user',
                    argsDelta: JSON.stringify({
                        questions: [
                            {
                                id: 'merge',
                                header: '合并方式',
                                question: '这次要采用哪种合并策略？',
                                options: [
                                    {label: '按文件合并', description: '逐文件对比后合并，最稳', recommended: true},
                                    {label: '整目录覆盖', description: '用新目录整体替换旧目录'},
                                ],
                            },
                            {
                                id: 'checks',
                                header: '验证',
                                question: '除了主流程，还要跑哪些检查？',
                                multiSelect: true,
                                options: [
                                    {label: '单元测试', recommended: true},
                                    {label: '构建验证', recommended: true},
                                    {label: '不做额外检查'},
                                ],
                            },
                            {
                                id: 'extra',
                                header: '补充',
                                question: '还有别的约束吗？',
                                allow_custom: true,
                                options: [],
                            },
                        ],
                    }),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '已收到回答：' + String(lastTool.content || '').slice(0, 300) + '\n\n（mock ask_user 链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        // 非阻塞提问（ask_user_async）走查场景：mock 模型提问后不等答案，接着慢慢输出一大段正文。
        // 用户在流式期间作答 → 插话，本轮结束后续一轮；回合结束后作答 → 开新一轮。两种都会带着
        // 那条回答再进这里（user 消息里有「回答你之前发出的提问」/「选择不回答」）。
        // 只认下发了 ask_user_async 的请求——标题生成 / 预测这类不带工具的旁路请求照走原来的路径。
        if (mockScenario.has('aiaskasync') && (tools || []).some((tool: any) => tool && tool.name === 'ask_user_async')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const answered = (messages || []).some((message: any) =>
                message.role === 'user' && /回答你之前发出的提问|选择不回答/.test(String(message.content || '')));
            const finishWith = (finalText: string) => {
                const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
                let finalDelay = 30;
                finalChunks.forEach((chunk, i) => {
                    schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
                });
                finalDelay += finalChunks.length * slow;
                schedule(() => {
                    emit('ai-done', {id: sessionId, finishReason: 'stop'});
                    (window.__mockAiRuns || new Map()).delete(sessionId);
                }, finalDelay + 40);
                return null;
            };
            if (answered) {
                return finishWith('收到你对非阻塞提问的回答，我按它继续。\n\n（mock ask_user_async 链路结束）');
            }
            if (!toolMessages.some((message: any) => String(message.content || '').includes('已把 2 个问题发给用户'))) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '先问一下方向，我这边不等着。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_ask_async',
                    name: 'ask_user_async',
                    argsDelta: JSON.stringify({
                        id: 'mock-direction',
                        questions: [
                            {
                                id: 'db',
                                header: '数据库',
                                question: '数据层用哪个数据库？',
                                options: [
                                    {label: 'SQLite', description: '零配置，单文件', recommended: true},
                                    {label: 'PostgreSQL', description: '需要单独部署'},
                                ],
                            },
                            {id: 'note', header: '补充', question: '有什么要注意的约束吗？', options: []},
                        ],
                    }),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            // 提问已登记、工具早已返回：模型接着干自己的事（正文故意放慢，留出作答时间）
            const lines = Array.from({length: 14},
                (_, i) => '第 ' + (i + 1) + ' 步：我先按默认方案往下做，你随时回答上面的提问。\n\n');
            return finishWith(lines.join('') + '（mock ask_user_async：本轮先到这里，问题仍可在卡片里回答）');
        }
        if (mockScenario.has('aibigwrite')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                const lines: any[] = [];
                for (let i = 1; i <= 80; i += 1) lines.push('- 第 ' + i + ' 行：mock 大 diff 演示内容');
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_bigwrite',
                    name: 'write_file',
                    argsDelta: JSON.stringify({
                        path: 'big-diff.md',
                        content: '# Mock 大文件\n\n' + lines.join('\n') + '\n',
                    }),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
                return null;
            }
            const finalText = '大 diff 写入结果：' + String(toolMessages[toolMessages.length - 1].content || '').slice(0, 200) + '\n\n（mock 大 diff 链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aipref')) {
            const userCount = (messages || []).filter((message: any) => message.role === 'user').length;
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const lastTool = toolMessages[toolMessages.length - 1];
            const lastContent = String((lastTool && lastTool.content) || '');
            const emitTool = (callId: any, name: any, args: any) => {
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId,
                    name,
                    argsDelta: JSON.stringify(args),
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 180);
            };
            if (!toolMessages.length) {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先把这条偏好记下来。\n\n'}), 20);
                emitTool('call_mock_pref_write', 'preference_write', {text: '演示偏好：回答尽量简洁'});
                return null;
            }
            if (lastContent.startsWith('已记录用户偏好') || lastContent.startsWith('已更新用户偏好')) {
                emitTool('call_mock_pref_list', 'preference_list', {});
                return null;
            }
            if (lastContent.startsWith('用户偏好（共')) {
                const match = lastContent.match(/\[(pref-[^\]]+)\]/);
                if (match && userCount < 2 && !lastContent.includes('更新版')) {
                    emitTool('call_mock_pref_edit', 'preference_write', {
                        id: match[1],
                        text: '演示偏好：回答尽量简洁（更新版）',
                    });
                    return null;
                }
                if (match && userCount >= 2) {
                    emitTool('call_mock_pref_remove', 'preference_remove', {id: match[1]});
                    return null;
                }
            }
            const finalText = '偏好工具结果：' + lastContent.slice(0, 300) + '\n\n（mock 用户偏好链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aiwrite') || mockScenario.has('aiedit') || mockScenario.has('aitodo')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            const emitToolCall = (callId: any, name: any, args: any, doneDelay?: any) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先执行工具操作。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId,
                    name,
                    argsDelta: args,
                }), 70);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), doneDelay || 180);
            };
            if (mockScenario.has('aiwrite')) {
                if (!toolMessages.length) {
                    emitToolCall('call_mock_write', 'write_file', JSON.stringify({
                        path: 'new-file.md',
                        content: '# AI 写入演示\n\n- 第一行\n- 第二行\n- 第三行\n',
                    }));
                    return null;
                }
            } else if (mockScenario.has('aiedit')) {
                if (!toolMessages.length) {
                    emitToolCall('call_mock_edit', 'edit_file', JSON.stringify({
                        path: 'notes.md',
                        oldString: '- 电缆：每格每日 4 件',
                        newString: '- 电缆：每格每日 6 件（AI 修改）',
                    }));
                    return null;
                }
            } else if (mockScenario.has('aitodo')) {
                if (!toolMessages.length) {
                    emitToolCall('call_mock_todo1', 'todo_write', JSON.stringify({
                        todos: [
                            {content: '读取项目说明', status: 'completed'},
                            {content: '修改配置', status: 'in_progress'},
                            {content: '验证结果', status: 'pending'},
                        ],
                    }));
                    return null;
                }
                if (toolMessages.length === 1) {
                    emitToolCall('call_mock_todo2', 'todo_write', JSON.stringify({
                        todos: [
                            {content: '读取项目说明', status: 'completed'},
                            {content: '修改配置', status: 'completed'},
                            {content: '验证结果', status: 'completed'},
                        ],
                    }));
                    return null;
                }
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '工具结果：' + String((lastTool && lastTool.content) || '').slice(0, 300) + '\n\n（mock 写操作链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (mockScenario.has('aiskill') || mockScenario.has('aimem')) {
            const toolMessages = (messages || []).filter((message: any) => message.role === 'tool');
            if (!toolMessages.length) {
                const isSkill = mockScenario.has('aiskill');
                const toolName = isSkill ? 'skill_use' : 'memory_write';
                const args = JSON.stringify(isSkill
                    ? {name: 'demo-skill'}
                    : {name: 'test-note.md', content: '# 测试记忆\n\n- 用户喜欢胶囊表格。'});
                schedule(() => emit('ai-chunk', {id: sessionId, delta: '我先调用工具处理一下。\n\n'}), 20);
                schedule(() => emit('ai-toolcall', {
                    id: sessionId,
                    index: 0,
                    callId: 'call_mock_2',
                    name: toolName,
                    argsDelta: args,
                }), 80);
                schedule(() => emit('ai-done', {id: sessionId, finishReason: 'tool'}), 200);
                return null;
            }
            const lastTool = toolMessages[toolMessages.length - 1];
            const finalText = '工具结果：' + String(lastTool.content || '').slice(0, 300) + '\n\n（mock 工具链路结束）';
            const finalChunks = finalText.match(/[^\n]{1,8}|[\n]{1,2}/g) || [];
            let finalDelay = 30;
            finalChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), finalDelay + i * slow);
            });
            finalDelay += finalChunks.length * slow;
            schedule(() => {
                emit('ai-done', {id: sessionId, finishReason: 'stop'});
                (window.__mockAiRuns || new Map()).delete(sessionId);
            }, finalDelay + 40);
            return null;
        }
        if (thinkChunks.length) {
            thinkChunks.forEach((chunk, i) => {
                schedule(() => emit('ai-think', {id: sessionId, delta: chunk}), delay + i * slow * 0.6);
            });
            delay += thinkChunks.length * slow * 0.6;
        }
        contentChunks.forEach((chunk, i) => {
            schedule(() => emit('ai-chunk', {id: sessionId, delta: chunk}), delay + i * slow);
        });
        delay += contentChunks.length * slow;
        schedule(() => {
            const promptTokens = Math.ceil(prompt.length / 4);
            const completionTokens = Math.ceil(content.length / 4);
            emit('ai-done', {
                id: sessionId,
                finishReason: 'stop',
                usage: {
                    promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
                    cachedTokens: Math.ceil(promptTokens * 0.75),
                },
            });
            (window.__mockAiRuns || new Map()).delete(sessionId);
        }, delay + 40);
        return null;
    },
    async AIStop(sessionId: any) {
        const map = window.__mockAiRuns || new Map();
        for (const [id, run] of map) {
            if (id === sessionId || id.startsWith(sessionId + '#')) {
                run.stopped = true;
                run.timers.forEach((timer: any) => clearTimeout(timer));
                map.delete(id);
                if (typeof window.__mockAiEmit === 'function') {
                    try { window.__mockAiEmit('ai-done', {id, finishReason: 'stopped'}); } catch (e) {}
                }
            }
        }
    },
    // mock 环境没有原生窗口判定：退化成页面焦点，行为与真实构建一致（后台才弹系统卡片）
    async AppWindowActive() { return typeof document.hasFocus === 'function' ? document.hasFocus() : true; },
    async NotifyAttention(beep: any) { window.__mockNotify = (window.__mockNotify || []).concat([!!beep]); },
    async NotifySystemToast(title: any, body: any, payload: any, silent: any) {
        window.__mockSystemToast = (window.__mockSystemToast || []).concat([{title, body, payload: String(payload || ''), silent: !!silent}]);
    },
    async AITestConnection(cfg: any) { window.__mockAiTestCfg = cfg; return '连接成功（mock）'; },
    async AIListModels(cfg: any) { window.__mockAiModelsCfg = cfg; return ['deepseek-flash', 'deepseek-v4-pro', 'qwen3.7-plus', 'kimi-k3.1-pro']; },
    // 图片三层限制（internal/aiimagepolicy 的投影）：数值必须与 Go 侧保持一致，
    // 否则 dev 模式的预检行为会和真机分叉（window.__mockImageLimits 可覆盖做边界演练）。
    async AIImageLimits() {
        return window.__mockImageLimits || {
            maxImagesPerMessage: 10,
            maxSourceImageBytes: 50 * 1024 * 1024,
            maxMessageSourceBytes: 200 * 1024 * 1024,
            maxImagePixels: 64000000,
            maxImageDimension: 65535,
            maxNormalizedDimension: 2048,
            maxNormalizedBase64: 4 * 1024 * 1024,
            maxRequestImageBytes: 32 * 1024 * 1024,
            mediaTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
        };
    },
    // 模型配置表：mock 里不落盘，同步返回一份固定表，便于验证回填与提示行
    async AIModelCatalogCached() { return {text: window.__mockModelCatalog || '', fetchedAt: window.__mockModelCatalogAt || 0}; },
    async AIModelCatalogSync(url: any) {
        window.__mockModelCatalogUrl = url;
        const text = JSON.stringify({
            version: 'mock-2026.11.15',
            source: 'mock',
            models: [
                {id: 'deepseek-flash', vendor: 'deepseek', contextWindow: 1048576, outputWindow: 393216, modalities: {text: true, image: true}, reasoningEffort: true},
                {id: 'deepseek-v4-pro', vendor: 'deepseek', contextWindow: 1048576, outputWindow: 393216, modalities: {text: true, image: false}, reasoningEffort: true},
                {id: 'claude-sonnet-5-5', vendor: 'anthropic', contextWindow: 1048576, outputWindow: 131072, modalities: {text: true, image: true}, thinking: true, thinkingBudget: false},
            ],
        });
        window.__mockModelCatalog = text;
        window.__mockModelCatalogAt = Math.floor(Date.now() / 1000);
        return {text, fetchedAt: window.__mockModelCatalogAt};
    },
    // v2 目录：mock 里也不落盘。revision 用 2（高于内置 revision 1，避免同版字节比对）。
    async AIModelCatalogCachedV2(url: any) {
        const slot = window.__mockModelCatalogV2;
        if (!slot || slot.url !== String(url || '').trim()) return {text: '', fetchedAt: 0, revision: 0};
        return {text: slot.text, fetchedAt: slot.fetchedAt, revision: slot.revision};
    },
    async AIModelCatalogFetchV2(url: any) {
        const trimmed = String(url || '').trim();
        if (!/^https?:\/\//i.test(trimmed)) throw new Error('同步地址必须是 http 或 https');
        const revision = 2;
        const text = JSON.stringify({
            schemaVersion: 2,
            revision,
            source: 'mock',
            profiles: {
                mockChat: {openai: {effort: true, off: 'thinking.disabled'}},
                mockMessages: {anthropic: {thinking: true}},
            },
            models: [
                {id: 'deepseek-flash', vendor: 'deepseek', profile: 'mockChat', limits: {context: 1048576, output: 393216}, input: {text: true, image: true}},
                {id: 'deepseek-v4-pro', vendor: 'deepseek', profile: 'mockChat', limits: {context: 1048576, output: 393216}, input: {text: true}},
                {id: 'claude-sonnet-5-5', vendor: 'anthropic', profile: 'mockMessages', limits: {context: 1048576, output: 131072}, input: {text: true, image: true}},
            ],
        }, null, 2) + '\n';
        const ticket = 'mock-v2-' + Math.random().toString(36).slice(2, 12);
        window.__mockModelCatalogV2Tickets = window.__mockModelCatalogV2Tickets || {};
        window.__mockModelCatalogV2Tickets[ticket] = {url: trimmed, text, revision};
        return {ticket, text, revision};
    },
    async AIModelCatalogCommitV2(ticket: any) {
        const tickets = window.__mockModelCatalogV2Tickets || {};
        const id = String(ticket || '');
        const pending = tickets[id];
        if (!pending) throw new Error('票据无效、已过期或已使用');
        delete tickets[id];
        const fetchedAt = Math.floor(Date.now() / 1000);
        window.__mockModelCatalogV2 = {url: pending.url, text: pending.text, revision: pending.revision, fetchedAt};
        return {text: pending.text, fetchedAt, revision: pending.revision};
    },
    async AIAppDir() { return 'mock://appdata/CandySweet/CaDt-DataLens'; },
    // 未绑定工作区会话的沙盒目录：mock 没有真实磁盘，返回空串表示「无 backing」，
    // 前端按 scopeRootOf 第 2 步落空（与真实后端「会话不存在/无根」同一退路）。
    async AIBackingWorkspace(sessionId: any) { return ''; },
    async AIHomeDir() { return window.__mockHomeDir || 'mock://home'; },
    async AIBuiltinSkillsDir() { return window.__mockBuiltinSkillsDir || ''; },
    async AIExePath() { return window.__mockExePath || 'mock://bin/datalens.exe'; },
    // 记忆 / 权限规则的后端写通道（真实后端：跨窗口锁 + 原子替换）。mock 只记内容；
    // 权限规则的「必须是 JSON 对象」校验照做，免得 dev 下把坏 JSON 当成功。
    async AIMemoryWrite(dir: any, name: any, content: any) {
        const path = String(dir || '').replace(/\/+$/, '') + '/' + name;
        window.__mockWrites = window.__mockWrites || {};
        window.__mockWrites[path] = String(content == null ? '' : content);
        window.__mockMemoryWrites = (window.__mockMemoryWrites || []).concat([{path, name, content}]);
        return path;
    },
    async AIProjectRulesWrite(root: any, jsonText: any) {
        if (String(jsonText || '').trim() === '') throw new Error('权限规则为空');
        const parsed = JSON.parse(jsonText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('权限规则不是合法 JSON 对象：顶层必须是对象');
        }
        const path = String(root || '').replace(/\/+$/, '') + '/.cadt/permissions.json';
        window.__mockWrites = window.__mockWrites || {};
        window.__mockWrites[path] = String(jsonText);
        window.__mockPermissionsWrites = (window.__mockPermissionsWrites || []).concat([{path, jsonText}]);
        return path;
    },
    async AISettingsClassifierStatus(_generation: any) {
        if (window.__mockClassifierStatusError) throw new Error(String(window.__mockClassifierStatusError));
        return window.__mockClassifierStatus || {exists: false, fileCount: 0, bytes: 0, hasWeights: false, hasSamples: false, updatedAt: 0};
    },
    async AIProjectRulesRead(_generation: any) {
        if (window.__mockProjectRulesReadError) throw new Error(String(window.__mockProjectRulesReadError));
        const text = typeof window.__mockProjectRulesText === 'string' ? window.__mockProjectRulesText : '';
        return {exists: !!text, text, size: text.length, displayPath: '.cadt/permissions.json'};
    },
    async AIMemoryList(_generation: any) {
        if (window.__mockMemoryListError) throw new Error(String(window.__mockMemoryListError));
        const entries = Array.isArray(window.__mockMemoryEntries) ? window.__mockMemoryEntries : [];
        return {scope: window.__mockMemoryScope || 'workspace', entries};
    },
    async AIMemoryRead(_generation: any, id: any) {
        if (window.__mockMemoryReadError) throw new Error(String(window.__mockMemoryReadError));
        const texts = window.__mockMemoryTexts || {};
        const name = window.__mockMemoryNames && window.__mockMemoryNames[String(id)];
        if (!(String(id) in texts) || !name) throw new Error('记忆条目已失效或不属于当前工作区，请重新打开记忆列表');
        return {id: String(id), name, text: String(texts[String(id)]), size: String(texts[String(id)]).length, modified: 1700000000000};
    },
    async OpenAIFloatWindow(root: any) { window.__mockAIFloatRoot = root; return null; },
    async OpenSettingsWindow(pane: string, row: string) { this._calls.push('settings-window:' + pane + ':' + row); },
    async GetSettingsWindowRoute() { return {pane: window.__mockStartupSettings || 'general', workspace: '', row: '', generation: '0'}; },
    async SettingsWindowFirstPaint() { return; },
    async SettingsDirectoryReceipt(_id: string, _stage: string) { return false; },
    async SettingsOwnerPageReceipt(_id: string, _status: string) { return true; },
    async SettingsOwnerAction(action: string, generation: string, requestId: string) {
        this._calls.push('settings-owner-action:' + action + ':' + generation + ':' + requestId);
        if (window.__mockSettingsOwnerActionError) throw new Error(String(window.__mockSettingsOwnerActionError));
        return window.__mockSettingsOwnerActionResult || {status: 'ok', message: ''};
    },
    async SettingsOwnerActionClaim(ticket: string, sessionId: string, sessionRoot: string) {
        this._calls.push('settings-owner-action-claim:' + ticket + ':' + sessionId);
        if (window.__mockSettingsOwnerActionClaimError) throw new Error(String(window.__mockSettingsOwnerActionClaimError));
        return window.__mockSettingsOwnerActionClaimResult || {status: 'claimed', claim: 'mock-claim', message: ''};
    },
    async SettingsOwnerActionResult(_ticket: string, _status: string, _message: string) { return true; },
    async OpenSettingsOwnerPage(page: string) { this._calls.push('settings-owner-page:' + page); },
    async OpenSettingsInMainWindow(pane: any) { window.__mockOpenSettingsInMain = pane; return null; },
    async ConsumeStartupSettings() { const pane = window.__mockStartupSettings || ''; window.__mockStartupSettings = ''; return pane; },
    async AIEnsureDir(path: any) {
        window.__mockLastEnsureDir = path;
        const key = String(path || '').replace(/\/+$/, '');
        if (!key) return null;
        const match = key.match(/^([a-z]+:\/\/)(.*)$/i);
        const prefix = match ? match[1] : '';
        const rest = match ? match[2] : key;
        let cur = prefix;
        let prev = '';
        for (const part of rest.split('/')) {
            if (!part) continue;
            cur += (cur && !cur.endsWith('/') ? '/' : '') + part;
            if (!mockTree[cur]) mockTree[cur] = [];
            if (prev && mockTree[prev] && !mockTree[prev].some((entry: any) => entry.name === part && entry.isDir)) {
                mockTree[prev].push({name: part, path: cur, isDir: true});
            }
            prev = cur;
        }
        return null;
    },
    async CheckEncoding(content: any, enc: any) {
        if (enc === 'utf-8' || enc === 'gbk' || enc === 'gb18030') return true;
        if (enc === 'us-ascii') return !/[^\x00-\x7f]/.test(content);
        if (enc === 'iso-8859-1') return !/[^\x00-\xff]/.test(content);
        return true;
    },
    // 子代理写边界判定（能力快照方案 §5.5）的 mock：复用生产侧 pathWithin（与 Go 同语义的
    // 字符串快筛——含 `.`/`..` 段折叠、大小写与分隔符归一、前缀边界），避免「mock 放行、
    // 真机拒绝」的宽严倒挂。符号链接 / junction 不模拟（dev 无真实文件系统，Go 侧才权威）。
    async WriteBoundaryCheck(rootsJSON: any, path: any) {
        let roots = [];
        try { roots = JSON.parse(String(rootsJSON || '[]')); } catch (e) {
            throw new Error('可写根参数无效（需要 JSON 字符串数组）');
        }
        const target = String(path || '');
        if (!target.trim()) throw new Error('没有写入路径');
        if (!Array.isArray(roots) || !roots.length) throw new Error('没有可写根（writableRoots 为空），拒绝写入');
        for (const root of roots) {
            if (pathWithin(target, root)) return target;
        }
        throw new Error('写入路径 "' + target + '" 不在任何可写根内（writableRoots：' + roots.join('、') + '）');
    },
    // 编排 mock：让浏览器 dev 能打开审批卡 / 看板，不模拟真实调度（没有模型会话）。
    _orch: [],
    async OrchestrationPlanPreview(reqJSON: any) {
        const plan = JSON.parse(reqJSON || '{}');
        return {
            valid: Array.isArray(plan.batches) && plan.batches.length > 0,
            errors: Array.isArray(plan.batches) && plan.batches.length > 0 ? [] : ['至少需要一个批次'],
            warnings: [], plan: plan,
            waves: (plan.batches || []).map((b: any) => [b.id]),
            reviewEnabled: !!(plan.policy && plan.policy.review),
            finalReviewEnabled: !!(plan.policy && plan.policy.finalReview),
            finalReviewCount: (plan.policy && plan.policy.finalReviewCount) || 0,
            auditMinMs: 7200000,
        };
    },
    async OrchestrationCreate(reqJSON: any) {
        const plan = JSON.parse(reqJSON || '{}');
        const id = 'orch-mock-' + (this._orch.length + 1);
        this._orch.push({
            id, title: plan.title, goal: plan.goal, status: 'running',
            workspaces: [plan.workspace], parentSessionId: plan.parentSessionId,
            policy: plan.policy || {}, stats: {dispatched: 0, done: 0, failed: 0, rework: 0, tokensUsed: 0, rounds: 0},
            batches: (plan.batches || []).map((b: any) => ({
                id: b.id, title: b.title, kind: 'work', spec: b.spec, owns: b.owns || [],
                dependsOn: b.dependsOn || [], verify: b.verify || [], status: 'pending', attempts: 0,
                writeLog: [], history: [],
            })),
            arbitrationQueue: [], audit: {},
        });
        return {id, status: 'running'};
    },
    async OrchestrationList() {
        return this._orch.map((o: any) => ({
            id: o.id, title: o.title, goal: o.goal, workspace: o.workspaces[0],
            parentSessionId: o.parentSessionId, status: o.status,
            totalWork: o.batches.length, doneWork: o.batches.filter((b: any) => b.status === 'done').length,
            failedWork: o.batches.filter((b: any) => b.status === 'failed').length,
            createdAt: 0, updatedAt: 0, hasAttention: false,
        }));
    },
    async OrchestrationGet(id: any) {
        const o = this._orch.find((x: any) => x.id === id);
        if (!o) throw new Error('编排不存在');
        return {orchestration: o, batches: o.batches, recentEvents: []};
    },
    async OrchestrationClaimBatch() { return {ok: false, reason: 'mock 不派发真实会话'}; },
    async OrchestrationStartBatch() { throw new Error('mock 不派发真实会话'); },
    async OrchestrationAbortStart() {},
    async OrchestrationReport() { return {accepted: true, message: 'mock 回报已受理'}; },
    async OrchestrationAuthorizeWrite() { return {allowed: true}; },
    async OrchestrationTurnEvent() {},
    async OrchestrationControl() { return {ok: true, status: 'running', message: 'mock 已受理'}; },
    async OrchestrationUserControl() { return {ok: true, status: 'running'}; },
    async OrchestrationDelete(id: any) { this._orch = this._orch.filter((o: any) => o.id !== id); },
    async OrchestrationSetArbiter() {},
    async OrchestrationReportArbiterUsage() {},

    // ==================== 审查补齐族（全量审查 P1） ====================
    // dev mock 曾缺 54 个绑定，缺失者在浏览器 dev 模式触达即 `undefined is not a function`
    // （main.ts 的 backend 是裸对象，没有 Proxy 兜底）。下面逐个补同名 stub：
    // 能给可信模拟的给数据，需要真实资源（网络 / git / 服务商）的显式报错。
    // 护栏：test/core/backend-mock-parity.test.ts 断言绑定基线里每个方法这里都有同名实现。

    // ---- 文件状态（写前冲突检测链）----
    async GetFileStatVersion(path: string) { return this.GetFileStat(path); },
    async GetFileStat(path: any) {
        const writes = window.__mockWrites || {};
        const known = Object.prototype.hasOwnProperty.call(writes, path);
        return {exists: !!String(path || ''), mtime: 'mock-mtime', size: known ? String(writes[path] || '').length : 0};
    },
    async SaveFileChecked(path: any, content: any, eol: any, hasBom: any, enc: any, expectMtime: any) {
        await this.SaveFile(path, content, eol, hasBom, enc);
        return {ok: true, conflict: false, mtime: 'mock-mtime'};
    },
    // ---- 运行目录 / 调试台 ----
    async GetRunTempDir() { return 'mock://temp/run'; },
    async DebugConsoleAppend(entries: any) {
        window.__mockDebugConsole = (window.__mockDebugConsole || []).concat(Array.isArray(entries) ? entries : [entries]);
    },
    // ---- AI 会话状态 / 租约 / 定时器 ----
    async SetAIRunning(running: any) { window.__mockAiRunning = !!running; },
    async RunningSessionCount() { return 0; },
    async ResolveSessionWorkspace(id: any) { return String((window.__mockSessionWorkspace || '') || ''); },
    async AISessionIndexPath() { return 'mock://appdata/ai-index.db'; },
    async AISessionObserve(id:string) { return this.AISessionWatch(id); },
    async AISideReviewRead(_id:string, turn:string, _workspace:string) { return {status:'missing',turn}; },
    async AISessionWatch(id: any) {
        window.__mockSessionWatched = window.__mockSessionWatched || new Set();
        window.__mockSessionWatched.add(id);
    },
    async AISessionUnwatch(id: any) {
        if (window.__mockSessionWatched) window.__mockSessionWatched.delete(id);
    },
    async AISessionLeaseReleaseByOwner(owner: any) { return 0; },
    async GroupLeaseReleaseByOwner(owner: any) { return 0; },
    async AIStopShellRun(id: any) { return null; },
    async MarkTimer(id: any, note: any) { return {id, note, at: Date.now()}; },
    // ---- 工作区 / 便签监听（dev 只记账，不真起 watcher）----
    async WatchWorkspaceFor(owner: any, root: any) {
        window.__mockWatchFor = Object.assign(window.__mockWatchFor || {}, {[String(owner)]: String(root || '')});
    },
    async UnwatchWorkspaceFor(owner: any) {
        if (window.__mockWatchFor) delete window.__mockWatchFor[String(owner)];
    },
    async UnwatchAll() { window.__mockWatchFor = {}; },
    // 独立便签入口的真实 store 需要本次监听代号；DEV 用固定正值代。
    async MemoWatch(scope: any, workspace: any) {
        window.__mockMemoWatch = Object.assign(window.__mockMemoWatch || {}, {[String(scope) + '|' + String(workspace || '')]: true});
        return scope === 'workspace' ? '1' : '';
    },
    async MemoUnwatch(scope: any, workspace: any) {
        if (window.__mockMemoWatch) delete window.__mockMemoWatch[String(scope) + '|' + String(workspace || '')];
    },
    // ---- AI 产物 / 工作日志 / 配置备份 ----
    async AITurnReviewBegin() { return ''; },
    async AITurnReviewSave() { return {attempted:false}; },
    async AITurnReviewSeal(_session: string, turn: string) { return {status:'missing', turn}; },
    async AITurnReviewRead(_session: string, turn: string) { return {status:'missing', turn}; },
    async AITurnReviewPolicy() {},
    async AITurnReviewPin() {},
    async AITurnReviewClear() {},
    async AIArtifactWrite(sessionID: any, name: any, content: any) {
        const key = String(sessionID) + '/' + String(name);
        window.__mockArtifacts = window.__mockArtifacts || {};
        window.__mockArtifacts[key] = String(content == null ? '' : content);
        return 'mock://artifacts/' + key;
    },
    async AIArtifactRead(sessionID: any, name: any) {
        return ((window.__mockArtifacts || {})[String(sessionID) + '/' + String(name)]) || '';
    },
    async AIArtifactClear(sessionID: any) {
        const store = window.__mockArtifacts || {};
        const prefix = String(sessionID) + '/';
        Object.keys(store).filter((k) => k.indexOf(prefix) === 0).forEach((k) => { delete store[k]; });
    },
    async AIArtifactClearAll() { window.__mockArtifacts = {}; },
    async AIWorklogAppend(root: any, title: any, summary: any) {
        return 'mock://logs/' + String(root || '') + '/' + String(title || '');
    },
    async AIConfigBackupSealed() { return ''; },
    // ---- 生图 / 视频：需要真实服务商与密钥，mock 明确拒绝而不是假装成功 ----
    async AIGenHTTPRequest(specJSON: any) {
        throw new Error('dev mock 不发起真实生成请求（需要配置服务商与密钥）');
    },
    async AIGenSaveProducts(specJSON: any) {
        throw new Error('dev mock 不落盘生成物（没有真实生成结果）');
    },
    // ---- 截图 / 浏览器归属 ----
    async CaptureAppScreenshot() { return MOCK_PIXEL_PNG; },
    async CaptureAppScreenshotRegion(x: any, y: any, width: any, height: any) { return MOCK_PIXEL_PNG; },
    // ---- 屏幕截图（internal/screencap）：dev 没有真实屏幕，握手回固定窗口名、区域恒未命中 ----
    async ScreenCaptureStart() {},
    // 延迟截图：dev 没有桌面气泡，调用到此为止
    async ScreenCaptureDelay(seconds: any) {},
    async ScreenCaptureProgress(stage: any) { return 'capture'; },
    async ScreenCaptureRegionAt(x: any, y: any) { return {found: false, x: 0, y: 0, width: 0, height: 0}; },
    async ScreenCaptureFinish(dataURL: any, action: any) {
        return {ok: true, canceled: false, copied: action === 'copy', path: '', message: 'dev mock：没有真的' + (action === 'copy' ? '复制' : '保存')};
    },
    async ScreenCaptureDismiss() {},
    async ScreenCaptureClaim() { return 'capture'; },
    async ScreenCaptureRelease() {},
    // ---- 钉在桌面：dev 没有桌面可钉，只记一下次数 ----
    async ScreenCapturePin() { window.__mockPinned = (window.__mockPinned || 0) + 1; },
    async ScreenCapturePinReady() {},
    async ScreenCapturePinZoom() {},
    async ScreenCapturePinCopy() {},
    async ScreenCapturePinSave() {
        return {ok: false, canceled: true, copied: false, path: '', message: 'dev mock：没有真的保存'};
    },
    // ---- 文字识别：dev 没有外部工具，也没有结果窗的事件链；结果窗单独调试时按 token 给一段假结果 ----
    async ScreenCaptureOCR() {},
    async ScreenCaptureOCRText(token: any) {
        return token ? '这是 dev mock 的识别结果。\n第二行文字：截图文字识别的结果窗。' : '';
    },
    // 记住上次选区：dev 的遮罩页没有真实帧，调用到此为止即可
    async ScreenCaptureRememberSelection() {},
    // ---- 发给 AI / 应用内打开：dev 没有 Go 的内存仓，也没有主窗口的事件链，调用到此为止 ----
    async ScreenCaptureToAI() {},
    async ScreenCaptureOpenInApp() {},
    async ScreenCaptureReleaseImage() {},
    // 截图设置的内存态：保存绑定改它、读取绑定回它，浏览器里能试设置页的「截图」组。
    // 文字识别的候选是一份假的 ocr 槽（两家）：下拉、选中项与回读都在浏览器里走得通。
    async GetScreenCaptureSettings() { return mockCaptureSettingsView(); },
    async SaveScreenCaptureSettings(saveDir: any, copyOnSave: any, includeCursor: any, rememberSelection: any, ocrChoice: any) {
        const state = mockCaptureSettings();
        if (saveDir && !/^[A-Za-z]:[\\/]/.test(String(saveDir))) throw new Error('保存目录必须是绝对路径');
        const choice = String(ocrChoice || '').trim();
        if ((state.ocrBackends || []).length > 0 && !(state.ocrBackends as any[]).some((item) => item.name === choice)) {
            throw new Error('文字识别的后端不在已配置的 OCR 里');
        }
        Object.assign(state, {saveDir: String(saveDir || '').trim(), copyOnSave: !!copyOnSave, includeCursor: !!includeCursor, rememberSelection: !!rememberSelection, ocrChoice: choice});
        return mockCaptureSettingsView();
    },
    // ---- 全局快捷键（internal/hotkeys）：dev mock 维护内存态，模拟改键 / 清除 / 恢复默认 ----
    async GetGlobalHotkeys() { return mockHotkeyView(); },
    async SetGlobalHotkeysEnabled(enabled: any) {
        mockHotkeyState().enabled = !!enabled;
        return mockHotkeyView();
    },
    async SetGlobalHotkey(action: any, accel: any) {
        const state = mockHotkeyState();
        const id = String(action || '');
        if (!mockHotkeyDefs.some((d) => d.id === id)) throw new Error('未知的全局快捷键动作：' + id);
        const raw = String(accel || '').trim();
        state.bindings[id] = raw;
        return mockHotkeyView();
    },
    async ResetGlobalHotkeys() {
        const state = mockHotkeyState();
        state.enabled = true;
        state.bindings = {};
        return mockHotkeyView();
    },
    async BrowserCloseByOwner(hwnd: any) { return 0; },
    async BrowserEnsureZ(id: any) { return null; },
    // ---- 补丁族：内存表模拟「保存 → 列出 → 预览 → 应用 / 回滚 / 删除」----
    async PatchStoreDir(root: any) { return String(root || '') + '\\.cadt\\patches'; },
    async PatchPreviewText(text: any, root: any) { return mockPatchPreview(text, root); },
    async PatchParseText(text: any) { return mockPatchPreview(text, ''); },
    async PatchPreviewFile(path: any, root: any) { return mockPatchPreview('+++ b/' + String(path || '') + '\n', root); },
    async PatchRepreview(planID: any, allowOffset: any, ignoreWhitespace: any) {
        const entry = (window.__mockPatchStore || {})[String(planID)];
        return mockPatchPreview(entry ? entry.text : '', entry ? entry.root : '', entry ? entry.summary : '');
    },
    async PatchSave(root: any, summary: any, text: any) {
        const preview = mockPatchPreview(text, root, summary);
        window.__mockPatchStore = window.__mockPatchStore || {};
        window.__mockPatchStore[preview.planId] = {text, root, summary, patchId: preview.patchId};
        window.__mockPatchText = window.__mockPatchText || {};
        window.__mockPatchText[preview.patchId] = String(text || '');
        window.__mockPatches = (window.__mockPatches || []).concat([{
            id: preview.patchId,
            summary: preview.summary,
            fileName: preview.patchId + '.patch',
            createdAt: preview.createdAt,
            root: String(root || ''),
            files: preview.files.map((f: any) => f.relPath),
            added: preview.added,
            removed: preview.removed,
            status: 'saved',
        }]);
        return preview;
    },
    async PatchList(root: any, limit: any) {
        return (window.__mockPatches || []).slice(0, Number(limit) > 0 ? Number(limit) : 50);
    },
    async PatchReadText(path: any) {
        const store = window.__mockPatchText || {};
        const hit = Object.keys(store).find((id) => id && String(path || '').indexOf(id) >= 0);
        return hit ? store[hit] : '';
    },
    async PatchApply(planID: any, files: any, hunks: any, mode: any) {
        const list = Array.isArray(files) ? files : [];
        // 把补丁库里的对应记录标成已应用（真实后端同样会更新 status）
        const entry = (window.__mockPatchStore || {})[String(planID)];
        if (entry && window.__mockPatches) {
            window.__mockPatches.forEach((p: any) => { if (p.id === entry.patchId) p.status = 'applied'; });
        }
        return {
            ok: true, mode: String(mode || 'apply'), applied: list.length, skipped: 0,
            added: list.length, removed: 0,
            files: list.map((relPath: any) => ({relPath, status: 'applied', added: 1, removed: 0})),
        };
    },
    async PatchRevert(patchID: any, root: any, onConflict: any) {
        if (window.__mockPatches) {
            window.__mockPatches.forEach((p: any) => { if (p.id === patchID) p.status = 'reverted'; });
        }
        return {ok: true, message: 'mock 已回滚', files: []};
    },
    async PatchDelete(id: any, root: any) {
        window.__mockPatches = (window.__mockPatches || []).filter((p: any) => p.id !== id);
    },
    // ---- MCP：接真实服务器的通道一律显式报错，其余给可信空壳 ----
    async MCPCallTool(publicName: any, args: any, timeoutMs: any) {
        // 形状同 Go 的 mcp.CallResult（text / isError / image）：mock 不产生结果图。
        return {text: '(mock) ' + String(publicName) + ' 已收到调用参数：' + String(args || '{}'), isError: false, image: null};
    },
    async MCPDesktopControl(session: string, active: boolean) { return null; },
    async MCPDesktopHeartbeat(_owner: string) { return true; },
    // 桌面执行器操控（desktop_worker）：mock 只回形状同 Go 的 DesktopWorkerInfo，不启子进程。
    async MCPDesktopWorker(action: string) {
        const op = String(action || 'status');
        return {
            action: op, state: 'standby', toolCount: 23,
            running: false, control: false, stopped: false,
        };
    },
    // 凭据保管：mock 与真实实现同口径，只返回引用与用途，不保存值。
    // set 保管一条（ref 畁空自动编号），clear 按 ref 撤回、ref 为空全部撤回。
    async MCPDesktopSecret(_owner: string, action: string, ref: string, label: string, _value: string): Promise<string[]> {
        const all: string[] = ((window as any).__mockDesktopSecrets = (window as any).__mockDesktopSecrets || []);
        if (action === 'clear') {
            const kept = ref ? all.filter((item) => !item.startsWith(ref)) : [];
            return ((window as any).__mockDesktopSecrets = kept);
        }
        const name = ref || 'cred_' + (all.length + 1);
        const next = all.filter((item) => !item.startsWith(name));
        next.push(name + (label ? '(' + label + ')' : ''));
        return ((window as any).__mockDesktopSecrets = next);
    },
    async MCPListServerTools(name: any) { return []; },
    async MCPProbeServer(name: any, cfg: any) {
        return {stage: 'connect', error: 'dev mock 不连真实 MCP 服务器', tools: [], toolCount: 0, durationMs: 0, closeConfirmed: true};
    },
    async MCPRestartServer(name: any) { return null; },
    async MCPSetServerEnabled(name: any, enabled: any) { return null; },
    async MCPWriteConfig(cfg: any) {
        if (cfg && typeof cfg.desktopOverlay === 'boolean') (window as any).__mockDesktopOverlay = cfg.desktopOverlay;
        return null;
    },
    // P4：Registry 浏览（dev：静态候选，足够冒烟搜索→点选→填字段链路）。
    async MCPRegistrySearch(query: any, limit: any) {
        const q = String(query || '').toLowerCase();
        const all = [
            {name: 'io.modelcontextprotocol/everything', title: 'everything', description: '全部能力演示（mock）', version: '1.0.0', status: 'active', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-everything'], registryType: 'npm'},
            {name: 'com.example/remote-demo', title: 'remote-demo', description: '远程服务（mock）', version: '2.0.0', status: 'active', transport: 'http', url: 'https://api.example.com/mcp', registryType: 'remote'},
        ];
        return all.filter((c: any) => !q || String(c.name).toLowerCase().includes(q) || String(c.description).toLowerCase().includes(q));
    },
    // ---- git 隔离区回灌（需真实仓库，按 gitmock 场景开关）----
    async GitPatchID(diffText: any) { return 'mock' + String(diffText || '').length; },
    async GitWorktreeDiffSinceBase(dir: any, baseSha: any, path: any, maxLines: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        const p = String(path || 'sample.js');
        return 'diff --git a/' + p + ' b/' + p + '\n--- a/' + p + '\n+++ b/' + p + '\n@@ -1,1 +1,2 @@\n old line\n+since base\n';
    },
    async GitWorktreeMergePreview(dir: any, name: any, baseSha: any) {
        if (!mockScenario.has('gitmock')) {
            return {supported: false, reason: 'mock 无 git', clean: true, applicable: [], alreadyApplied: [], conflicted: [], messages: []};
        }
        return {supported: true, clean: true, applicable: ['sample.js'], alreadyApplied: [], conflicted: [], messages: ['mock: 预检通过（无冲突）']};
    },
    async GitWorktreeMergeApply(dir: any, name: any, baseSha: any, paths: any, mode: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        const list = Array.isArray(paths) ? paths : [];
        return {
            supported: true, mode: mode === 'atomic' ? 'atomic' : 'partial', applied: list.length, skipped: 0,
            added: list.length, removed: 0,
            files: list.map((relPath: any) => ({relPath, status: 'applied', added: 1, removed: 0})),
            message: 'mock 已回灌',
        };
    },
    async GitWorktreeSnapshotPatch(dir: any, name: any, baseSha: any) {
        if (!mockScenario.has('gitmock')) throw new Error('mock 无 git');
        return 'diff --git a/sample.js b/sample.js\n--- a/sample.js\n+++ b/sample.js\n@@ -1,1 +1,2 @@\n old line\n+snapshot\n';
    },
};

// 1×1 透明 PNG：截图类 mock 的占位返回值（前端只关心「有没有图」）。
const MOCK_PIXEL_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

// 补丁预览的 mock 构造：从 unified diff 文本里数出文件与增删行，形状对齐
// internal/patch 的 PatchPreview（planId/patchId/summary/files[].relPath/added/removed）。
function mockPatchPreview(text: any, root: any, summary?: any) {
    const body = String(text == null ? '' : text);
    const relPaths: string[] = [];
    const re = /^\+\+\+ (?:b\/)?(.+)$/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) {
        const rel = String(m[1] || '').trim();
        if (rel && rel !== '/dev/null' && relPaths.indexOf(rel) < 0) relPaths.push(rel);
    }
    let added = 0;
    let removed = 0;
    for (const line of body.split('\n')) {
        if (line.indexOf('+++') === 0 || line.indexOf('---') === 0) continue;
        if (line.indexOf('+') === 0) added++;
        else if (line.indexOf('-') === 0) removed++;
    }
    const stamp = relPaths.length + '-' + added + '-' + removed;
    const patchId = 'mockpatch-' + stamp;
    return {
        planId: 'mockplan-' + stamp,
        patchId,
        summary: String(summary || ('改动 ' + relPaths.length + ' 个文件')),
        root: String(root || ''),
        patchPath: 'mock://patches/' + patchId + '.patch',
        files: relPaths.map((relPath) => ({
            relPath, kind: 'modify', status: 'ok', added, removed, offset: 0, hunks: [],
        })),
        added, removed,
        applicable: relPaths.length > 0,
        createdAt: Date.now(),
        defaultMode: 'apply',
    };
}



const mockRt: any = {
    _max: false,
    _calls: [],
    _events: {},
    EventsOn(name: any, cb: any) {
        (this._events[name] = this._events[name] || []).push(cb);
        return () => { this._events[name] = (this._events[name] || []).filter((fn: unknown) => fn !== cb); };
    },
    EventsEmit(name: any, data: any) {
        (this._events[name] || []).slice().forEach((cb: any) => cb(data));
    },
    async WindowIsMaximised() { return this._max; },
    WindowToggleMaximise() { this._max = !this._max; this._calls.push('toggle:' + this._max); },
    WindowMinimise() { this._calls.push('min'); },
    WindowUnminimise() { this._calls.push('unmin'); },
    WindowClose() { this._calls.push('close'); },
    Quit() { this._calls.push('quit'); },
    WindowSetTitle(title: any) { this._title = title; this._calls.push('title:' + title); },
    WindowSetAlwaysOnTop(b: any) { window.__mockAlwaysOnTop = !!b; this._topmost = !!b; this._calls.push('topmost:' + !!b); },
    WindowFullscreen() { this._fs = true; this._calls.push('fs:on'); },
    WindowUnfullscreen() { this._fs = false; this._calls.push('fs:off'); },
    async WindowIsFullscreen() { return !!this._fs; },
    BrowserOpenURL(url: any) { window.__mockOpenUrl = url; this._calls.push('url:' + url); },
};
// 调试/测试用：暴露 mock 运行时（仅 mock 场景存在）
// 裸 rt 别名：mockBackend 里 RunExec / term-out / cmd-exit 等事件都写 ，
// 模块里此前没有 rt 绑定（浏览器 dev 下静默 ReferenceError，事件从未发出）。统一指向 mockRt。
const rt = mockRt;
window.__mockRt = mockRt;

// dev mock 的全局快捷键内存态（设置页快捷键卡片用）。
const mockHotkeyDefs = [
    {id: 'mainWindow', label: '显示 / 隐藏主窗口', defaultAccel: 'Ctrl+Alt+W'},
    {id: 'aiFloat', label: 'AI 浮窗', defaultAccel: 'Ctrl+Alt+A'},
    {id: 'terminal', label: '主窗口终端面板', defaultAccel: 'Ctrl+Alt+T'},
    {id: 'debug', label: '调试控制台', defaultAccel: 'Ctrl+Alt+D'},
    {id: 'capture', label: '屏幕截图', defaultAccel: 'Ctrl+Alt+X'},
];
/** 截图设置的内存态（挂 window 上，HMR 重载不丢）：dev mock 没有真的 config.json。 */
function mockCaptureSettings() {
    const w = window as any;
    w.__mockCaptureSettings = w.__mockCaptureSettings || {
        supported: true, enabled: true, hotkey: 'Ctrl+Alt+X', hotkeyRegistered: true,
        saveDir: '', copyOnSave: false, defaultSaveDir: '', includeCursor: false, rememberSelection: false,
        // 假的 ocr 槽：与外部工具页的真实配置无关（dev 没有真的 tools.json）。
        ocrChoice: '', ocrBackends: [{name: 'backend-1', label: 'dev-mock · ocr'}, {name: 'backend-2', label: 'local-paddle · ocr_windows'}],
    };
    return w.__mockCaptureSettings;
}
/** 截图设置视图：文字识别的选中项按「不在候选里就用第一家」落定（与 Go 侧 capability.Slot 同口径）。 */
function mockCaptureSettingsView() {
    const state = mockCaptureSettings();
    const backends: any[] = state.ocrBackends || [];
    const chosen = backends.find((item) => item.name === state.ocrChoice) || backends[0] || null;
    return {...state, ocrChoice: chosen ? chosen.name : '', ocrBackend: chosen ? chosen.label : ''};
}
function mockHotkeyState() {
    const w = window as any;
    w.__mockGlobalHotkeys = w.__mockGlobalHotkeys || {enabled: true, bindings: {}};
    return w.__mockGlobalHotkeys as {enabled: boolean; bindings: Record<string, string>};
}
function mockHotkeyView() {
    const state = mockHotkeyState();
    return {
        enabled: state.enabled,
        supported: true,
        items: mockHotkeyDefs.map((d) => {
            const accel = Object.prototype.hasOwnProperty.call(state.bindings, d.id) ? state.bindings[d.id] : d.defaultAccel;
            return {id: d.id, label: d.label, defaultAccel: d.defaultAccel, accel: accel || '', registered: !!accel, error: ''};
        }),
    };
}

export {mockBackend, mockRt};

let mockAutoStart = false;
