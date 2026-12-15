// Synthetic fixture shared by Chromium tests and the isolated desktop WebView2 smoke.
export async function exerciseInteractionThemeGallery(api: any, check: (condition: unknown, label: string) => void) {
    for (const theme of api.BUILTIN_UI_THEMES.filter(theme => ['dark', 'light'].includes(theme.id))) {
        document.documentElement.dataset.theme = theme.id;
        for (const [key, value] of Object.entries(theme.vars)) {
            document.documentElement.style.setProperty(key, String(value));
        }
        const host = document.createElement('section');
        document.body.append(host);
        const scroller = document.createElement('div');
        const header = document.createElement('header');
        const section = document.createElement('section');
        header.textContent = 'Heading'; section.textContent = 'Content';
        scroller.style.cssText = 'max-height:80px;overflow-y:auto';
        section.style.minHeight = '190px';
        scroller.append(header, section);
        host.append(scroller);
        const items = [{id:'a', label:'First'}, {id:'b', label:'Second'}];
        const choices = items.map(item => ({...item, value:item.id}));
        const content = () => Object.assign(document.createElement('div'), {textContent:'Shared content'});
        const cases = [
            api.createFlightLightbox({images:[{src:'file:///synthetic.png',alt:'Preview'}],label:'Preview'}),
            api.createShowMore({content:'Shared content. '.repeat(60),lines:2}),
            api.createProgressiveImage({src:'file:///synthetic.png',alt:'Preview'}),
            api.createLogoMarquee({items:['First','Second'],label:'Clients'}),
            api.createTextReveal({text:'Shared text'}),
            api.createDetentSlider({label:'Zoom',min:0,max:100,stops:[0,50,100]}),
            api.createSwipeDeck({items,render:item=>item.label}),
            api.createReorderList({label:'Queue',items}),
            api.createLongPressPreview({label:'Preview',preview:'Shared text'}),
            api.createSortableTable({label:'Table',rows:items,keyOf:item=>item.id,columns:[{label:'Name',value:item=>item.label}]}),
            api.createFilterGrid({label:'Filter',items,filters:[{value:'all',label:'All',test:()=>true}],render:item=>item.label}),
            api.createValueFlash({label:'Rate',value:23}),
            api.createSegmentMeter({label:'Capacity',value:23,max:100}),
            api.createHeatCells({label:'Activity',cells:[{label:'Monday',count:2}]}),
            api.createQuotaRing({label:'Quota',value:23,max:100}),
            api.attachStickyHeader({scroller,header}),
            api.createReadingProgress({scroller}),
            api.createScrollSpy({scroller,sections:[{label:'Content',target:section}]}),
            api.createSnapCarousel({slides:['First','Second']}),
            api.attachHideOnScroll({scroller,header}),
            api.createAccordion({items:choices.map(item=>({...item,content:content()}))}),
            api.createTabs({items:choices.map(item=>({...item,content:content()}))}),
            api.createSegmentedChoice({items:choices,value:'a'}),
            api.createNewItemsPill({scroller}),
            api.createProgressHandoff({percent:20}),
            api.createStreamingText({text:'Shared text'}),
            api.createLoadMore({scroller,load:async()=>({nodes:[],cursor:null})}),
            api.createSkeletonSwap({content:content(),loading:true}),
            api.createSpringSwitch({label:'Enabled'}),
            api.createNumberStepper({label:'Pages',min:0,max:10,value:2}),
            api.createShortcutKeys({keys:['Shift','K']}),
            api.createCopyButton({text:'Shared text',copy:async()=>true}),
            api.createLoadingButton({label:'Save',run:async()=>{}}),
            api.createHoldToConfirm({label:'Confirm',onConfirm:()=>{}}),
            api.createLikeBurst({label:'Like',count:3}),
            api.createRipple({label:'Select'}),
            api.createIconMorph({label:'Play',kind:'play'}),
            api.createPressDepth({label:'Press'}),
            api.createReactionBar({label:'Reactions',items:[{id:'a',label:'Like',emoji:'👍',count:1}]}),
            api.createStatusTag({kind:'done',label:'Ready'}),
        ];
        check(cases.length===40, 'all requested controls');
        for (const [index, instance] of cases.entries()) {
            check(instance && instance.element instanceof HTMLElement, 'public control '+(index+1));
            if (!instance.element.isConnected) host.append(instance.element);
        }
        const styled = (selector: string) => getComputedStyle(host.querySelector<HTMLElement>(selector)!);
        check(styled('.ui-more-mask').overflow === 'clip', theme.id+' motion stylesheet');
        check(styled('.ui-dx-list').display === 'grid', theme.id+' data stylesheet');
        check(styled('.ui-nav-reel').scrollSnapType.includes('mandatory'), theme.id+' navigation stylesheet');
        check(styled('.uia-button').getPropertyValue('--uia-edge').trim().length > 0, theme.id+' actions stylesheet');
        check(host.querySelectorAll('button').length>10, theme.id+' native controls');
        check(host.textContent.includes('Shared'), theme.id+' caller-owned content');
        await Promise.resolve();
        for (const instance of cases.reverse()) instance.dispose?.();
        host.remove();
    }
    return {components: 40, themes: 2};
}
