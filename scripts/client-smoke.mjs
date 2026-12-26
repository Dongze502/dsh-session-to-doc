/**
 * Smoke test for the browser half: load client/client.js against a fake
 * __ModuleLoader__ and a stub react, then walk the plugin it registers.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')

let registered = null
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      registered = definition
    },
  },
}

// Evaluate exactly like the browser would: a module body calling loader.load().
new Function('window', source)(globalThis.window)

assert.ok(registered, 'client module must call __ModuleLoader__.load')
assert.equal(registered.id, 'dsh-session-to-doc')

const h = (type, props, ...children) => ({ type, props, children })
const React = {
  createElement: h,
  Fragment: Symbol('Fragment'),
  useState: () => [null, () => {}],
  useRef: () => ({ current: null }),
  useEffect: () => {},
}
// Mirror ReactDOM.createPortal: keep the element tree and remember the target.
const ReactDOM = {
  createPortal: (node, container) => ({ ...node, __portalContainer: container }),
}

const slotsCalls = []
const ctx = {
  slots: {
    inject(name, factory) {
      slotsCalls.push({ name, factory })
      return () => {}
    },
    register(entry, Component) {
      return { entry, Component }
    },
  },
  effect(factory) {
    return factory()
  },
}

const plugin = registered.factory((name) => {
  if (name === 'react') return React
  if (name === 'react-dom') return ReactDOM
  throw new Error(`unexpected require(${name})`)
})

assert.deepEqual(plugin.inject, ['slots'])
plugin.apply(ctx)

assert.equal(slotsCalls.length, 1)
assert.equal(slotsCalls[0].name, 'conversation.composer.dock')

const registration = slotsCalls[0].factory()
assert.equal(registration.entry.name, 'conversation.composer.dock')
assert.equal(registration.entry.id, 'dsh-session-to-doc')
assert.equal(registration.entry.order, 40)
assert.equal(typeof registration.Component, 'function')

// The slot's inject callback hands the component a working `generate`.
const business = registration.entry.inject('session-42')
assert.equal(typeof business.generate, 'function')

// Rendering the component without hooks must not throw: render a tree manually
// by calling it with React's hook shims (useState/useEffect stubs above).
const tree = registration.Component(business)
assert.equal(tree.type, React.Fragment)

// --- layout regression: the result panel must scroll, not clip -----------------
//
// A flex child with `overflow: auto` only scrolls if it may shrink below its
// content (`min-height: 0`). Without that, the panel keeps its intrinsic height,
// the overlay clips it, and a long document is unreachable inside the window.
// Simulate an open panel holding a long document, then assert the layout chain.
const LONG_DOC = { markdown: '# 长文档\n' + '段落\n'.repeat(400), notes: ['已裁剪'] }
const noop = () => {}
// Hook order: ComposerButton {open, busy, promise} then DocumentPanel {doc, error, copied}.
const states = [
  [true, noop],
  [false, noop],
  [null, noop],
  [LONG_DOC, noop],
  [null, noop],
  [false, noop],
]
let stateIndex = 0
const React2 = {
  createElement: h,
  Fragment: React.Fragment,
  useState: (initial) => {
    const override = states[stateIndex++]
    return override === undefined ? [initial, () => {}] : override
  },
  useEffect: () => {},
  useRef: (initial) => ({ current: initial ?? null }),
}

let registered2 = null
const store2 = new Map()
const listeners2 = new Map()
const window2 = {
  __ModuleLoader__: { load: (definition) => (registered2 = definition) },
  innerWidth: 1200,
  innerHeight: 800,
  localStorage: {
    getItem: (key) => (store2.has(key) ? store2.get(key) : null),
    setItem: (key, value) => store2.set(key, String(value)),
    removeItem: (key) => store2.delete(key),
  },
  document: { body: { style: { userSelect: '', cursor: '' } } },
  addEventListener(type, listener) {
    if (!listeners2.has(type)) listeners2.set(type, new Set())
    listeners2.get(type).add(listener)
  },
  removeEventListener(type, listener) {
    listeners2.get(type)?.delete(listener)
  },
  dispatch(type, event) {
    for (const listener of [...(listeners2.get(type) ?? [])]) listener(event)
  },
}
new Function('window', source)(window2)
const plugin2 = registered2.factory((name) => {
  if (name === 'react') return React2
  if (name === 'react-dom') return ReactDOM
  throw new Error(`unexpected require(${name})`)
})
const slots2 = []
plugin2.apply({
  slots: {
    inject(name, factory) {
      slots2.push({ name, factory })
      return () => {}
    },
    register: (entry, Component) => ({ entry, Component }),
  },
  effect: (factory) => factory(),
})
const panel = slots2[0].factory().Component({ generate: () => Promise.resolve(LONG_DOC) })

const styles = []
const nodes = []
const portalContainers = []
const walk = (node) => {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach(walk)
    return
  }
  if (node.__portalContainer !== undefined) portalContainers.push(node.__portalContainer)
  if (typeof node.type === 'function') {
    walk(node.type(node.props ?? {}))
    return
  }
  if (node.props !== null && node.props !== undefined && node.props.style !== undefined) {
    styles.push(node.props.style)
  }
  if (node.props !== null && node.props !== undefined) nodes.push(node)
  for (const child of node.children ?? []) walk(child)
}
walk(panel)

// Regression: the composer dock establishes a containing block / clip for
// fixed-position descendants, so the dialog must be portalled to <body>.
assert.ok(portalContainers.length > 0, 'the result panel must be rendered through a portal')
assert.ok(
  portalContainers.every((container) => container === window2.document.body),
  'the result panel portal must target document.body, not the composer dock',
)
assert.ok(
  styles.some((style) => style.position === 'fixed' && style.overflow === 'auto'),
  'overlay must scroll when the panel is taller than the viewport',
)
assert.ok(
  styles.some((style) => style.maxHeight === '100%' && style.display === 'flex'),
  'panel must cap its height against the overlay, not against the viewport unit',
)
assert.ok(
  styles.some(
    (style) => style.flex === '1 1 auto' && style.minHeight === 0 && style.display === 'flex',
  ),
  'content column must be allowed to shrink so the body can take the remaining height',
)
assert.ok(
  styles.some(
    (style) =>
      style.overflow === 'auto' && style.flex === '1 1 auto' && style.minHeight === 0,
  ),
  'document body must scroll inside the panel',
)

// --- resizable panel -----------------------------------------------------------
//
// The panel used to open small and could not grow. It now opens wide/tall by
// default and exposes three pointer handles: right edge, bottom edge, corner.
const panelNode = nodes.find((node) => node.props && node.props['data-std-panel'] === 'true')
assert.ok(panelNode, 'the result panel must be marked with data-std-panel')
assert.equal(panelNode.props.style.position, 'relative', 'resize handles need a positioned panel')
assert.equal(panelNode.props.style.width, 'calc(100vw - 8px)', 'default panel width should fill the window')
assert.equal(panelNode.props.style.height, 'calc(100vh - 8px)', 'default panel height should fill the window')
assert.equal(panelNode.props['data-std-version'], '0.3.0', 'panel exposes the client version for verification')

// --- reader comfort: visible version, font controls, footer hint ---------------
const bodyNode = nodes.find((node) => node.props && node.props['data-std-body'] === 'true')
assert.ok(bodyNode, 'document body must be marked with data-std-body')
assert.equal(bodyNode.props.style.fontSize, '12px', 'default body font size is 12px')
assert.equal(bodyNode.props.style.lineHeight, 1.45, 'line height is tightened to show more lines')
const fontDown = nodes.find((node) => node.props && node.props['data-std-font'] === 'decrease')
const fontUp = nodes.find((node) => node.props && node.props['data-std-font'] === 'increase')
const fontValue = nodes.find((node) => node.props && node.props['data-std-font-value'] === 'true')
const resetButton = nodes.find((node) => node.props && node.props['data-std-reset'] === 'true')
assert.ok(fontDown && fontUp && fontValue && resetButton, 'font controls and reset button must exist')
assert.equal(fontValue.children[0], '12px')
fontUp.props.onClick()
assert.equal(store2.get('dsh-session-to-doc:font-size'), '13', 'A+ persists the next font size')
assert.ok(
  nodes.some(
    (node) =>
      Array.isArray(node.children) &&
      node.children.some(
        (child) => typeof child === 'string' && child.includes('拖动边缘或右下角调整窗口'),
      ),
  ),
  'footer explains that the panel can be resized',
)
resetButton.props.onClick()
assert.equal(store2.has('dsh-session-to-doc:font-size'), false, 'reset restores the default font size')
assert.equal(store2.has('dsh-session-to-doc:panel-size'), false, 'reset clears the saved panel size')
assert.equal(panelNode.props.style.maxWidth, '100%')
assert.equal(panelNode.props.style.maxHeight, '100%')
assert.equal(panelNode.props.style.minWidth, '320px')
assert.equal(panelNode.props.style.minHeight, '220px')
assert.ok(
  styles.some((style) => style.marginRight === '6px' && style.display === 'flex'),
  'document body must leave the right edge free for the width handle',
)

const handleOf = (name) => nodes.find((node) => node.props && node.props['data-std-resize'] === name)
for (const [name, cursor] of [
  ['right', 'col-resize'],
  ['bottom', 'row-resize'],
  ['corner', 'nwse-resize'],
]) {
  const handle = handleOf(name)
  assert.ok(handle, `missing ${name} resize handle`)
  assert.equal(handle.props.style.cursor, cursor)
  assert.equal(handle.props.style.position, 'absolute')
  assert.equal(typeof handle.props.onPointerDown, 'function')
}

const press = (handle, panel, x, y) => {
  assert.equal(typeof handle.props.onPointerDown, 'function')
  handle.props.onPointerDown({
    button: 0,
    clientX: x,
    clientY: y,
    currentTarget: { parentElement: panel },
    preventDefault() {},
    stopPropagation() {},
  })
}

// Corner drag changes both dimensions, tracks the pointer 1:1, clamps to the
// viewport (1200x800 -> 1184x784) and to the minimum (320x220), and persists
// the last size in localStorage.
const cornerPanel = {
  style: {},
  getBoundingClientRect: () => ({ width: 600, height: 500 }),
}
press(handleOf('corner'), cornerPanel, 100, 100)
assert.equal(window2.document.body.style.userSelect, 'none', 'text selection must be disabled while dragging')
assert.equal(window2.document.body.style.cursor, 'nwse-resize')
window2.dispatch('pointermove', { clientX: 250, clientY: 180 })
assert.equal(cornerPanel.style.width, '750px')
assert.equal(cornerPanel.style.height, '580px')
window2.dispatch('pointermove', { clientX: 5000, clientY: 5000 })
assert.equal(cornerPanel.style.width, '1192px', 'width must clamp to viewport - gutter')
assert.equal(cornerPanel.style.height, '792px', 'height must clamp to viewport - gutter')
window2.dispatch('pointermove', { clientX: -5000, clientY: -5000 })
assert.equal(cornerPanel.style.width, '320px', 'width must not drop below its minimum')
assert.equal(cornerPanel.style.height, '220px', 'height must not drop below its minimum')
window2.dispatch('pointerup', {})
assert.equal((listeners2.get('pointermove') ?? new Set()).size, 0, 'pointermove listener must be removed on pointerup')
assert.equal(window2.document.body.style.userSelect, '', 'text selection must be restored')
assert.equal(window2.document.body.style.cursor, '')
assert.deepEqual(JSON.parse(store2.get('dsh-session-to-doc:panel-size')), { width: 320, height: 220 })

// The right handle only changes width, the bottom handle only changes height.
const rightPanel = { style: {}, getBoundingClientRect: () => ({ width: 600, height: 500 }) }
press(handleOf('right'), rightPanel, 0, 0)
window2.dispatch('pointermove', { clientX: 90, clientY: 999 })
assert.equal(rightPanel.style.width, '690px')
assert.equal(rightPanel.style.height, '500px')
window2.dispatch('pointerup', {})

const bottomPanel = { style: {}, getBoundingClientRect: () => ({ width: 600, height: 500 }) }
press(handleOf('bottom'), bottomPanel, 0, 0)
window2.dispatch('pointermove', { clientX: 999, clientY: 70 })
assert.equal(bottomPanel.style.width, '600px')
assert.equal(bottomPanel.style.height, '570px')
window2.dispatch('pointerup', {})

// A saved size is restored on the next render (and clamped to the viewport).
const store3 = new Map([['dsh-session-to-doc:panel-size', JSON.stringify({ width: 700, height: 500 })]])
const window3 = {
  __ModuleLoader__: { load: (definition) => (registered3 = definition) },
  innerWidth: 1200,
  innerHeight: 800,
  localStorage: {
    getItem: (key) => (store3.has(key) ? store3.get(key) : null),
    setItem: (key, value) => store3.set(key, String(value)),
    removeItem: (key) => store3.delete(key),
  },
}
let registered3 = null
new Function('window', source)(window3)
const sequence3 = [
  [true, noop],
  [false, noop],
  [null, noop],
  [LONG_DOC, noop],
  [null, noop],
  [false, noop],
]
let cursor3 = 0
const React3 = {
  createElement: h,
  Fragment: React.Fragment,
  useState: (initial) => sequence3[cursor3++] ?? [initial, noop],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial ?? null }),
}
const plugin3 = registered3.factory((name) => {
  if (name === 'react') return React3
  if (name === 'react-dom') return ReactDOM
  throw new Error(`unexpected require(${name})`)
})
const slots3 = []
plugin3.apply({
  slots: {
    inject(name, factory) {
      slots3.push({ name, factory })
      return () => {}
    },
    register: (entry, Component) => ({ entry, Component }),
  },
  effect: (factory) => factory(),
})
const pending3 = slots3[0].factory().Component({ generate: () => Promise.resolve(LONG_DOC) })
const panels3 = []
let corner3 = null
const walk3 = (node) => {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    node.forEach(walk3)
    return
  }
  if (typeof node.type === 'function') {
    walk3(node.type(node.props ?? {}))
    return
  }
  if (node.props && node.props['data-std-panel'] === 'true') panels3.push(node)
  if (node.props && node.props['data-std-resize'] === 'corner') corner3 = node
  for (const child of node.children ?? []) walk3(child)
}
walk3(pending3)
assert.equal(panels3.length, 1)
assert.equal(panels3[0].props.style.width, '700px', 'saved width must be restored')
assert.equal(panels3[0].props.style.height, '500px', 'saved height must be restored')

// Double-clicking the corner forgets the saved size and restores the default.
assert.ok(corner3, 'corner handle must be present in the saved-size render')
const resetPanel = { style: { width: '700px', height: '500px' } }
corner3.props.onDoubleClick({ currentTarget: { parentElement: resetPanel } })
assert.equal(resetPanel.style.width, 'calc(100vw - 8px)')
assert.equal(resetPanel.style.height, 'calc(100vh - 8px)')
assert.equal(store3.has('dsh-session-to-doc:panel-size'), false, 'double-click clears the saved size')

console.log('client half smoke test: OK')
