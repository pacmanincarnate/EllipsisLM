// Source-contract tests for the story-level world-map editor.
//
// The story owns canonical tile content. The editor authors that layer, while
// scenarios and narratives apply sparse overrides on top at runtime. These
// tests pin the wiring that would silently regress:
//
//   - the modal, controller, section tags and action bindings exist
//   - the editor is reachable from the story details view
//   - saving writes story.worldMap and never a narrative grid
//   - uploaded images are staged until save, not written immediately
//   - the scenario editor can inherit or override the story start
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');

function inlineScripts(source) {
    const blocks = [];
    const openRe = /<script(\s[^>]*)?>/g;
    let m;
    while ((m = openRe.exec(source)) !== null) {
        const attrs = m[1] || '';
        if (/\bsrc\s*=/i.test(attrs)) continue;
        const contentStart = openRe.lastIndex;
        const closeIdx = source.indexOf('</script>', contentStart);
        if (closeIdx === -1) continue;
        blocks.push({
            js: source.slice(contentStart, closeIdx),
            sourceType: /\btype\s*=\s*["']module["']/i.test(attrs) ? 'module' : 'script'
        });
        openRe.lastIndex = closeIdx + '</script>'.length;
    }
    return blocks;
}

function findObjectExpression(ast, bindingName) {
    const stack = [ast];
    while (stack.length) {
        const node = stack.pop();
        if (!node || typeof node.type !== 'string') continue;
        if (
            node.type === 'VariableDeclarator' &&
            node.id && node.id.name === bindingName &&
            node.init && node.init.type === 'ObjectExpression'
        ) {
            return node.init;
        }
        for (const key of Object.keys(node)) {
            if (key === 'start' || key === 'end' || key === 'loc') continue;
            const value = node[key];
            if (Array.isArray(value)) {
                value.forEach(child => {
                    if (child && typeof child.type === 'string') stack.push(child);
                });
            } else if (value && typeof value.type === 'string') {
                stack.push(value);
            }
        }
    }
    return null;
}

function extractMethodSources(bindingName, methodNames) {
    for (const block of inlineScripts(html)) {
        if (!block.js.includes(`const ${bindingName} = {`)) continue;
        const ast = acorn.parse(block.js, {
            ecmaVersion: 'latest',
            sourceType: block.sourceType,
            allowReturnOutsideFunction: true
        });
        const objectNode = findObjectExpression(ast, bindingName);
        if (!objectNode) continue;

        const sources = {};
        for (const prop of objectNode.properties) {
            if (!prop.key) continue;
            const name = prop.key.name || prop.key.value;
            if (methodNames.includes(name)) {
                sources[name] = block.js.slice(prop.start, prop.end);
            }
        }
        const missing = methodNames.filter(name => !sources[name]);
        if (missing.length) {
            throw new Error(`${bindingName} is missing methods: ${missing.join(', ')}`);
        }
        return sources;
    }
    throw new Error(`${bindingName} definition not found in index.html`);
}

const storyMap = extractMethodSources('StoryMapController', [
    'open',
    'render',
    'renderTileEditor',
    'openTileEditor',
    'selectTile',
    'updateTileField',
    'setTileStart',
    'setStartFromSelect',
    'handleTileImage',
    'removeTileImage',
    'applyTileEdit',
    'cancelTileEdit',
    'save',
    'cancel'
]);
const ui = extractMethodSources('UIManager', ['openStoryDetails']);
const library = extractMethodSources('LibraryController', [
    'populateScenarioEditor',
    'renderScenarioStartLocation',
    'saveScenario'
]);

// ── Surface ──

test('the story map modal is declared with its own section tag', () => {
    assert.match(html, /\[UI:MODAL:STORY_MAP\]/);
    assert.match(html, /id="story-map-modal"/);
    assert.match(html, /id="story-map-modal-content"/);
});

test('the tile editor is a separate modal with its own section tag', () => {
    assert.match(html, /\[UI:MODAL:STORY_MAP_TILE\]/);
    assert.match(html, /id="story-map-tile-modal"/);
    assert.match(html, /id="story-map-tile-modal-content"/);
});

test('the controller is declared with its own section tag', () => {
    assert.match(html, /\[SEC:JS:CTRL:SMAP\]/);
    assert.match(html, /const StoryMapController = \{/);
});

test('story details exposes a World Map button wired to the controller', () => {
    assert.match(ui.openStoryDetails, /data-action="open-story-map"/);
    assert.match(ui.openStoryDetails, /World Map/);
});

test('both editor modals use z-index utilities that ship in the compiled stylesheet', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'electron', 'tailwind.css'), 'utf8');

    for (const id of ['story-map-modal', 'story-map-tile-modal']) {
        const modalTag = html.match(new RegExp(`<div id="${id}"[^>]*>`));
        assert.ok(modalTag, `${id} must exist`);
        const classAttr = modalTag[0].match(/class="([^"]*)"/);
        assert.ok(classAttr, `${id} must declare classes`);
        const zClass = classAttr[1].split(/\s+/).find(c => c.startsWith('z-'));
        assert.ok(zClass, `${id} must declare a z-index utility`);

        const escaped = '.' + zClass.replace(/([!"'()\[\]{}#%&*+,./;<=>?@\\^`|~:])/g, '\\$1');
        assert.ok(
            css.includes(escaped),
            `electron/tailwind.css is missing ${escaped}; run npm run build:css so ${id} paints above the library`
        );
    }

    const pkg = require('../package.json');
    assert.match(pkg.scripts['build:css'] || '', /tailwindcss/);
});

test('the open action is registered with ActionHandler', () => {
    assert.match(html, /ActionHandler\.register\(\s*['"]open-story-map['"]/);
    assert.match(html, /ActionHandler\.register\(\s*['"]story-map-select['"]/);
    assert.match(html, /ActionHandler\.register\(\s*['"]story-map-tile-apply['"]/);
    assert.match(html, /ActionHandler\.register\(\s*['"]story-map-tile-cancel['"]/);
    assert.match(html, /ActionHandler\.register\(\s*['"]story-map-save['"]/);
    assert.match(html, /ActionHandler\.register\(\s*['"]story-map-cancel['"]/);
});

// ── Content model ──

test('the main editor is a full-width grid and tile clicks open the tile modal', () => {
    assert.match(storyMap.render, /_gridHtml/);
    assert.doesNotMatch(storyMap.render, /_detailsHtml/, 'the grid must not share space with an inline form');
    assert.match(storyMap.selectTile, /openTileEditor/);
    assert.match(storyMap.openTileEditor, /story-map-tile-modal/);
    assert.match(storyMap.openTileEditor, /tileDraft/);
});

test('tile edits stay in a draft until applied', () => {
    assert.match(storyMap.updateTileField, /LOCATION_CONTENT_FIELDS/);
    assert.match(storyMap.updateTileField, /tileDraft/);
    assert.match(storyMap.applyTileEdit, /_ensureTile/);
    assert.match(storyMap.applyTileEdit, /LOCATION_CONTENT_FIELDS/);
    assert.doesNotMatch(storyMap.updateTileField, /_ensureTile/, 'typing must not mutate the story grid');
});

test('the tile editor can set the story start on apply', () => {
    assert.match(storyMap.setTileStart, /tileIsStart\s*=\s*true/);
    assert.match(storyMap.applyTileEdit, /draft\.startLocation\s*=\s*\{\s*x,\s*y\s*\}/);
    assert.match(storyMap.setStartFromSelect, /draft\.startLocation/);
});

// ── Persistence ──

test('saving writes the canonical story map and never a narrative grid', () => {
    assert.match(storyMap.save, /DBService\.getStory/);
    assert.match(storyMap.save, /story\.worldMap\s*=/);
    assert.match(storyMap.save, /startLocation/);
    assert.match(storyMap.save, /DBService\.saveStory/);
    assert.doesNotMatch(storyMap.save, /saveNarrative/, 'story map saves must not write narrative records');
    assert.doesNotMatch(storyMap.save, /ReactiveStore\.state\.worldMap/, 'the editor must not depend on the active narrative grid');
});

test('saving updates the library stub and prunes unreferenced images', () => {
    assert.match(storyMap.save, /StateManager\.getLibrary/);
    assert.match(storyMap.save, /stub\.worldMap\s*=\s*story\.worldMap/);
    assert.match(storyMap.save, /pruneStoryLocationImages/);
});

test('uploaded images are staged until save', () => {
    assert.match(storyMap.handleTileImage, /pendingBlobs/);
    assert.match(storyMap.handleTileImage, /previewUrls/);
    assert.doesNotMatch(storyMap.handleTileImage, /DBService\.saveImage/, 'uploads must not hit the database before save');
    assert.match(storyMap.save, /DBService\.saveImage/);
});

test('cancelling a tile edit restores its image snapshot', () => {
    assert.match(storyMap.cancelTileEdit, /tileImageSnapshot/);
    assert.match(storyMap.cancelTileEdit, /pendingBlobs\[snapshot\.key\]/);
    assert.doesNotMatch(storyMap.cancelTileEdit, /DBService\.saveStory/);
});

test('cancelling the whole editor discards staged images without touching the story', () => {
    assert.match(storyMap.cancel, /_discardPending/);
    assert.doesNotMatch(storyMap.cancel, /DBService\.saveStory/);
});

// ── Scenario start ──

test('the scenario editor offers inherit plus a tile dropdown', () => {
    assert.match(html, /id="edit-scenario-start-location"/);
    assert.match(library.renderScenarioStartLocation, /Inherit story start/);
    assert.match(library.renderScenarioStartLocation, /for \(let y = 0; y < 8; y\+\+\)/);
    assert.match(library.renderScenarioStartLocation, /for \(let x = 0; x < 8; x\+\+\)/);
});

test('saving a scenario writes or removes its start override', () => {
    assert.match(library.saveScenario, /edit-scenario-start-location/);
    assert.match(library.saveScenario, /worldMap\.startLocation\s*=\s*\{\s*x:\s*sx,\s*y:\s*sy\s*\}/);
    assert.match(library.saveScenario, /delete savedScenario\.worldMap\.startLocation/);
});
