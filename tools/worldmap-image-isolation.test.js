// Source-contract tests for story-scoped world-map location images.
//
// Location images used to be stored under `location::<x>,<y>`, so every
// narrative and every story shared the same IndexedDB entry. These tests pin
// the wiring that makes the stored `imageUrl` authoritative and scopes new
// writes to the active story:
//
//   - writes build `location::<storyId>::<x>,<y>`
//   - reads derive the key from `location.imageUrl`
//   - legacy / foreign keys are migrated to the active story on load
//   - cleanup only touches keys owned by the story being removed
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');

// ── Extract the real service objects from index.html ──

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

const world = extractMethodSources('WorldController', [
    'handleWorldMapLocationImageUpload',
    'generateLocationImage',
    'clearWorldMap',
    'generateWorldMap'
]);
const ui = extractMethodSources('UIManager', [
    'hydrateLocationImage',
    'renderWorldMapModal',
    'renderLocationDetailsModal',
    'applyStyling',
    'updateVisualNovelModeUI'
]);
const state = extractMethodSources('StateManager', [
    'loadLibrary',
    'normalizeStoryLocationImages',
    'pruneStoryLocationImages',
    'deleteStoryLocationImages'
]);
const story = extractMethodSources('StoryService', [
    'deleteStory',
    'deleteNarrative'
]);
const library = extractMethodSources('LibraryController', ['duplicateStory']);
const importer = extractMethodSources('ImportExportService', ['exportStoryAsZip']);

// A raw coordinate key template, e.g. `location::${x},${y}`. The scoped
// helper must be used instead in every read/write path.
const RAW_COORD_KEY = /`location::\$\{[^}]+\},\$\{[^}]+\}`/;

// ── Writes ──

test('upload handler stores location images under the active story namespace', () => {
    const src = world.handleWorldMapLocationImageUpload;
    assert.match(src, /buildLocationImageKey/, 'upload must build a story-scoped key');
    assert.match(src, /getActiveStoryId/, 'upload must resolve the active story id');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'upload must not build a coordinate-only key');
    assert.match(src, /location\.imageUrl\s*=\s*`local_idb_\$\{locationKey\}`/);
});

test('auto-image generation stores location images under the active story namespace', () => {
    const src = world.generateLocationImage;
    assert.match(src, /buildLocationImageKey/, 'generation must build a story-scoped key');
    assert.match(src, /getActiveStoryId/, 'generation must resolve the active story id');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'generation must not build a coordinate-only key');
    assert.match(src, /imageUrl\s*=\s*`local_idb_\$\{imgKey\}`/);
});

// ── Reads ──

test('world-map modal resolves tile images from location.imageUrl', () => {
    const src = ui.renderWorldMapModal;
    assert.match(src, /getLocationImageKey/, 'tile rendering must derive the key from imageUrl');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'tile rendering must not reconstruct coordinates');
    assert.match(src, /buildLocationImageKey/, 'the painting overlay must use the same story-scoped key');
});

test('location details modal resolves the image from location.imageUrl', () => {
    const src = ui.renderLocationDetailsModal;
    assert.match(src, /getLocationImageKey/, 'details modal must derive the key from imageUrl');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'details modal must not reconstruct coordinates');
});

test('applyStyling resolves the current location image from imageUrl', () => {
    const src = ui.applyStyling;
    assert.match(src, /getLocationImageKey/, 'applyStyling must derive the key from imageUrl');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'applyStyling must not reconstruct coordinates');
});

test('visual-novel background playback resolves location images from imageUrl', () => {
    const src = ui.updateVisualNovelModeUI;
    assert.match(src, /getLocationImageKey/, 'VN playback must derive the key from imageUrl');
    assert.doesNotMatch(src, RAW_COORD_KEY, 'VN playback must not reconstruct coordinates');
});

test('hydrateLocationImage trusts the stored key instead of rewriting it', () => {
    const src = ui.hydrateLocationImage;
    assert.match(src, /parseLocationImageKey/, 'hydration must parse the stored key');
    assert.doesNotMatch(src, /\.replace\(\s*['"]local_idb_['"]/, 'hydration must not rewrite the stored key');
});

// ── Migration ──

test('loadLibrary migrates legacy/foreign location keys to the active story', () => {
    assert.match(state.loadLibrary, /normalizeStoryLocationImages/);
    assert.match(state.normalizeStoryLocationImages, /planLocationImageMigration/);
    assert.match(state.normalizeStoryLocationImages, /getImage/);
    assert.match(state.normalizeStoryLocationImages, /saveImage/);
    assert.match(state.normalizeStoryLocationImages, /saveNarrative/);
});

test('duplicating a story clones location images into the new story namespace', () => {
    assert.match(library.duplicateStory, /normalizeStoryLocationImages/);
    assert.match(library.duplicateStory, /newStory\.id/);
});

// ── Cleanup ──

test('deleting a story removes only that story\'s location images', () => {
    assert.match(story.deleteStory, /deleteStoryLocationImages/);
    assert.match(state.deleteStoryLocationImages, /filterStoryLocationImageKeys|startsWith/);
    assert.match(state.deleteStoryLocationImages, /deleteImage/);
});

test('deleting a narrative prunes unreferenced location images instead of deleting shared ones', () => {
    assert.match(story.deleteNarrative, /pruneStoryLocationImages/);
    assert.match(state.pruneStoryLocationImages, /filterStoryLocationImageKeys/);
    assert.match(state.pruneStoryLocationImages, /getAllKeys/);
    assert.match(state.pruneStoryLocationImages, /deleteImage/);
});

test('clearing or regenerating a map prunes unreferenced location images', () => {
    assert.match(world.clearWorldMap, /pruneStoryLocationImages/);
    assert.match(world.generateWorldMap, /pruneStoryLocationImages/);
});

// ── Export ──

test('ZIP export reads location images through the stored imageUrl', () => {
    assert.match(importer.exportStoryAsZip, /getLocationImageKey/);
});
