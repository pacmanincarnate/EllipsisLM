// Regression tests for CYOA (response options) after resuming a story.
//
// A lore reveal is appended to chat_history as a hidden `lore_reveal` entry.
// The resume and toggle guards used to require the literal final history entry
// to be a `chat` message, so a trailing lore reveal suppressed the options even
// though the last real turn was the character's. These tests exercise the shared
// lookup and the maybe-generate gate, plus the source wiring that uses them.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const acorn = require('acorn');

const html = fs.readFileSync(path.resolve(__dirname, '..', 'index.html'), 'utf8');

// ── Extract the real NarrativeController methods from index.html ──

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
                sources[name] = block.js.slice(prop.start, prop.end).replace(/,\s*$/, '');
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

const narrative = extractMethodSources('NarrativeController', [
    '_getLastVisibleChatMessage',
    'maybeGenerateResponseOptions'
]);

// ── Fixtures ──

const USER = { id: 'user-1', is_user: true, name: 'Player' };
const CHAR = { id: 'char-1', is_user: false, name: 'Aria' };

const chat = (id, characterId, extra = {}) => ({
    id, type: 'chat', character_id: characterId, content: id, ...extra
});
const lore = (id, extra = {}) => ({
    id, type: 'lore_reveal', title: 'Lore', content: id, isHidden: true, exclusive_to_char_id: null, ...extra
});
const systemEvent = (id) => ({ id, type: 'system_event', content: id, isHidden: true });

/**
 * Builds a NarrativeController lookalike from the extracted methods so the
 * tests run the production logic rather than a copy.
 */
function buildController({ history, characters = [USER, CHAR], enableResponseOptions = true }) {
    const store = { state: { chat_history: history, characters, enableResponseOptions } };
    const calls = [];
    const controller = new Function(
        'ReactiveStore',
        `return ({
            ${narrative._getLastVisibleChatMessage},
            ${narrative.maybeGenerateResponseOptions},
            generateResponseOptions() { return 'generated'; }
        });`
    )(store);
    controller.generateResponseOptions = () => { calls.push('generated'); };
    return { controller, calls };
}

// ── _getLastVisibleChatMessage ──

test('_getLastVisibleChatMessage skips a trailing lore reveal', () => {
    const { controller } = buildController({
        history: [chat('m1', CHAR.id), lore('lore-1')]
    });
    const last = controller._getLastVisibleChatMessage();
    assert.equal(last && last.id, 'm1');
});

test('_getLastVisibleChatMessage skips hidden chats and system events', () => {
    const { controller } = buildController({
        history: [
            chat('m1', CHAR.id),
            chat('m2', CHAR.id, { isHidden: true }),
            systemEvent('event-1'),
            lore('lore-1')
        ]
    });
    const last = controller._getLastVisibleChatMessage();
    assert.equal(last && last.id, 'm1');
});

test('_getLastVisibleChatMessage returns the user turn when the player spoke last', () => {
    const { controller } = buildController({
        history: [chat('m1', CHAR.id), chat('m2', USER.id), lore('lore-1')]
    });
    const last = controller._getLastVisibleChatMessage();
    assert.equal(last && last.id, 'm2');
    assert.equal(last.character_id, USER.id);
});

test('_getLastVisibleChatMessage returns null when no visible chat exists', () => {
    const { controller } = buildController({
        history: [lore('lore-1'), systemEvent('event-1'), chat('m1', CHAR.id, { isHidden: true })]
    });
    assert.equal(controller._getLastVisibleChatMessage(), null);
});

// ── maybeGenerateResponseOptions ──

test('CYOA is generated when a lore reveal trails the character reply (resume bug)', () => {
    const { controller, calls } = buildController({
        history: [chat('m1', CHAR.id), lore('lore-1')]
    });
    assert.equal(controller.maybeGenerateResponseOptions(), true);
    assert.deepEqual(calls, ['generated']);
});

test('CYOA is generated when a system event trails the character reply', () => {
    const { controller, calls } = buildController({
        history: [chat('m1', CHAR.id), systemEvent('event-1')]
    });
    assert.equal(controller.maybeGenerateResponseOptions(), true);
    assert.deepEqual(calls, ['generated']);
});

test('CYOA is not generated when the player spoke last, even with trailing lore', () => {
    const { controller, calls } = buildController({
        history: [chat('m1', CHAR.id), chat('m2', USER.id), lore('lore-1')]
    });
    assert.equal(controller.maybeGenerateResponseOptions(), false);
    assert.deepEqual(calls, []);
});

test('CYOA is not generated when response options are disabled', () => {
    const { controller, calls } = buildController({
        history: [chat('m1', CHAR.id), lore('lore-1')],
        enableResponseOptions: false
    });
    assert.equal(controller.maybeGenerateResponseOptions(), false);
    assert.deepEqual(calls, []);
});

test('CYOA is not generated for an empty history', () => {
    const { controller, calls } = buildController({ history: [] });
    assert.equal(controller.maybeGenerateResponseOptions(), false);
    assert.deepEqual(calls, []);
});

// ── Source wiring ──

test('generateResponseOptions uses the shared last-visible-chat lookup', () => {
    assert.match(narrative._getLastVisibleChatMessage, /msg\.type === 'chat' && !msg\.isHidden/);
    const source = html.match(/async generateResponseOptions\(\)\s*\{[\s\S]*?Find the absolute LAST CHAT message[\s\S]*?if \(!lastMsg\) return;/);
    assert.ok(source, 'generateResponseOptions must look up the last visible chat message');
    assert.match(source[0], /this\._getLastVisibleChatMessage\(\)/);
});

test('the resume guard no longer requires the literal final entry to be a chat', () => {
    const block = html.match(/Generate CYOA options on load[\s\S]{0,500}/);
    assert.ok(block, 'resume guard comment must exist');
    assert.match(block[0], /NarrativeController\.maybeGenerateResponseOptions\(\)/);
    assert.doesNotMatch(block[0], /lastMsg\.type === 'chat'/);
    assert.doesNotMatch(html, /lastMsg && lastMsg\.type === 'chat'/);
});

test('the Response Options toggle uses the shared last-visible-chat gate', () => {
    const block = html.match(/\/\/ Response Options Toggle[\s\S]{0,700}/);
    assert.ok(block, 'toggle handler must exist');
    assert.match(block[0], /NarrativeController\.maybeGenerateResponseOptions\(\)/);
    assert.doesNotMatch(block[0], /lastMsg\.type === 'chat'/);
});
