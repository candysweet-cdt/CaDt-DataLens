import {overlayStack} from './overlay-stack.ts';

export type DismissibleLayer = {
    id: string;
    kind: 'modal' | 'lightbox' | 'popover' | 'menu';
    element: HTMLElement;
    close: () => void;
    anchor?: HTMLElement;
    outside?: boolean;
    alive?: () => boolean;
};

// Public teardown scope for an already-created layer, without exposing the global stack.
export function attachDismissibleLayer(layer: DismissibleLayer, signal: AbortSignal): () => void {
    if (signal.aborted) return () => undefined;
    const handle=overlayStack.open({
        id:layer.id, kind:layer.kind, el:layer.element, anchor:layer.anchor,
        closeOnOutsideClick:layer.outside, isAlive:()=>layer.element.isConnected && !signal.aborted && (layer.alive?.() ?? true),
        onClose:()=>{layer.close();return true},
    });
    function dispose(): void {
        signal.removeEventListener('abort', dispose);
        handle.dispose();
    }
    signal.addEventListener('abort',dispose,{once:true});
    return dispose;
}
