// The composition root connects the view once per window, before the sidebar mounts.
// No pointer to the active conversation or workspace enters this contract.
export type StewardView = {element:HTMLElement; attach:()=>void; detach:()=>void};
export type StewardTabs = {
    open:(view:StewardView)=>void;
    badge:(unread:boolean)=>void;
    present:(id:string,giveBack:()=>void)=>boolean;
    release:()=>void;
};
let tab:StewardTabs|undefined;
export function connectStewardTab(port:StewardTabs){tab=port}
export function stewardTabs(){
    if(!tab)throw new Error('请在主窗口打开管家');
    return tab;
}
