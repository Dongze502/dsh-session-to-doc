/**
 * Browser half of dsh-session-to-doc: the composer button and its result panel.
 *
 * Loaded through the DSH web module loader (no bundler needed): the factory
 * receives the host's module table and returns a Cordis plugin. React comes
 * from that table — this file must never import it directly.
 *
 * @module dsh-session-to-doc/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-to-doc',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // React DOM comes from the same shared module table. The panel must be
    // portalled to <body>: this plugin renders inside the composer dock, whose
    // ancestors create a containing block / clip for fixed-position children
    // (a `position: fixed` overlay was trapped inside the composer row and cut
    // off at the bottom of the window instead of covering it).
    let reactDom = null
    try {
      reactDom = require('react-dom')
    } catch {
      reactDom = null
    }

    function createBodyPortal(content) {
      const portal =
        reactDom !== null
          ? reactDom.createPortal ?? (reactDom.default ? reactDom.default.createPortal : undefined)
          : undefined
      const doc = typeof window !== 'undefined' ? window.document : undefined
      if (
        typeof portal === 'function' &&
        doc !== undefined &&
        doc !== null &&
        doc.body !== null &&
        doc.body !== undefined
      ) {
        return portal(content, doc.body)
      }
      return content
    }

    /** Endpoint registered by the host half. */
    const ENDPOINT = '/session-to-doc/generate'

    // --- Resizable result panel -------------------------------------------
    //
    // The panel opens large enough to read comfortably, and can be dragged
    // wider/taller from its right edge, bottom edge or bottom-right corner.
    // The last size is remembered in localStorage; double-clicking the corner
    // restores the default. Numbers here must stay in sync with the CSS
    // defaults used by S.panel (the smoke test checks both paths).
    const PANEL_SIZE_KEY = 'dsh-session-to-doc:panel-size'
    const FONT_SIZE_KEY = 'dsh-session-to-doc:font-size'
    const CLIENT_VERSION = '0.2.6'
    const PANEL_MIN_WIDTH = 320
    const PANEL_MIN_HEIGHT = 220
    const FONT_MIN = 10
    const FONT_MAX = 22
    const FONT_DEFAULT = 12
    /**
     * The panel opens as a near-fullscreen reader: the overlay keeps a 4px
     * gutter and the panel is the viewport minus an 8px gutter. On a small
     * window (for example a 1280x720 screen at 150% scale, which leaves
     * ~863x453 CSS pixels) that is ~855x445 instead of the old ~794x405
     * medium-sized dialog; combined with the tighter padding and the font
     * size control (A- / A+) it puts several more lines on screen at once.
     */
    const PANEL_VIEWPORT_GUTTER = 8
    const DEFAULT_PANEL_WIDTH = 'calc(100vw - 8px)'
    const DEFAULT_PANEL_HEIGHT = 'calc(100vh - 8px)'

    function clampFontSize(value) {
      const n = Number(value)
      if (!Number.isFinite(n)) return FONT_DEFAULT
      return Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(n)))
    }

    function loadFontSize() {
      try {
        const raw = window.localStorage.getItem(FONT_SIZE_KEY)
        return raw === null ? FONT_DEFAULT : clampFontSize(raw)
      } catch {
        return FONT_DEFAULT
      }
    }

    function saveFontSize(value) {
      try {
        window.localStorage.setItem(FONT_SIZE_KEY, String(value))
      } catch {
        // Storage unavailable: the size still applies for this open panel.
      }
    }

    /** Clamp a pixel size so it always fits inside the current window. */
    function clampPanelSize(width, height) {
      const maxWidth = Math.max(PANEL_MIN_WIDTH, (window.innerWidth || 1280) - PANEL_VIEWPORT_GUTTER)
      const maxHeight = Math.max(
        PANEL_MIN_HEIGHT,
        (window.innerHeight || 800) - PANEL_VIEWPORT_GUTTER,
      )
      return {
        width: Math.min(Math.max(Math.round(width), PANEL_MIN_WIDTH), maxWidth),
        height: Math.min(Math.max(Math.round(height), PANEL_MIN_HEIGHT), maxHeight),
      }
    }

    function loadPanelSize() {
      try {
        const raw = window.localStorage.getItem(PANEL_SIZE_KEY)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (
          !parsed ||
          !Number.isFinite(parsed.width) ||
          !Number.isFinite(parsed.height)
        ) {
          return null
        }
        return clampPanelSize(parsed.width, parsed.height)
      } catch {
        return null
      }
    }

    function savePanelSize(size) {
      try {
        window.localStorage.setItem(PANEL_SIZE_KEY, JSON.stringify(size))
      } catch {
        // Private mode or a locked-down frame: resizing still works, it just is not remembered.
      }
    }

    function clearPanelSize() {
      try {
        window.localStorage.removeItem(PANEL_SIZE_KEY)
      } catch {
        // Ignore storage failures; the reset below still applies to the DOM node.
      }
    }

    /**
     * Start a drag-resize from a pressed handle.
     * `mode` is 'e' (width), 's' (height) or 'both' (corner).
     */
    function beginPanelResize(mode, event) {
      if (typeof event.button === 'number' && event.button !== 0) return
      const handle = event.currentTarget
      const panel = handle === null || handle === undefined ? null : handle.parentElement
      if (panel === null || panel === undefined) return
      event.preventDefault()
      event.stopPropagation()
      const rect = panel.getBoundingClientRect()
      const startX = event.clientX
      const startY = event.clientY
      const startWidth = rect.width
      const startHeight = rect.height
      let latest = null
      const body = window.document ? window.document.body : null
      const previousUserSelect = body ? body.style.userSelect : ''
      const previousCursor = body ? body.style.cursor : ''
      const cursor = mode === 'e' ? 'col-resize' : mode === 's' ? 'row-resize' : 'nwse-resize'
      if (body) {
        body.style.userSelect = 'none'
        body.style.cursor = cursor
      }
      const move = (moveEvent) => {
        const width = mode === 's' ? startWidth : startWidth + (moveEvent.clientX - startX)
        const height = mode === 'e' ? startHeight : startHeight + (moveEvent.clientY - startY)
        latest = clampPanelSize(width, height)
        panel.style.width = latest.width + 'px'
        panel.style.height = latest.height + 'px'
      }
      const stop = () => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', stop)
        window.removeEventListener('pointercancel', stop)
        if (body) {
          body.style.userSelect = previousUserSelect
          body.style.cursor = previousCursor
        }
        if (latest !== null) savePanelSize(latest)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', stop)
      window.addEventListener('pointercancel', stop)
    }

    /** Double-click on the corner: forget the saved size and go back to the default. */
    function resetPanelSize(event) {
      const handle = event.currentTarget
      const panel = handle === null || handle === undefined ? null : handle.parentElement
      if (panel === null || panel === undefined) return
      clearPanelSize()
      panel.style.width = DEFAULT_PANEL_WIDTH
      panel.style.height = DEFAULT_PANEL_HEIGHT
    }

    const S = {
      button: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '28px',
        padding: '0 10px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: '12px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      buttonBusy: {
        cursor: 'progress',
        opacity: 0.7,
      },
      overlay: {
        position: 'fixed',
        inset: '0',
        background: 'rgba(0, 0, 0, 0.32)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        padding: '4px',
        overflow: 'auto',
        zIndex: 1000,
      },
      panel: {
        position: 'relative',
        width: DEFAULT_PANEL_WIDTH,
        height: DEFAULT_PANEL_HEIGHT,
        maxWidth: '100%',
        maxHeight: '100%',
        minWidth: PANEL_MIN_WIDTH + 'px',
        minHeight: PANEL_MIN_HEIGHT + 'px',
        margin: 'auto',
        display: 'flex',
        flexDirection: 'column',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-module-platform)',
        color: 'var(--dsw-alias-label-primary)',
        boxShadow: '0 12px 40px rgba(0, 0, 0, 0.28)',
        overflow: 'hidden',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '6px',
        padding: '6px 10px',
        borderBottom: '1px solid var(--dsw-alias-border-l2)',
      },
      title: {
        flex: '1 1 auto',
        minWidth: '96px',
        fontSize: '13.5px',
        fontWeight: 600,
        whiteSpace: 'nowrap',
      },
      version: {
        marginLeft: '4px',
        fontSize: '10.5px',
        fontWeight: 400,
        color: 'var(--dsw-alias-label-tertiary)',
      },
      fontGroup: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '2px',
        whiteSpace: 'nowrap',
      },
      fontValue: {
        minWidth: '34px',
        textAlign: 'center',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      action: {
        height: '26px',
        padding: '0 8px',
        borderRadius: '8px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      /** Scroll host: must be allowed to shrink below its content, or the panel clips instead. */
      content: {
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        minHeight: 0,
        // Leave the outer 6px to the right-edge resize handle so it does not
        // sit on top of the document's vertical scrollbar.
        marginRight: '6px',
      },
      body: {
        margin: 0,
        padding: '10px 12px',
        flex: '1 1 auto',
        minHeight: 0,
        overflow: 'auto',
        overscrollBehavior: 'contain',
        scrollbarWidth: 'thin',
        scrollbarColor: 'var(--dsw-alias-scrollbar-bg-l2) transparent',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        fontFamily:
          'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
        fontSize: FONT_DEFAULT + 'px',
        lineHeight: 1.45,
      },
      hint: {
        flex: 'none',
        padding: '4px 10px',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-tertiary)',
        borderTop: '1px solid var(--dsw-alias-border-l2)',
      },
      footer: {
        flex: 'none',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '4px 12px',
        padding: '4px 24px 4px 10px',
        fontSize: '11px',
        color: 'var(--dsw-alias-label-tertiary)',
        borderTop: '1px solid var(--dsw-alias-border-l2)',
      },
      footerNote: {
        flex: '1 1 120px',
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      resizeHelp: {
        flex: 'none',
        whiteSpace: 'nowrap',
      },
      resizeRight: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        width: '6px',
        cursor: 'col-resize',
        touchAction: 'none',
      },
      resizeBottom: {
        position: 'absolute',
        left: 0,
        right: '18px',
        bottom: 0,
        height: '6px',
        cursor: 'row-resize',
        touchAction: 'none',
      },
      resizeCorner: {
        position: 'absolute',
        right: 0,
        bottom: 0,
        width: '18px',
        height: '18px',
        display: 'flex',
        alignItems: 'flex-end',
        justifyContent: 'flex-end',
        cursor: 'nwse-resize',
        touchAction: 'none',
        color: 'var(--dsw-alias-label-tertiary)',
      },
    }

    /** POST the current session to the host and return the parsed body. */
    async function requestDocument(sessionId, options) {
      const response = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          sessionId,
          detailLevel: options.detailLevel,
          includeToc: options.includeToc,
          maxSectionBudget: options.maxSectionBudget,
        }),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok || body.ok !== true) {
        throw new Error(body.error || `request failed with ${response.status}`)
      }
      return body
    }

    function copyText(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        return navigator.clipboard.writeText(text)
      }
      return Promise.reject(new Error('clipboard unavailable'))
    }

    function DocumentPanel(props) {
      const [doc, setDoc] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [copied, setCopied] = React.useState(false)
      const [fontSize, setFontSize] = React.useState(loadFontSize())
      const panelRef = React.useRef(null)

      const changeFont = (delta) => {
        const next = clampFontSize(fontSize + delta)
        setFontSize(next)
        saveFontSize(next)
      }

      /** Header button and corner double-click: back to the built-in size and font. */
      const restoreDefaults = () => {
        clearPanelSize()
        try {
          window.localStorage.removeItem(FONT_SIZE_KEY)
        } catch {
          // Ignore storage failures; the reset below still applies to this panel.
        }
        setFontSize(FONT_DEFAULT)
        const panel = panelRef.current
        if (panel !== null && panel !== undefined) {
          panel.style.width = DEFAULT_PANEL_WIDTH
          panel.style.height = DEFAULT_PANEL_HEIGHT
        }
      }

      React.useEffect(() => {
        if (!props.open || props.promise === null) return undefined
        let cancelled = false
        setDoc(null)
        setError(null)
        setCopied(false)
        props.promise
          .then((value) => {
            if (!cancelled) setDoc(value)
          })
          .catch((reason) => {
            if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason))
          })
        return () => {
          cancelled = true
        }
      }, [props.open, props.promise])

      if (!props.open) return null

      const markdown = doc === null ? '' : String(doc.markdown ?? '')
      const notes = doc !== null && Array.isArray(doc.notes) ? doc.notes : []
      const savedSize = loadPanelSize()
      const panelStyle =
        savedSize === null
          ? S.panel
          : Object.assign({}, S.panel, {
              width: savedSize.width + 'px',
              height: savedSize.height + 'px',
            })

      const overlay = h(
        'div',
        { style: S.overlay, role: 'dialog', 'aria-modal': 'true' },
        h(
          'div',
          {
            style: panelStyle,
            ref: panelRef,
            'data-std-panel': 'true',
            'data-std-version': CLIENT_VERSION,
          },
          h(
            'div',
            { style: S.header },
            h(
              'div',
              { style: S.title },
              '会话整理结果',
              h('span', { style: S.version }, 'v' + CLIENT_VERSION),
            ),
            h(
              'span',
              { style: S.fontGroup, 'data-std-font-group': 'true' },
              h(
                'button',
                {
                  type: 'button',
                  style: S.action,
                  title: '缩小正文字号（显示更多字）',
                  'aria-label': '缩小正文字号',
                  'data-std-font': 'decrease',
                  onClick: () => changeFont(-1),
                },
                'A−',
              ),
              h(
                'span',
                { style: S.fontValue, 'data-std-font-value': 'true' },
                fontSize + 'px',
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: S.action,
                  title: '放大正文字号（看得更清楚）',
                  'aria-label': '放大正文字号',
                  'data-std-font': 'increase',
                  onClick: () => changeFont(1),
                },
                'A+',
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                style: S.action,
                title: '恢复默认窗口大小和正文字号',
                'data-std-reset': 'true',
                onClick: restoreDefaults,
              },
              '恢复默认',
            ),
            h(
              'button',
              {
                type: 'button',
                style: S.action,
                disabled: doc === null,
                onClick: () => {
                  copyText(markdown)
                    .then(() => setCopied(true))
                    .catch(() => setCopied(false))
                },
              },
              copied ? '已复制' : '复制 Markdown',
            ),
            h('button', { type: 'button', style: S.action, onClick: props.onClose }, '关闭'),
          ),
          error !== null
            ? h('div', { style: S.hint }, `生成失败：${error}`)
            : doc === null
              ? h('div', { style: S.hint }, '正在整理当前会话…')
              : h(
                  'div',
                  { style: S.content },
                  h(
                    'pre',
                    {
                      style: Object.assign({}, S.body, { fontSize: fontSize + 'px' }),
                      'data-std-body': 'true',
                    },
                    markdown,
                  ),
                ),
          h(
            'div',
            { style: S.footer },
            h(
              'span',
              { style: S.footerNote, title: notes.join('；') || undefined, 'data-std-notes': 'true' },
              notes.length > 0 ? notes.join('；') : '',
            ),
            h('span', { style: S.resizeHelp }, '拖动边缘或右下角调整窗口 · 双击右下角恢复默认'),
          ),
          h('div', {
            style: S.resizeRight,
            'data-std-resize': 'right',
            title: '拖动调整窗口宽度',
            onPointerDown: (event) => beginPanelResize('e', event),
          }),
          h('div', {
            style: S.resizeBottom,
            'data-std-resize': 'bottom',
            title: '拖动调整窗口高度',
            onPointerDown: (event) => beginPanelResize('s', event),
          }),
          h(
            'div',
            {
              style: S.resizeCorner,
              'data-std-resize': 'corner',
              title: '拖动调整窗口大小，双击恢复默认',
              onPointerDown: (event) => beginPanelResize('both', event),
              onDoubleClick: (event) => {
                resetPanelSize(event)
                try {
                  window.localStorage.removeItem(FONT_SIZE_KEY)
                } catch {
                  // ignore storage failures
                }
                setFontSize(FONT_DEFAULT)
              },
            },
            h(
              'svg',
              {
                width: 12,
                height: 12,
                viewBox: '0 0 12 12',
                'aria-hidden': 'true',
                style: { display: 'block', pointerEvents: 'none' },
              },
              h('path', {
                d: 'M11 2 L2 11 M11 6 L6 11',
                fill: 'none',
                stroke: 'currentColor',
                strokeWidth: 1.3,
                strokeLinecap: 'round',
              }),
            ),
          ),
        ),
      )
      // The dialog lives at the top of <body>, outside the composer dock.
      return createBodyPortal(overlay)
    }

    function ComposerButton(props) {
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [promise, setPromise] = React.useState(null)

      const start = () => {
        if (busy) return
        setBusy(true)
        const pending = props.generate()
        // Both the panel and the spinner observe the same request.
        pending.catch(() => {}).finally(() => setBusy(false))
        setPromise(pending)
        setOpen(true)
      }

      return h(
        React.Fragment,
        null,
        h(
          'button',
          {
            type: 'button',
            style: busy ? Object.assign({}, S.button, S.buttonBusy) : S.button,
            title: '把当前会话整理成结构化 Markdown 文档',
            'aria-label': '把当前会话整理成结构化 Markdown 文档',
            disabled: busy,
            onClick: start,
          },
          busy ? '整理中…' : '整理成文档',
        ),
        h(DocumentPanel, {
          open,
          promise,
          onClose: () => setOpen(false),
        }),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'dsh-session-to-doc',
              order: 40,
              inject: (sessionId) => ({
                generate: () => requestDocument(sessionId, {}),
              }),
            },
            ComposerButton,
          ),
        )
      },
    }
  },
})
