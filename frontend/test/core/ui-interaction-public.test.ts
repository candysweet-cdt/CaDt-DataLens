import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as ui from '../../src/core/ui/public.ts';
import {inventory} from '../../lab/interior/inventory.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

const exportsInOrder = [
    "createFlightLightbox",
    "createShowMore",
    "createProgressiveImage",
    "createLogoMarquee",
    "createTextReveal",
    "createDetentSlider",
    "createSwipeDeck",
    "createReorderList",
    "createLongPressPreview",
    "createSortableTable",
    "createFilterGrid",
    "createValueFlash",
    "createSegmentMeter",
    "createHeatCells",
    "createQuotaRing",
    "attachStickyHeader",
    "createReadingProgress",
    "createScrollSpy",
    "createSnapCarousel",
    "attachHideOnScroll",
    "createAccordion",
    "createTabs",
    "createSegmentedChoice",
    "createNewItemsPill",
    "createProgressHandoff",
    "createStreamingText",
    "createLoadMore",
    "createSkeletonSwap",
    "createSpringSwitch",
    "createNumberStepper",
    "createShortcutKeys",
    "createCopyButton",
    "createLoadingButton",
    "createHoldToConfirm",
    "createLikeBurst",
    "createRipple",
    "createIconMorph",
    "createPressDepth",
    "createReactionBar",
    "createStatusTag"
] as const;

const promoted = [
    "lightbox",
    "show-more",
    "blur-up-image",
    "logo-marquee",
    "text-reveal",
    "slider-detents",
    "swipe-deck",
    "reorder-list",
    "long-press",
    "sortable-table",
    "filter-grid",
    "value-flash",
    "segment-meter",
    "heat-cells",
    "quota-ring",
    "sticky-header",
    "reading-progress",
    "scroll-spy",
    "snap-carousel",
    "hide-on-scroll",
    "accordion",
    "tabs",
    "segmented-control",
    "new-items-pill",
    "progress-bar",
    "streaming-text",
    "load-more",
    "skeleton-swap",
    "spring-switch",
    "number-stepper",
    "shortcut-keys",
    "copy-button",
    "loading-button",
    "hold-to-confirm",
    "like-burst",
    "ripple",
    "icon-morph",
    "press-depth",
    "reaction-bar",
    "status-tag"
] as const;

test('40 approved interactions have distinct public entries and real catalog references', () => {
    const catalogIds = new Set(inventory.map(name => name.toLowerCase().replaceAll(' ', '-')));
    assert.equal(promoted.length, 40);
    assert.equal(new Set(promoted).size, 40);
    assert.equal(new Set(exportsInOrder).size, 40);
    promoted.forEach((id, index) => {
        assert.ok(catalogIds.has(id), id);
        assert.equal(typeof ui[exportsInOrder[index]], 'function', id);
    });
});

const themeCss = [
    'styles/base.css', 'styles/tokens.css', 'styles/app.css', 'styles/settings.css', 'styles/overlay.css', 'styles/theme-light.css',
    'core/ui/interaction-motion.css', 'core/ui/interaction-data.css', 'core/ui/interaction-navigation.css', 'core/ui/interaction-actions.css',
].map(file => readFileSync(new URL('../../src/' + file, import.meta.url), 'utf8')).join('\n');

test('shared controls mount from the public entry in both DataLens themes', t => {
    inBrowser(t, ['./src/core/ui/public.ts', './src/core/theme/theme-model.ts', './test/_helpers/ui-interaction-fixture.ts'],
        async (api, check) => { await api.exerciseInteractionThemeGallery(api, check); }, themeCss);
});
