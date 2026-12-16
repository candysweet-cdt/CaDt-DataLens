// One renderer, one document. Keep the revision gate independent of Ace/Wails.
export class LightState {
    generation = 0;
    revision = 0;
    dirty = false;
    conflict = false;
    frozen = false;
    readOnly = true;

    mounted(generation: number, readOnly: boolean) {
        this.generation = generation;
        this.revision = 0;
        this.dirty = this.conflict = false;
        this.readOnly = readOnly;
    }
    edited() {
        if (this.frozen || this.readOnly) return false;
        this.revision++;
        this.dirty = true;
        return true;
    }
    saved(generation: number, revision: number) {
        if (this.generation !== generation || this.revision !== revision) return false;
        this.dirty = this.conflict = false;
        return true;
    }
}

export function parsePosition(s: string): [number, number] | null {
    const p = /^([1-9]\d{0,8})(?:[:：,，]([1-9]\d{0,8}))?$/.exec(s.trim());
    return p ? [Number(p[1]), Number(p[2] || '1')] : null;
}
