// Keep lexical planning separate from host-side authorization and disk checks.
export type WorkspaceMember = {id: string; alias: string; path: string};
export type WorkspaceProfile = {
    id: string; revision: number; name: string; icon: string; color: string; major: string;
    roots: WorkspaceMember[]; retiredAliases: string[];
};
export type WorkspaceProfileDraft = {
    id: string; expectedRevision: number; name: string; icon: string; color: string;
    majorIndex: number; roots: WorkspaceMember[];
};
export type WorkspaceReference = {workspaceId: string; rootId: string; relativePath: string};
export type WorkspaceCandidate = WorkspaceReference & {
    revision: number; projectRoot: string; actualRoot: string; displayPath: string; isMajor: boolean;
};
export type WorkspacePathPurpose = 'file' | 'directory';
type Code = 'LEGACY' | 'INVALID_MEMBER_PATH' | 'PATH_ESCAPE' | 'ROOT_PROTECTED'
    | 'SOURCE_UNAVAILABLE' | 'STALE_REFERENCE' | 'UNSUPPORTED_MEMBER_PATH';
type Result = {code: 'OK'; target: WorkspaceCandidate} | {code: Code};

const allowedAliasRune = /^[\p{L}\p{N}._-]$/u;
const uriPrefix = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i;
// Go strings.TrimSpace and simple rune-based lowercasing, not locale-specific case operations.
const trimAlias = (s: string) => s.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
const aliasText = (s: string) => trimAlias(s).normalize('NFC');
const simpleLower = (s: string) => Array.from(s, rune => rune === '\u0130' ? 'i' : rune.toLowerCase()).join('');
const aliasKey = (s: string) => simpleLower(aliasText(s));

export function validWorkspaceAlias(alias: string): boolean {
    const text = aliasText(alias);
    return text !== '' && text !== '.' && text !== '..' && Array.from(text).every(rune => allowedAliasRune.test(rune));
}

export function suggestWorkspaceAlias(name: string, occupied: readonly string[]): string {
    let generated = '';
    let replaced = false;
    let hasAllowed = false;
    for (const rune of aliasText(name)) {
        if (allowedAliasRune.test(rune)) {
            generated += rune;
            replaced = false;
            hasAllowed = true;
        } else if (!replaced) {
            generated += '-';
            replaced = true;
        }
    }
    const base = hasAllowed && validWorkspaceAlias(generated) ? generated : 'root';
    const keys = new Set(occupied.map(aliasKey));
    const key = aliasKey(base);
    if (!keys.has(key)) return base;
    let i = 2;
    while (keys.has(key + '-' + i)) i++;
    return base + '-' + i;
}

function foldRelative(raw: string, purpose: WorkspacePathPurpose): {code: 'OK'; path: string} | {code: Code} {
    const normalized = raw.replace(/\\/g, '/');
    if ((purpose !== 'directory' && purpose !== 'file') || normalized.startsWith('/') ||
        /[:<>"|?*\p{Cc}]/u.test(normalized)) return {code: 'INVALID_MEMBER_PATH'};
    const parts: string[] = [];
    for (const piece of normalized.split('/')) {
        if (!piece || piece === '.') continue;
        if (piece === '..') {
            if (parts.length === 0) return {code: 'PATH_ESCAPE'};
            parts.pop();
        } else {
            const stem = piece.split('.')[0].replace(/ +$/, '');
            if (/[. ]$/.test(piece) || reserved.test(stem)) return {code: 'INVALID_MEMBER_PATH'};
            parts.push(piece);
        }
    }
    if (!parts.length && purpose !== 'directory') return {code: 'ROOT_PROTECTED'};
    return {code: 'OK', path: parts.join('/')};
}

// Declared path fields may use this before any legacy normalization. Do not
// scan free text, URLs, patterns, shell commands or patch contents.
export function isWorkspaceQualifiedPath(raw: string): boolean {
    const text = raw.trim().replace(/^["']|["']$/g, '');
    const sep = text.indexOf('::');
    return sep >= 0 && !uriPrefix.test(text) && !/[/\\]/.test(text.slice(0, sep));
}

export function parseWorkspacePath(profile: WorkspaceProfile, raw: string, purpose: WorkspacePathPurpose, supported: boolean): Result {
    const sep = raw.indexOf('::');
    if (sep < 0 || uriPrefix.test(raw)) return {code: 'LEGACY'};
    const alias = raw.slice(0, sep);
    if (/[/\\]/.test(alias)) return {code: 'LEGACY'};
    if (!supported) return {code: 'UNSUPPORTED_MEMBER_PATH'};
    if (alias !== trimAlias(alias) || !validWorkspaceAlias(alias)) return {code: 'INVALID_MEMBER_PATH'};
    const rel = foldRelative(raw.slice(sep + 2), purpose);
    if (rel.code !== 'OK') return rel;
    const root = profile.roots.find(member => aliasKey(member.alias) === aliasKey(alias));
    if (!root) return {code: 'SOURCE_UNAVAILABLE'};
    return resolveWorkspaceReference(profile, {workspaceId: profile.id, rootId: root.id, relativePath: rel.path}, purpose);
}

export function resolveWorkspaceReference(profile: WorkspaceProfile, ref: WorkspaceReference, purpose: WorkspacePathPurpose): Result {
    if (!ref.workspaceId || ref.workspaceId !== profile.id || !ref.rootId) return {code: 'STALE_REFERENCE'};
    const rel = foldRelative(ref.relativePath, purpose);
    if (rel.code !== 'OK') return rel;
    const root = profile.roots.find(member => member.id === ref.rootId);
    const major = profile.roots.find(member => member.id === profile.major);
    if (!root || !major) return {code: 'STALE_REFERENCE'};
    return {code: 'OK', target: {
        ...ref, relativePath: rel.path, revision: profile.revision, projectRoot: major.path, actualRoot: root.path,
        displayPath: root.alias + '::' + rel.path, isMajor: root.id === major.id,
    }};
}

// Only for callers allowed to see the complete profile, including retired names.
export function missingWorkspaceAliasCode(profile: WorkspaceProfile, alias: string): 'RETIRED_ALIAS' | 'UNKNOWN_ALIAS' {
    return profile.retiredAliases.some(name => aliasKey(name) === aliasKey(alias)) ? 'RETIRED_ALIAS' : 'UNKNOWN_ALIAS';
}

// Caller must furnish an already-verified target and canonical members from one disk snapshot.
export function workspaceCandidateFromCanonicalPath(profile: WorkspaceProfile, absolute: string, purpose: WorkspacePathPurpose): Result {
    const pieces = absolute.replace(/\\/g, '/').split('/');
    let ref: WorkspaceReference | undefined;
    for (const root of profile.roots) {
        const base = root.path.replace(/\\/g, '/').replace(/\/+$/, '');
        const win = /^[a-zA-Z]:/.test(base);
        if (!base || (!win && (!base.startsWith('/') || base.startsWith('//')))) continue;
        const dirs = base.split('/');
        if (pieces.length < dirs.length || !dirs.every((item, i) => win ? simpleLower(item) === simpleLower(pieces[i]) : item === pieces[i])) continue;
        if (ref) return {code: 'SOURCE_UNAVAILABLE'};
        ref = {workspaceId: profile.id, rootId: root.id, relativePath: pieces.slice(dirs.length).join('/')};
    }
    return ref ? resolveWorkspaceReference(profile, ref, purpose) : {code: 'SOURCE_UNAVAILABLE'};
}
