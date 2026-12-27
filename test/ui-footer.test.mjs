import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
function walk(n, out = []) { if (!n || typeof n !== 'object') return out; out.push(n); (n.children || []).forEach(x => walk(x, out)); return out; }
const hasClass = (n, cls) => String(n.props?.className || '').split(/\s+/).includes(cls);
const footerOf = root => root.children.at(-1);
const saveIn = root => walk(footerOf(root)).find(n => n.type === 'button' && hasClass(n, 'fr-btn-primary'));
const discardIn = root => walk(footerOf(root)).find(n => n.type === 'button' && !hasClass(n, 'fr-btn-primary'));

async function fixture() {
  let exported, Page, PluginConfigPage;
  const hooks = [], effects = [];
  let cursor = 0;
  const React = {
    Fragment: 'fragment',
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) }),
    useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = initial; return [hooks[i], v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v; }]; },
    useRef(initial) { const i = cursor++; return hooks[i] ??= { current: initial }; },
    useEffect(fn) { cursor++; effects.push(fn); }
  };
  vm.runInNewContext(source, { window: { __ModuleLoader__: { load: m => { exported = m.factory(() => React); } } }, structuredClone });
  const ok = value => ({ ok: true, value });
  const value = { chain: [], maxOutputTokens: 8192, maxAttempts: 0, quotaCooldownMs: 3600000, rateLimitCooldownMs: 600000, authCooldownMs: 3600000, errorCooldownMs: 120000, maxCooldownMs: 86400000, fallback: { enabled: false } };
  let forceConflict = false;
  const ctx = {
    effect: f => f(), locale: { register: () => () => {}, bind: () => key => key }, on: () => () => {},
    slots: {
      inject: (_, f) => f(),
      register: (o, c) => {
        if (o.name === 'settings.section') Page = c;
        else if (o.name === 'plugins.bundle.config') PluginConfigPage = c;
        return () => {};
      }
    },
    remote: {
      $on: () => () => {},
      settings: {
        describe: async () => ok({ writable: true, namespaces: [{ ns: 'free-router', revision: 0, value }] }),
        mutate: async () => forceConflict ? { ok: false, error: { message: 'stale revision' } } : ok(value)
      },
      llm: { listProviders: async () => ok([]), listConfigurableProviders: async () => ok([]) },
      credentials: { describe: async () => ok({}) },
      session: { modelCatalog: async () => ok({ groups: [], failures: [] }) }
    }
  };
  exported.apply(ctx);
  const renderPage = (comp, props) => { cursor = 0; effects.length = 0; return comp(props || {}); };
  const render = () => renderPage(Page, undefined);
  const renderPlugin = () => { const el = PluginConfigPage({}); return renderPage(el.type, el.props); };
  render(); const cleanup = effects.map(f => f && f()); await new Promise(r => setTimeout(r, 0));
  return { render, renderPlugin, conflict: () => { forceConflict = true; }, cleanup };
}

test('settings UI has no fixed/sticky header band, blur, or overlay-token background', async () => {
  const f = await fixture();
  const root = f.render();
  const styleText = root.children.find(n => n.type === 'style').children.join('');
  assert.ok(!styleText.includes('fr-sticky'), 'legacy sticky header class removed');
  assert.ok(!/position:\s*fixed/.test(styleText), 'no fixed-position overlay');
  assert.ok(!styleText.includes('backdrop-filter'), 'no frosted blur band');
  assert.ok(!styleText.includes('--dsw-alias-bg-overlay'), 'does not use gray overlay token for backgrounds');
  assert.match(styleText, /\.fr-settings\{[^}]*--fr-surface-bg:var\(--dsw-alias-bg-layer-2\);--fr-scroll-pad:24px/);
  assert.match(styleText, /\.fr-plugin-surface\{[^}]*--fr-surface-bg:var\(--dsw-alias-bg-base\);--fr-scroll-pad:48px/);
  assert.match(styleText, /\.fr-footer\{[^}]*position:sticky;bottom:calc\(-1 \* var\(--fr-scroll-pad, 24px\)\)/);
  assert.match(styleText, /\.fr-switch\{[^}]*white-space:nowrap/);
  f.cleanup.forEach(fn => fn?.());
});

test('save and discard live once in the bottom sticky footer, never in top toolbar', async () => {
  const f = await fixture();
  const root = f.render();
  assert.equal(root.props.className, 'fr-settings');
  const topToolbar = root.children.find(n => n.props && hasClass(n, 'fr-toolbar'));
  assert.ok(topToolbar, 'top toolbar still present in normal flow');
  const toolbarBtns = walk(topToolbar).filter(n => n.type === 'button');
  assert.equal(toolbarBtns.length, 2, 'top toolbar only holds refresh and reload');
  assert.ok(toolbarBtns.every(b => !hasClass(b, 'fr-btn-primary')), 'no save button in top toolbar');

  const footer = footerOf(root);
  assert.equal(footer.props.className, 'fr-footer', 'footer is the last block of the page');
  assert.ok(saveIn(root) && discardIn(root), 'save and discard both exist in footer');
  assert.equal(saveIn(root).props.disabled, true, 'save disabled when clean');
  assert.equal(discardIn(root).props.disabled, true, 'discard disabled when clean');
  f.cleanup.forEach(fn => fn?.());
});

test('dirty indicator, discard and save errors all render inside the bottom footer', async () => {
  const f = await fixture();
  let root = f.render();
  walk(root).find(n => n.type === 'input' && n.props && n.props.type === 'number').props.onChange({ target: { valueAsNumber: 9000 } });
  root = f.render();
  assert.ok(walk(footerOf(root)).some(n => hasClass(n, 'fr-dirty-note')), 'unsaved note shown in footer');
  assert.equal(saveIn(root).props.disabled, false, 'save enabled when dirty');

  discardIn(root).props.onClick();
  root = f.render();
  assert.ok(!walk(root).some(n => hasClass(n, 'fr-dirty-note')), 'discard clears dirty state');

  walk(root).find(n => n.type === 'input' && n.props && n.props.type === 'number').props.onChange({ target: { valueAsNumber: 9000 } });
  f.conflict();
  root = f.render();
  await saveIn(root).props.onClick();
  root = f.render();
  const alertNode = walk(footerOf(root)).find(n => n.props && n.props.role === 'alert');
  assert.ok(alertNode && hasClass(alertNode, 'fr-footer-error'), 'save error is visible inside sticky footer');
  assert.ok(alertNode.children.includes('stale revision'));
  f.cleanup.forEach(fn => fn?.());
});

test('plugin bundle config slot gets plugin surface tokens without leaking to settings slot', async () => {
  const f = await fixture();
  const pluginRoot = f.renderPlugin();
  assert.equal(pluginRoot.props.className, 'fr-settings fr-plugin-surface');
  const settingsRoot = f.render();
  assert.equal(settingsRoot.props.className, 'fr-settings');
  f.cleanup.forEach(fn => fn?.());
});
