/**
 * session-to-doc — reorganize the current session transcript into a
 * structured Markdown document instead of exporting it in chronological order.
 *
 * Written against the DSH 0.2.x developer-preview contracts
 * (`@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-llm`).
 * See README.md for the exact package versions this was developed and tested
 * against; those contracts may change between preview releases.
 *
 * @module session-to-doc
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Message } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type {
  InferArgs,
  JsonSchemaNode,
  ParameterSchemaSpec,
  ToolDefinition,
  ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'

/** Plugin name shown by the DSH plugin loader. */
export const name = 'dsh-session-to-doc'

/**
 * Services read by this plugin. Every `ctx.*` service touched inside
 * `apply()` must be listed here or the plugin either fails to load or its
 * tool silently loses that capability.
 *
 * - `tools`    → `ctx.tools.register(...)`
 * - `sessions` → `ctx.sessions` (resolving the current Session)
 * - `llm`      → `ctx.llm.stream(...)` (the two drafting rounds)
 */
export const inject = ['tools', 'sessions', 'llm']

/** Tool name presented to the model. */
const TOOL_NAME = 'session_to_doc'

/** Fixed model-facing description required by the product contract. */
const DESCRIPTION =
  '将当前会话中的对话记录重新组织为一份结构化 Markdown 文档，而不是按时间顺序原样导出。适合在用户需要把一段讨论整理成可交付文档时调用。'

/** Below this many non-whitespace characters the transcript is considered too thin to organize. */
const MIN_TRANSCRIPT_CHARS = 200

/** Transcript length (with fragment labels) above which the source is pre-digested chunk by chunk. */
const DIGEST_THRESHOLD_CHARS = 18_000

/** Target size of one digest chunk, in characters. */
const DIGEST_CHUNK_CHARS = 12_000

/** Maximum number of digest chunks sent to the model for one document. */
const MAX_DIGEST_CHUNKS = 12

/** Target length of one addressable transcript fragment (long messages are split at paragraph breaks). */
const FRAGMENT_CHARS = 6_000

/** Upper bound on how much evidence text is pasted into one leaf prompt. */
const MAX_LEAF_EVIDENCE_CHARS = 24_000

/** Hard safety cap for one leaf section when the caller gives no `maxSectionBudget`. */
const MAX_AUTO_SECTION_BUDGET = 2_000

/** Floor for a requested section budget; smaller values cannot hold a section. */
const MIN_SECTION_BUDGET = 40

/** Written verbatim when a section has no source material, so the gap stays visible. */
const INSUFFICIENT_MARKER = '[原始对话中相关信息较少]'

/** Default leaf budget, used when the model omits one. */
const DEFAULT_LEAF_BUDGET = {
  concise: 160,
  standard: 300,
  detailed: 600,
} as const

type DetailLevel = 'concise' | 'standard' | 'detailed'

/** One planned section, as returned to the caller in `outline`. */
export interface OutlineEntry {
  /** Statement-style section title. */
  title: string
  /** Heading depth, 1–3. */
  level: number
  /** Suggested character budget for the section. */
  budget: number
}

/** Internal planning entry: public fields plus the evidence fragment ids it cites. */
export interface PlannedEntry extends OutlineEntry {
  evidence?: number[]
}

/** Canonical tool output; this object is the only thing `execute` returns. */
export interface SessionToDocValue {
  /** Final Markdown document, with the TOC prepended when `includeToc` is true. */
  markdown: string
  /** Outline produced by the planning round. */
  outline: OutlineEntry[]
  /** Generated table of contents, always returned even when not embedded. */
  toc: string
  /**
   * Optional non-fatal findings (degraded sections, clamping, truncation, …).
   * Omitted entirely when there is nothing to report, so callers that only read
   * the original triple still get a clean value.
   */
  notes?: string[]
}

/**
 * Output DSL, kept only for type-level documentation and for the schema
 * parity test. The registered definition carries {@link OUTPUT_SCHEMA}, the
 * compiled form, because a profile-installed bundle cannot import DSH packages
 * at runtime (see README, "Why this plugin has no runtime imports").
 */
export const OUTPUT_SPEC = {
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: {
      type: 'string',
      required: true,
      description: '最终完整文档（含或不含 TOC，由 includeToc 决定）。',
    },
    outline: {
      type: 'array',
      required: true,
      description: 'AI 规划出的大纲，供 UI 卡片预览“准备怎么组织”。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', required: true },
          level: { type: 'integer', required: true },
          budget: { type: 'number', required: true },
        },
      },
    },
    toc: {
      type: 'string',
      required: true,
      description: '单独返回的目录字符串，方便用户复制。',
    },
    notes: {
      type: 'array',
      // Optional: omitted when empty so the value stays the original triple.
      description: '非致命提示，例如某章节信息不足、预算被压缩、对话被截断；无提示时不返回该字段。',
      items: { type: 'string' },
    },
  },
} as const satisfies ValueSchemaSpec

/** `OUTPUT_SPEC` compiled to the enforced JSON Schema subset. */
const OUTPUT_SCHEMA: JsonSchemaNode = {
  type: 'object',
  additionalProperties: false,
  properties: {
    markdown: {
      type: 'string',
      description: '最终完整文档（含或不含 TOC，由 includeToc 决定）。',
    },
    outline: {
      type: 'array',
      description: 'AI 规划出的大纲，供 UI 卡片预览“准备怎么组织”。',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string' },
          level: { type: 'integer' },
          budget: { type: 'number' },
        },
        required: ['title', 'level', 'budget'],
      },
    },
    toc: {
      type: 'string',
      description: '单独返回的目录字符串，方便用户复制。',
    },
    notes: {
      type: 'array',
      description: '非致命提示，例如某章节信息不足、预算被压缩、对话被截断；无提示时不返回该字段。',
      items: { type: 'string' },
    },
  },
  required: ['markdown', 'outline', 'toc'],
}

/**
 * Parameter DSL, kept for `InferArgs` and for the schema parity test; the
 * registered definition carries {@link PARAMETER_SCHEMA}.
 */
export const PARAMETER_SPEC = {
  detailLevel: {
    type: 'string',
    enum: ['concise', 'standard', 'detailed'],
    default: 'standard',
    description: '章节填充的详细程度：concise 更紧凑，standard 按信息密度，detailed 更充分。',
  },
  includeToc: {
    type: 'boolean',
    default: true,
    description: '是否在文档开头生成目录。',
  },
  maxSectionBudget: {
    type: 'number',
    description: '单章节最大字数上限；不传则由 AI 在规划阶段按信息密度自行分配。',
  },
} as const satisfies ParameterSchemaSpec

/** Arguments inferred from {@link PARAMETER_SPEC}, exactly as `defineTool` would. */
type Args = InferArgs<typeof PARAMETER_SPEC>

/** `PARAMETER_SPEC` compiled to the enforced JSON Schema subset. */
const PARAMETER_SCHEMA: JsonSchemaNode = {
  type: 'object',
  properties: {
    detailLevel: {
      type: 'string',
      enum: ['concise', 'standard', 'detailed'],
      default: 'standard',
      description: '章节填充的详细程度：concise 更紧凑，standard 按信息密度，detailed 更充分。',
    },
    includeToc: {
      type: 'boolean',
      default: true,
      description: '是否在文档开头生成目录。',
    },
    maxSectionBudget: {
      type: 'number',
      description: '单章节最大字数上限；不传则由 AI 在规划阶段按信息密度自行分配。',
    },
  },
}

/**
 * Build the error shape DSH's tool pipeline recognizes for bad arguments.
 *
 * `defineTool` throws an imported `ToolArgsError`; a bundle without runtime
 * imports reproduces that contract structurally (`name` + `code` +
 * `violations`), which is what the pipeline reads.
 * @param violations - one message per violation, in check order.
 */
function toolArgsError(violations: string[]): Error {
  const error = new Error(`invalid arguments: ${violations.join('; ')}`)
  error.name = 'ToolArgsError'
  return Object.assign(error, { code: 'INVALID_ARGS', violations })
}

/**
 * Validate the arguments DSH cannot check from the schema alone.
 * @param args - raw model arguments.
 * @returns Path-qualified violations; empty means valid.
 */
function validateArguments(args: unknown): string[] {
  const violations: string[] = []
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return ['arguments must be an object']
  }
  const raw = args as Record<string, unknown>
  if (
    raw.detailLevel !== undefined &&
    raw.detailLevel !== 'concise' &&
    raw.detailLevel !== 'standard' &&
    raw.detailLevel !== 'detailed'
  ) {
    violations.push('arguments.detailLevel must be one of "concise", "standard", "detailed"')
  }
  if (raw.includeToc !== undefined && typeof raw.includeToc !== 'boolean') {
    violations.push('arguments.includeToc must be a boolean')
  }
  if (raw.maxSectionBudget !== undefined && typeof raw.maxSectionBudget !== 'number') {
    violations.push('arguments.maxSectionBudget must be a number')
  }
  return violations
}

/**
 * Register the `session_to_doc` tool.
 * @param ctx - plugin context carrying the tools, sessions and llm services.
 */
export function apply(ctx: Context): void {
  /**
   * A plain `ToolDefinition` rather than `defineTool({...})`.
   *
   * `defineTool` is pure sugar: it compiles the DSL and wraps `execute` with
   * `validateArgs`. It lives in `@deepseek-ai/dsh-tools`, which a
   * profile-installed bundle cannot resolve at runtime, so this plugin hands
   * the registry the same compiled JSON Schema and performs the equivalent
   * checks itself. Types still come from `defineTool`'s `InferArgs`.
   */
  const definition: ToolDefinition = {
    name: TOOL_NAME,
    description: DESCRIPTION,
    // `ToolSchema.parameters` is the provider-facing raw JSON Schema object;
    // DSH asserts the same enforced subset on it as `assertSupportedJsonSchema`.
    parameters: PARAMETER_SCHEMA as Record<string, unknown>,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value): ContentBlock[] {
        // The canonical value stays the source of truth; render only projects
        // the Markdown string for the model.
        return [{ type: 'text', text: (value as unknown as SessionToDocValue).markdown }]
      },
    },
    async execute(rawArgs, exec): Promise<SessionToDocValue> {
      const options = normalizeOptions(rawArgs)

      return generateDocument(ctx, {
        session: resolveSession(ctx, exec.agent?.session),
        ...options,
        signal: exec.signal,
      })
    },
  }

  ctx.tools.register(definition)

  // The Web button is an optional surface: profiles without a web server (or
  // before the client is loaded) must keep the tool working. `ctx.inject`
  // waits for the service instead of making it a hard requirement.
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = (webCtx as unknown as { webServer?: WebServerLike }).webServer
    if (webServer === undefined) return
    // register() returns a disposer and does not own an effect itself; tie the
    // route to this plugin's lifetime so a reload can register it again.
    webCtx.effect(() =>
      webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        handler: createRouteHandler(ctx),
      }),
    )
  })
}

/** The single HTTP surface used by the Web button. */
export const ROUTE_PATH = '/session-to-doc/generate'

/** Minimal shape of the host Web server service this plugin registers on. */
interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: unknown, res: unknown) => unknown
  }): () => void
}

/** Everything the pipeline needs from the caller. */
export interface GenerateInput {
  /** Session whose transcript is reorganized. */
  session: Session
  /** Section liveness. */
  detailLevel?: DetailLevel
  /** Whether to prepend the TOC. */
  includeToc?: boolean
  /** Global per-section character cap. */
  maxSectionBudget?: number
  /** Cancels the two model rounds. */
  signal?: AbortSignal
}

/**
 * Run the full pipeline once.
 *
 * Shared by the agent tool and the Web button so both paths produce the same
 * document for the same arguments (no drifted implementations).
 * @param ctx - plugin context with the sessions and llm services.
 * @param input - session, detail level and budget settings.
 * @returns the canonical document value.
 */
export async function generateDocument(
  ctx: Context,
  input: GenerateInput,
): Promise<SessionToDocValue> {
  const detailLevel = input.detailLevel ?? 'standard'
  const includeToc = input.includeToc ?? true
  const maxSectionBudget = input.maxSectionBudget
  const signal = input.signal

  signal?.throwIfAborted()

  const transcript = extractTranscript(input.session)

  if (transcript.effectiveChars < MIN_TRANSCRIPT_CHARS) {
    return thinSessionValue(transcript)
  }

  const selection = await resolveModelSelection(ctx)
  const notes: string[] = []
  if (transcript.reminderMessages > 0) {
    notes.push(
      `已忽略 ${transcript.reminderMessages} 条系统注入提醒（约 ${transcript.reminderChars} 字），不参与主题规划。`,
    )
  }

  // Long sessions are condensed per chunk instead of dropping the middle:
  // the plan sees topic material for the whole conversation while each leaf
  // still gets its original evidence fragments for the writing round.
  let material = transcript.text
  let materialKind: 'transcript' | 'digest' = 'transcript'
  if (transcript.text.length > DIGEST_THRESHOLD_CHARS) {
    const digest = await digestTranscript(ctx, { selection, transcript, signal })
    material = digest.text
    materialKind = 'digest'
    notes.push(...digest.notes)
  }

  // Round 1 — cluster and plan. A model that cannot produce parseable
  // JSON twice is a business-level failure, not an infrastructure one:
  // degrade to a chronological transcript and keep the canonical shape.
  const plan = await planOutline(ctx, {
    selection,
    material,
    materialKind,
    fragmentIds: transcript.fragments.map((fragment) => fragment.id),
    detailLevel,
    maxSectionBudget,
    signal,
  })

  if (!plan.ok) {
    return degradedPlanValue(transcript, includeToc, plan.reason)
  }

  if (plan.outline.length === 0) {
    return {
      markdown: buildEmptyPlanMarkdown(transcript),
      outline: [],
      toc: '',
      notes: ['模型没有规划出任何章节；未生成结构化文档。'],
    }
  }

  const { outline: finalOutline, clamped } = enforceBudgetCap(plan.outline, maxSectionBudget)
  if (clamped > 0) {
    notes.push(`已按 maxSectionBudget=${maxSectionBudget} 压缩 ${clamped} 个章节的预算。`)
  }
  if (plan.issues !== undefined && plan.issues.length > 0) {
    notes.push(`大纲质检仍有未消除的问题：${plan.issues.join('；')}。`)
  }

  // Round 2 — fill each leaf from its own evidence fragments.
  const filled = await fillSections(ctx, {
    selection,
    transcript,
    material,
    materialKind,
    outline: finalOutline,
    detailLevel,
    signal,
  })
  notes.push(...filled.notes)

  const reconciled = reconcileSections(filled.markdown, finalOutline)
  notes.push(...reconciled.notes)

  const toc = generateToc(reconciled.markdown)
  const body = reconciled.markdown
  const markdown =
    includeToc && toc.length > 0 ? `> **目录**\n\n${toc}\n\n${body}` : body

  if (includeToc && toc.length === 0) {
    notes.push('正文中没有可识别的标题，未生成目录。')
  }

  const publicOutline: OutlineEntry[] = finalOutline.map(({ title, level, budget }) => ({
    title,
    level,
    budget,
  }))

  return notes.length > 0
    ? { markdown, outline: publicOutline, toc, notes }
    : { markdown, outline: publicOutline, toc }
}

/** Arguments after defaults and the constraints the schema cannot express. */
export interface NormalizedOptions {
  /** Section liveness. */
  detailLevel: DetailLevel
  /** Whether to prepend the TOC. */
  includeToc: boolean
  /** Global per-section character cap. */
  maxSectionBudget?: number
}

/**
 * Apply defaults and the cross-field rules, reporting violations the same way
 * the tool pipeline does.
 * @param raw - model arguments or a Web request payload.
 * @returns normalized options; throws `ToolArgsError`-shaped errors.
 */
function normalizeOptions(raw: unknown): NormalizedOptions {
  const violations = validateArguments(raw)
  if (violations.length > 0) throw toolArgsError(violations)

  const args = raw as Args
  const maxSectionBudget = args.maxSectionBudget

  // Constraints the schema DSL cannot express: a positive, finite, and
  // large-enough budget. Reported like a schema violation.
  if (maxSectionBudget !== undefined) {
    if (!Number.isFinite(maxSectionBudget) || maxSectionBudget <= 0) {
      throw toolArgsError(['arguments.maxSectionBudget must be a positive finite number of characters'])
    }
    if (maxSectionBudget < MIN_SECTION_BUDGET) {
      throw toolArgsError([
        `arguments.maxSectionBudget must be at least ${MIN_SECTION_BUDGET} characters`,
      ])
    }
  }

  return {
    detailLevel: args.detailLevel ?? 'standard',
    includeToc: args.includeToc ?? true,
    maxSectionBudget,
  }
}

// ---------------------------------------------------------------------------
// Web surface (the composer button)
// ---------------------------------------------------------------------------

/** Largest accepted request body; the payload is only a few short fields. */
const MAX_REQUEST_BYTES = 64 * 1024

/** Loopback hostnames the Web surface answers to. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

interface RouteRequestLike {
  method?: string
  headers?: Record<string, string | string[] | undefined>
  on(event: 'data' | 'end', listener: (chunk?: unknown) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

interface RouteResponseLike {
  writeHead(status: number, headers?: Record<string, string>): unknown
  end(body?: string): unknown
}

/** One HTTP result, so the handler stays testable without a socket. */
export interface RouteResult {
  status: number
  body: Record<string, unknown>
}

/**
 * Resolve the session and run the pipeline for one Web request.
 *
 * Exported separately from the socket handler so tests drive it directly.
 * @param ctx - plugin context.
 * @param payload - parsed JSON body: `sessionId?`, plus tool arguments.
 * @returns status + JSON body, including the canonical document fields.
 */
export async function runGenerateRequest(
  ctx: Context,
  payload: unknown,
): Promise<RouteResult> {
  let options: NormalizedOptions
  try {
    options = normalizeOptions(payload ?? {})
  } catch (error) {
    return { status: 400, body: { ok: false, error: messageOf(error) } }
  }

  const record =
    typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  const requested = record.sessionId

  let session: Session
  if (typeof requested === 'string' && requested.length > 0) {
    const found = ctx.sessions.get(requested as never)
    if (found === undefined) {
      return { status: 404, body: { ok: false, error: `unknown session: ${requested}` } }
    }
    session = found
  } else {
    try {
      session = resolveSession(ctx, undefined)
    } catch (error) {
      return { status: 409, body: { ok: false, error: messageOf(error) } }
    }
  }

  try {
    const value = await generateDocument(ctx, { session, ...options })
    return { status: 200, body: { ok: true, ...value } }
  } catch (error) {
    return { status: 500, body: { ok: false, error: messageOf(error) } }
  }
}

/**
 * Build the HTTP handler registered on the host Web server.
 * @param ctx - plugin context.
 * @returns a `(req, res)` handler for {@link ROUTE_PATH}.
 */
export function createRouteHandler(
  ctx: Context,
): (req: unknown, res: unknown) => Promise<void> {
  return async (req, res) => {
    const request = req as RouteRequestLike
    const response = res as RouteResponseLike

    if (!isLoopbackRequest(request)) {
      sendJson(response, 403, { ok: false, error: 'loopback only' })
      return
    }
    if ((request.method ?? 'GET').toUpperCase() !== 'POST') {
      sendJson(response, 405, { ok: false, error: 'method not allowed' })
      return
    }

    let payload: unknown
    try {
      payload = await readJsonBody(request)
    } catch (error) {
      sendJson(response, 400, { ok: false, error: messageOf(error) })
      return
    }

    let result: RouteResult
    try {
      result = await runGenerateRequest(ctx, payload)
    } catch (error) {
      result = { status: 500, body: { ok: false, error: messageOf(error) } }
    }
    sendJson(response, result.status, result.body)
  }
}

/**
 * Whether a request may trigger a document generation.
 *
 * This endpoint spends model calls, so it is stricter than a read route:
 * the request must arrive on a loopback authority, must not be cross-site,
 * and any `Origin` must match the `Host` it was sent to. Anything unparseable
 * is rejected — failing closed matters more than convenience here.
 * @param request - the incoming request.
 * @returns true when the request is same-origin and local.
 */
function isLoopbackRequest(request: RouteRequestLike): boolean {
  const host = firstHeader(request.headers, 'host')
  if (host === undefined || host === '') return false

  let authority: string
  try {
    const parsed = new URL(`http://${host}`)
    authority = parsed.host.toLowerCase()
    if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false
  } catch {
    return false
  }

  const fetchSite = (firstHeader(request.headers, 'sec-fetch-site') ?? '').toLowerCase()
  if (fetchSite === 'cross-site' || fetchSite === 'cross-origin') return false

  const origin = firstHeader(request.headers, 'origin')
  if (origin !== undefined && origin !== '') {
    try {
      if (new URL(origin).host.toLowerCase() !== authority) return false
    } catch {
      return false
    }
  }

  return true
}

function firstHeader(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (headers === undefined) return undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

async function readJsonBody(request: RouteRequestLike): Promise<unknown> {
  const chunks: string[] = []
  let size = 0

  await new Promise<void>((resolve, reject) => {
    request.on('data', (chunk?: unknown) => {
      const text = typeof chunk === 'string' ? chunk : String(chunk ?? '')
      size += text.length
      if (size > MAX_REQUEST_BYTES) {
        reject(new Error('request body too large'))
        return
      }
      chunks.push(text)
    })
    request.on('end', () => resolve())
    request.on('error', (error: Error) => reject(error))
  })

  const text = chunks.join('')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('request body is not valid JSON')
  }
}

function sendJson(response: RouteResponseLike, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(new TextEncoder().encode(text).length),
  })
  response.end(text)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

// ---------------------------------------------------------------------------
// Session extraction
// ---------------------------------------------------------------------------

/** One addressable slice of the source conversation. */
export interface TranscriptFragment {
  /** 1-based id printed in prompts and cited by `evidence`. */
  id: number
  role: 'user' | 'assistant'
  text: string
}

interface Transcript {
  /** Formatted transcript handed to the model; each fragment starts with `[片段 N · 用户|助手]`. */
  text: string
  /** Addressable source fragments, in conversation order. */
  fragments: TranscriptFragment[]
  /** Non-whitespace character count of the extracted conversation. */
  effectiveChars: number
  /** Total extracted characters (fragment text only). */
  originalChars: number
  /** Number of extracted user messages. */
  userMessages: number
  /** Number of extracted assistant messages. */
  assistantMessages: number
  /** Number of `<system-reminder>` blocks stripped from user messages. */
  reminderMessages: number
  /** Characters removed together with those reminder blocks. */
  reminderChars: number
}

/** Resolve the session being organized, preferring the executing agent's session. */
function resolveSession(ctx: Context, session: Session | undefined): Session {
  if (session !== undefined) return session

  // A tool invoked outside an agent still has a "current" session: the most
  // recently appended one. This keeps the tool usable from direct harness calls.
  let newest: Session | undefined
  for (const candidate of ctx.sessions.list()) {
    if (newest === undefined || candidate.seq > newest.seq) newest = candidate
  }
  if (newest === undefined) {
    throw new Error('session-to-doc: no active session is available')
  }
  return newest
}

/**
 * Extract the conversation as plain text: user messages and assistant final
 * replies only. Tool calls, tool results, reasoning blocks, images and files
 * are intentionally excluded from the MVP extraction.
 */
export function extractTranscript(session: Session): Transcript {
  const fragments: TranscriptFragment[] = []
  let userMessages = 0
  let assistantMessages = 0
  let reminderMessages = 0
  let reminderChars = 0

  for (const message of session.deriveMessages() as Message[]) {
    let text = messageText(message)
    if (text.length === 0) continue

    if (message.role === 'user') {
      const cleaned = stripSystemReminders(text)
      reminderMessages += cleaned.removed
      reminderChars += cleaned.removedChars
      text = cleaned.text
      if (text.length === 0) continue
      userMessages += 1
    } else if (message.role === 'assistant') {
      assistantMessages += 1
    } else {
      continue
    }

    for (const piece of splitFragmentText(text)) {
      fragments.push({ id: fragments.length + 1, role: message.role, text: piece })
    }
  }

  return {
    text: renderFragments(fragments),
    fragments,
    effectiveChars: fragments.reduce(
      (total, fragment) => total + countEffectiveChars(fragment.text),
      0,
    ),
    originalChars: fragments.reduce((total, fragment) => total + fragment.text.length, 0),
    userMessages,
    assistantMessages,
    reminderMessages,
    reminderChars,
  }
}

/** Render one source fragment with its citable id. */
function renderFragment(fragment: TranscriptFragment): string {
  return `[片段 ${fragment.id} · ${fragment.role === 'user' ? '用户' : '助手'}]\n\n${fragment.text}`
}

function renderFragments(fragments: TranscriptFragment[]): string {
  return fragments.map(renderFragment).join('\n\n')
}

/**
 * Drop DSH's user-role runtime injections before any model sees them. They are
 * wrapped in `<system-reminder>`…`</system-reminder>` (cwd, skills, time); a
 * stray opening tag without a closing one is treated as running to the end.
 */
export function stripSystemReminders(text: string): {
  text: string
  removed: number
  removedChars: number
} {
  let removed = 0
  let removedChars = 0
  let cleaned = text.replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/giu, (match) => {
    removed += 1
    removedChars += match.length
    return '\n'
  })
  const open = cleaned.search(/<system-reminder\b[^>]*>/iu)
  if (open >= 0) {
    removed += 1
    removedChars += cleaned.length - open
    cleaned = cleaned.slice(0, open)
  }
  cleaned = cleaned.replace(/\n{3,}/gu, '\n\n').trim()
  return { text: cleaned, removed, removedChars }
}

/** Split one message so no fragment is longer than FRAGMENT_CHARS, preferring paragraph breaks. */
function splitFragmentText(text: string): string[] {
  if (text.length <= FRAGMENT_CHARS) return [text]
  const pieces: string[] = []
  let rest = text.trim()
  while (rest.length > FRAGMENT_CHARS) {
    let cut = rest.lastIndexOf('\n\n', FRAGMENT_CHARS)
    if (cut < FRAGMENT_CHARS * 0.4) cut = rest.lastIndexOf('\n', FRAGMENT_CHARS)
    if (cut < FRAGMENT_CHARS * 0.4) cut = FRAGMENT_CHARS
    const piece = rest.slice(0, cut).trim()
    if (piece.length > 0) pieces.push(piece)
    rest = rest.slice(cut).replace(/^\s+/u, '')
  }
  if (rest.length > 0) pieces.push(rest)
  return pieces
}

// ---------------------------------------------------------------------------
// Long-session digest (chunked map step before planning)
// ---------------------------------------------------------------------------

interface DigestTopic {
  title: string
  facts: string[]
  fragments: number[]
}

interface DigestResult {
  /** Topic material covering the whole conversation, with original fragment ids. */
  text: string
  notes: string[]
}

/**
 * Condense a long conversation chunk by chunk so every part of it reaches the
 * planning round. Each chunk becomes topics that keep their original fragment
 * ids; the planner cites those ids as evidence for each leaf, and the fill
 * round uses the original fragments (not the digest) as its only source.
 */
async function digestTranscript(
  ctx: Context,
  input: { selection: ModelSelection; transcript: Transcript; signal?: AbortSignal },
): Promise<DigestResult> {
  const chunks = chunkFragments(input.transcript.fragments, DIGEST_CHUNK_CHARS)
  const selected = selectChunks(chunks, MAX_DIGEST_CHUNKS)
  const validIds = new Set(input.transcript.fragments.map((fragment) => fragment.id))
  const notes: string[] = []
  const blocks: string[] = []

  for (let index = 0; index < selected.length; index += 1) {
    const chunk = selected[index]!
    const rendered = renderFragments(chunk)
    let topics: DigestTopic[] | undefined

    for (let attempt = 0; attempt < 2 && topics === undefined; attempt += 1) {
      const prompt = buildDigestPrompt(rendered, index + 1, selected.length, attempt > 0)
      const turn = await runModel(ctx, input.selection, prompt, input.signal)
      try {
        topics = parseDigestJson(turn.text).map((topic) => ({
          ...topic,
          fragments: topic.fragments.filter((id) => validIds.has(id)),
        }))
      } catch {
        topics = undefined
      }
    }

    if (topics === undefined) {
      notes.push(`第 ${index + 1}/${selected.length} 段摘要失败，已用原文节选参与规划。`)
      blocks.push(
        `【第 ${index + 1} 段 · 摘要失败，以下为原文节选】\n${rendered.slice(0, 3_000)}`,
      )
      continue
    }

    if (topics.length === 0) {
      blocks.push(`【第 ${index + 1} 段主题素材】\n本段没有提取出实质主题。`)
      continue
    }

    const lines: string[] = [`【第 ${index + 1} 段主题素材】`]
    for (const topic of topics) {
      lines.push(`主题：${topic.title}`)
      if (topic.fragments.length > 0) lines.push(`片段：${topic.fragments.join('、')}`)
      for (const fact of topic.facts) lines.push(`- ${fact}`)
      lines.push('')
    }
    blocks.push(lines.join('\n').trim())
  }

  notes.unshift(
    `会话较长（${input.transcript.text.length} 字），已分 ${selected.length} 段提炼主题素材后再规划，原文未截断。`,
  )
  if (chunks.length > selected.length) {
    notes.push(
      `会话极长，已从 ${chunks.length} 个片段块中均匀抽取 ${selected.length} 块，其余 ${chunks.length - selected.length} 块未纳入。`,
    )
  }
  return { text: blocks.join('\n\n'), notes }
}

function chunkFragments(fragments: TranscriptFragment[], maxChars: number): TranscriptFragment[][] {
  const chunks: TranscriptFragment[][] = []
  let current: TranscriptFragment[] = []
  let size = 0
  for (const fragment of fragments) {
    const rendered = renderFragment(fragment).length + 2
    if (current.length > 0 && size + rendered > maxChars) {
      chunks.push(current)
      current = []
      size = 0
    }
    current.push(fragment)
    size += rendered
  }
  if (current.length > 0) chunks.push(current)
  return chunks
}

/** Evenly sample chunks across the whole conversation when there are more than the cap. */
function selectChunks(chunks: TranscriptFragment[][], limit: number): TranscriptFragment[][] {
  if (chunks.length <= limit) return chunks
  if (limit <= 1) return [chunks[0]!]
  const picked: TranscriptFragment[][] = []
  for (let index = 0; index < limit; index += 1) {
    const at = Math.round((index * (chunks.length - 1)) / (limit - 1))
    picked.push(chunks[at]!)
  }
  return picked
}

function buildDigestPrompt(rendered: string, index: number, total: number, retry: boolean): string {
  const reminder = retry
    ? '\n\n注意：上一次输出不是合法 JSON。这次只输出一个 JSON 对象，形如 {"topics":[{"title":"…","facts":["…"],"fragments":[1,2]}]}，不要解释、不要代码块围栏。'
    : ''
  return `你在为一份结构化文档做资料准备。下面是一段长对话按时间切出的第 ${index}/${total} 段，每条消息前有 [片段 N · 角色] 编号。

任务：把这一段内所有有信息量的主题提取为“主题素材”。要求：
1）按主题聚合，忽略出现顺序：同一主题如果被别的话题打断，必须合并为同一条素材；同一段内同一主题只出现一次。
2）每条素材包含三部分：title —— 陈述式、可交付的标题，禁止“用户询问了…”“助手回答了…”这类元描述；facts —— 该主题的关键事实、结论、数字、取舍，尽量保留原文信息，不编造；fragments —— 支撑该主题的片段编号整数数组（只能引用本段里出现过的编号）。
3）只保留有实质信息的主题，寒暄和过程性描述不要单列。
4）只输出 JSON：{"topics":[{"title":"…","facts":["…"],"fragments":[1,2]}]}，不要输出任何额外文字、不要代码块围栏。${reminder}

这一段的对话如下：
<<<
${rendered}
>>>`
}

/** Parse the digest JSON, tolerating code fences and surrounding prose. */
export function parseDigestJson(text: string): DigestTopic[] {
  const withoutFences = text
    .split('\n')
    .filter((line) => !/^\s*(```|~~~)/.test(line))
    .join('\n')
  const start = withoutFences.indexOf('{')
  const end = withoutFences.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('摘要回复中没有 JSON 对象')
  const parsed: unknown = JSON.parse(withoutFences.slice(start, end + 1))
  if (parsed === null || typeof parsed !== 'object') throw new Error('摘要 JSON 根值不是对象')
  const topics = (parsed as { topics?: unknown }).topics
  if (!Array.isArray(topics)) throw new Error('摘要 JSON 中缺少 topics 数组')

  const result: DigestTopic[] = []
  for (const item of topics) {
    const entry = (item ?? {}) as { title?: unknown; facts?: unknown; fragments?: unknown }
    if (typeof entry.title !== 'string') continue
    const title = cleanTitle(entry.title)
    if (title.length === 0) continue
    const facts = Array.isArray(entry.facts)
      ? entry.facts
          .filter((fact): fact is string => typeof fact === 'string' && fact.trim().length > 0)
          .map((fact) => fact.trim())
      : []
    result.push({ title, facts, fragments: normalizeEvidence(entry.fragments) })
  }
  return result
}

/** Normalize a model-provided evidence/fragment id list: positive integers, unique, sorted. */
function normalizeEvidence(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const ids = new Set<number>()
  for (const item of value) {
    const numeric =
      typeof item === 'number'
        ? item
        : typeof item === 'string' && /^\d+$/u.test(item.trim())
          ? Number(item)
          : Number.NaN
    if (Number.isInteger(numeric) && numeric > 0) ids.add(numeric)
  }
  return [...ids].sort((a, b) => a - b)
}

/** Visible text of one message; non-text blocks are skipped. */
function messageText(message: Message): string {
  if (message.role !== 'user' && message.role !== 'assistant') return ''
  const parts: string[] = []
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim().length > 0) {
      parts.push(block.text.trim())
    }
  }
  return parts.join('\n\n')
}

function countEffectiveChars(text: string): number {
  return text.replace(/\s+/gu, '').length
}

/** Canonical result for a session that does not carry enough material. */
function thinSessionValue(transcript: Transcript): SessionToDocValue {
  const markdown = [
    '# 暂无可整理的会话内容',
    '',
    `当前会话的有效文本不足 ${MIN_TRANSCRIPT_CHARS} 字，未生成结构化文档。请先展开讨论，再重新调用本工具。`,
    '',
    `- 有效文本：${transcript.effectiveChars} 字`,
    `- 用户消息：${transcript.userMessages} 条`,
    `- 助手消息：${transcript.assistantMessages} 条`,
  ].join('\n')

  return {
    markdown,
    outline: [],
    toc: '',
    notes: [`会话文本过短（${transcript.effectiveChars} 字），已跳过规划与填充。`],
  }
}

function buildEmptyPlanMarkdown(transcript: Transcript): string {
  return [
    '# 未能生成结构化文档',
    '',
    '模型没有返回可用的章节大纲，因此没有写正文。会话原文没有丢失，可以重试。',
    '',
    `- 有效文本：${transcript.effectiveChars} 字`,
  ].join('\n')
}

/**
 * Canonical result when the planning round never produced parseable JSON.
 * The transcript is quoted verbatim (not fenced) so its `### 用户` markers stay
 * visible text instead of turning into headings the TOC would pick up.
 */
function degradedPlanValue(
  transcript: Transcript,
  includeToc: boolean,
  reason: string,
): SessionToDocValue {
  const quoted = transcript.text
    .split('\n')
    .map((line) => (line.length === 0 ? '>' : `> ${line}`))
    .join('\n')

  const body = [
    '# 未能生成结构化大纲',
    '',
    '模型两次都没有返回可解析的大纲，本次已降级为按时间顺序的原样转写；如需结构化文档，请重试。',
    '',
    '## 会话原文',
    '',
    quoted,
  ].join('\n')

  const toc = generateToc(body)
  return {
    markdown: includeToc && toc.length > 0 ? `> **目录**\n\n${toc}\n\n${body}` : body,
    outline: [],
    toc,
    notes: [`大纲规划失败（${reason}），已降级为原样转写。`],
  }
}

// ---------------------------------------------------------------------------
// Model selection
// ---------------------------------------------------------------------------

interface ModelSelection {
  provider: string
  model: string
}

interface AgentDefaultModelLike {
  currentSelection?: () => unknown
  selection?: unknown
}

function isModelSelection(value: unknown): value is ModelSelection {
  if (value === null || typeof value !== 'object') return false
  const candidate = value as { provider?: unknown; model?: unknown }
  return (
    typeof candidate.provider === 'string' &&
    candidate.provider.length > 0 &&
    typeof candidate.model === 'string' &&
    candidate.model.length > 0
  )
}

/**
 * Pick the model used for planning and filling. The agent's configured default
 * is preferred; otherwise fall back to the first registered provider/model.
 */
async function resolveModelSelection(ctx: Context): Promise<ModelSelection> {
  const service = ctx.get('agentDefaultModel') as AgentDefaultModelLike | undefined
  const selected =
    typeof service?.currentSelection === 'function' ? service.currentSelection() : service?.selection
  if (isModelSelection(selected)) return selected

  const provider = ctx.llm.listProviders()[0]
  if (provider === undefined) {
    throw new Error('session-to-doc: no LLM provider is registered')
  }
  const models = await ctx.llm.listModels(provider.id)
  const first = models[0]
  if (first === undefined) {
    throw new Error(`session-to-doc: provider "${provider.id}" advertises no models`)
  }
  return { provider: provider.id, model: first.id }
}

// ---------------------------------------------------------------------------
// LLM rounds
// ---------------------------------------------------------------------------

interface ModelTurn {
  text: string
  /** True when the model stopped because it ran out of output budget. */
  truncated: boolean
}

async function runModel(
  ctx: Context,
  selection: ModelSelection,
  prompt: string,
  signal?: AbortSignal,
): Promise<ModelTurn> {
  const options: GenerateOptions = {
    provider: selection.provider,
    model: selection.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    temperature: 0.2,
    signal,
  }

  let text = ''
  let finish: Extract<StreamChunk, { type: 'finish' }> | undefined

  for await (const chunk of ctx.llm.stream(options)) {
    if (chunk.type === 'text-delta') {
      text += chunk.text
    } else if (chunk.type === 'finish') {
      finish = chunk
    }
  }

  if (finish === undefined) {
    throw new Error('session-to-doc: LLM stream ended without a terminal finish chunk')
  }
  const reason = finish.reason
  if (reason.kind === 'error' || reason.kind === 'aborted') {
    throw new Error(
      `session-to-doc: LLM call failed (${reason.failure.code}): ${reason.failure.message}`,
    )
  }
  return { text, truncated: reason.kind === 'max-tokens' }
}

interface PlanInput {
  selection: ModelSelection
  /** Transcript text, or digest material for long sessions. */
  material: string
  materialKind: 'transcript' | 'digest'
  /** Ids that evidence entries may cite (original fragment ids, even for digest material). */
  fragmentIds: number[]
  detailLevel: DetailLevel
  maxSectionBudget: number | undefined
  signal?: AbortSignal
}

/** Internal outline entry: `evidence` links a leaf to the fragments that may feed it. */
export interface PlannedEntry extends OutlineEntry {
  evidence?: number[]
}

type PlanResult =
  | { ok: true; outline: PlannedEntry[]; issues?: string[] }
  | { ok: false; reason: string }

/**
 * Round 1: clustered outline + leaf budgets + evidence ids, validated by a
 * deterministic self-check. Malformed JSON gets one retry; a structurally poor
 * outline gets one repair round, after which it is accepted with its issues
 * reported (never silently dropped).
 */
async function planOutline(ctx: Context, input: PlanInput): Promise<PlanResult> {
  const prompt = buildPlanPrompt(input)
  let lastError: unknown
  let parseFailures = 0
  let qualityRetries = 0
  let pendingRepair: string[] | undefined

  for (let attempt = 0; attempt < 4; attempt += 1) {
    let instruction = prompt
    if (pendingRepair !== undefined) {
      instruction = `${prompt}\n\n上一次大纲未通过质量自检：\n${pendingRepair
        .map((issue) => `- ${issue}`)
        .join('\n')}\n\n请修正以上问题后重新输出完整大纲（不要只输出修改的章节）。仍然只输出 JSON：{"outline":[{"title":"…","level":1,"budget":300,"evidence":[1,2]}]}，不要输出任何额外文字。`
    } else if (parseFailures > 0) {
      instruction = `${prompt}\n\n注意：上一次输出不是合法 JSON。这次只输出一个 JSON 对象，形如 {"outline":[{"title":"…","level":1,"budget":300,"evidence":[1,2]}]}，不要解释、不要代码块围栏。`
    }

    const turn = await runModel(ctx, input.selection, instruction, input.signal)
    let outline: PlannedEntry[]
    try {
      outline = normalizeOutline(parseOutlineJson(turn.text), input)
    } catch (error) {
      lastError = error
      parseFailures += 1
      pendingRepair = undefined
      if (parseFailures >= 2) break
      continue
    }

    if (outline.length === 0) return { ok: true, outline: [] }

    const issues = auditOutline(outline, input.fragmentIds)
    if (issues.length === 0) return { ok: true, outline }
    if (qualityRetries >= 1) return { ok: true, outline, issues }

    qualityRetries += 1
    pendingRepair = issues
  }

  // A model that keeps returning unusable output is a business-level miss,
  // not an infrastructure failure: the caller gets a canonical degraded value.
  return {
    ok: false,
    reason: lastError instanceof Error ? lastError.message : String(lastError ?? '大纲质量自检未通过'),
  }
}

function buildPlanPrompt(input: PlanInput): string {
  const detail =
    input.detailLevel === 'concise'
      ? 'concise：预算整体压低，叶子章节通常 100–200 字，只保留结论与关键事实。'
      : input.detailLevel === 'detailed'
        ? 'detailed：预算放宽，信息密集的叶子章节可分配到 500–800 字，保留背景、取舍和示例。'
        : 'standard：预算按信息密度正常分配，叶子章节通常 200–400 字。'

  const cap =
    input.maxSectionBudget === undefined
      ? ''
      : `\n所有叶子章节的预算都不得超过 ${input.maxSectionBudget} 字（这是调用方给出的硬上限）。\n`

  const materialIntro =
    input.materialKind === 'digest'
      ? '以下素材是把整段会话按时间分块后提炼出的主题素材（不是删节：所有块合并后覆盖了全量会话）。同一主题可能在多个块中重复出现，必须合并到同一章节；素材里的“片段：N、M”是原对话的片段编号，evidence 只能引用这些编号。'
      : '对话记录如下（每条消息前的 [片段 N · 用户/助手] 是片段编号，仅用于 evidence 引用，不要写进标题）。'

  return `你收到一段对话记录。你的任务不是按时间顺序复述它，而是把它重组为一份结构化文档。先只输出大纲，不要写正文。要求：
1）按主题聚类，忽略对话轮次的先后顺序。同一个主题如果在对话中被其他话题打断过，必须合并到同一章节。
2）每个章节标题必须是陈述性、可交付的，禁止“用户询问了…”“助手回答了…”这类元描述。
3）用嵌套编号列表表示层级，最多三级（对应 JSON 中的 level 1/2/3）。
4）为每个叶子章节分配一个建议字数预算（基于该主题在对话中的信息密度；如果调用方给了 maxSectionBudget，所有预算不得超过该值）。
5）每个叶子章节必须给出 evidence：支撑该主题的片段编号整数数组（引用素材里的 [片段 N]；只写直接相关的片段，可以是多个；不得写不存在的编号）。
6）只输出 JSON：{ outline: [{ title, level, budget, evidence }] }，不要输出任何额外文字。

方法（先聚类，再命名，最后排版）：
- 第一步 · 聚类：先通读全部素材，按主题把相关片段归成组。同一个主题不管被别的话题打断过几次，只能归为同一组，必须合并到同一章节。
- 第二步 · 命名：给每个组起一个陈述式、可交付的标题，直接说清这一节讲什么；标题里不要出现“用户询问了…”“助手回答了…”这类元描述。
- 第三步 · 组网：只按主题之间的逻辑关系决定先后与层级（不要按最早出现时间排序）；最多三级。
- 第四步 · 预算与证据：按该主题的信息密度分配字数预算，并为每个叶子章节列出直接相关的片段编号。
自检：如果两个叶子标题看起来在说同一个主题，合并它们；如果某个叶子章节找不到直接相关的片段编号，不要凭空造章节。

详细程度：${detail}
${cap}
${materialIntro}
<<<
${input.material}
>>>`
}

/** Parse the planning JSON, tolerating code fences and surrounding prose. */
export function parseOutlineJson(
  text: string,
): { title: string; level: number; budget: number; evidence?: number[] }[] {
  const withoutFences = text
    .split('\n')
    .filter((line) => !/^\s*(```|~~~)/.test(line))
    .join('\n')
  const start = withoutFences.indexOf('{')
  const end = withoutFences.lastIndexOf('}')
  if (start < 0 || end <= start) {
    throw new Error('回复中没有 JSON 对象')
  }
  const parsed: unknown = JSON.parse(withoutFences.slice(start, end + 1))
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error('JSON 根值不是对象')
  }
  const outline = (parsed as { outline?: unknown }).outline
  if (!Array.isArray(outline)) {
    throw new Error('JSON 中缺少 outline 数组')
  }
  return outline.map((item: unknown) => {
    const entry = (item ?? {}) as {
      title?: unknown
      level?: unknown
      budget?: unknown
      evidence?: unknown
    }
    const evidence = normalizeEvidence(entry.evidence)
    return {
      title: typeof entry.title === 'string' ? entry.title : '',
      level: typeof entry.level === 'number' ? entry.level : 1,
      budget: typeof entry.budget === 'number' ? entry.budget : 0,
      ...(evidence.length > 0 ? { evidence } : {}),
    }
  })
}

/** Clean and bound the model's outline: titles, levels, budgets, section count. */
export function normalizeOutline(
  raw: { title: string; level: number; budget: number; evidence?: number[] }[],
  input: Pick<PlanInput, 'detailLevel'>,
): PlannedEntry[] {
  const cleaned = raw
    .map((item) => ({ ...item, title: cleanTitle(item.title) }))
    .filter((item) => item.title.length > 0)

  // Bound the number of sections so one runaway plan cannot explode the output.
  const capped = cleaned.slice(0, 40)

  if (capped.length === 0) return []

  const minLevel = Math.min(...capped.map((item) => clampInteger(item.level, 1, 3)))
  // Only the automatic ceiling is applied here. A caller-provided
  // `maxSectionBudget` is enforced later by `enforceBudgetCap`, which also
  // reports how many sections it had to shrink.
  const budgetCap = MAX_AUTO_SECTION_BUDGET

  let previousLevel = 0
  const result: PlannedEntry[] = []
  for (const item of capped) {
    let level = clampInteger(item.level, 1, 3) - (minLevel - 1)
    level = clampInteger(level, 1, 3)
    // Never jump down more than one level at a time; that keeps headings a tree.
    if (previousLevel > 0 && level > previousLevel + 1) level = previousLevel + 1
    const fallback = DEFAULT_LEAF_BUDGET[input.detailLevel]
    const rawBudget = Number.isFinite(item.budget) && item.budget > 0 ? item.budget : fallback
    const budget = clampInteger(rawBudget, MIN_SECTION_BUDGET, Math.max(budgetCap, MIN_SECTION_BUDGET))
    const evidence = normalizeEvidence(item.evidence)
    result.push(evidence.length > 0 ? { title: item.title, level, budget, evidence } : { title: item.title, level, budget })
    previousLevel = level
  }
  return result
}

const OUTLINE_META_TITLE =
  /(?:用户|助手|提问者|回答者).{0,12}(?:询问|提问|问了|回答|回复|提到|说明|指出|表示|说过|要求)/u
const OUTLINE_QUESTION_TITLE =
  /^(?:为什么|为何|如何|怎么|怎样|是否|能否|可否|什么|哪些|哪个|谁|何时|多少|要不要|能不能)|[？?]\s*$/u

/**
 * Deterministic outline self-check: rejected patterns from the planning
 * prompt, missing/unknown evidence ids, and leaves that look like two names for
 * the same topic. Returned strings are fed back to the model as a repair brief.
 */
export function auditOutline(outline: PlannedEntry[], validFragmentIds: Iterable<number>): string[] {
  const valid = new Set(validFragmentIds)
  const issues: string[] = []
  const normalizedTitles = outline.map((entry) => normalizeTitleKey(entry.title))

  outline.forEach((entry, index) => {
    if (OUTLINE_META_TITLE.test(entry.title)) {
      issues.push(`「${entry.title}」是元描述式标题，必须改成陈述式、可交付的主题标题`)
    } else if (OUTLINE_QUESTION_TITLE.test(entry.title.trim())) {
      issues.push(`「${entry.title}」是疑问句式标题，必须改成陈述式标题`)
    }

    if (!hasDeeperSuccessor(outline, index)) {
      if (entry.evidence === undefined || entry.evidence.length === 0) {
        issues.push(`叶子章节「${entry.title}」缺少 evidence（支撑它的片段编号）`)
      } else {
        const unknown = entry.evidence.filter((id) => !valid.has(id))
        if (unknown.length > 0) {
          issues.push(`「${entry.title}」引用了不存在的片段编号：${unknown.join('、')}`)
        }
      }
    }
  })

  for (let i = 0; i < outline.length; i += 1) {
    if (hasDeeperSuccessor(outline, i)) continue
    for (let j = i + 1; j < outline.length; j += 1) {
      if (hasDeeperSuccessor(outline, j)) continue
      if (normalizedTitles[i] === normalizedTitles[j]) continue
      if (titleSimilarity(outline[i]!.title, outline[j]!.title) >= 0.75) {
        issues.push(`「${outline[i]!.title}」与「${outline[j]!.title}」疑似把同一主题拆成了两个叶子章节，请合并`)
      }
    }
  }
  return issues
}

function titleBigrams(title: string): Set<string> {
  const compact = normalizeTitleKey(title).replace(/\s+/gu, '')
  const grams = new Set<string>()
  for (let i = 0; i < compact.length - 1; i += 1) grams.add(compact.slice(i, i + 2))
  return grams
}

function titleSimilarity(a: string, b: string): number {
  const left = titleBigrams(a)
  const right = titleBigrams(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return (2 * shared) / (left.size + right.size)
}

/** Count sections whose budget exceeded the caller's cap, and clamp them. */
function enforceBudgetCap(
  outline: OutlineEntry[],
  maxSectionBudget: number | undefined,
): { outline: OutlineEntry[]; clamped: number } {
  if (maxSectionBudget === undefined) return { outline, clamped: 0 }
  let clamped = 0
  const result = outline.map((entry) => {
    if (entry.budget <= maxSectionBudget) return entry
    clamped += 1
    return { ...entry, budget: maxSectionBudget }
  })
  return { outline: result, clamped }
}

interface FillInput {
  selection: ModelSelection
  transcript: Transcript
  /** Transcript text, or digest material for long sessions. */
  material: string
  materialKind: 'transcript' | 'digest'
  outline: PlannedEntry[]
  detailLevel: DetailLevel
  signal?: AbortSignal
}

interface FillResult {
  markdown: string
  notes: string[]
}

/**
 * Round 2: write each leaf from its own evidence fragments only. Leaves that
 * received no evidence (the model ignored the id contract twice) fall back to
 * the original single-call whole-document prompt.
 */
async function fillSections(ctx: Context, input: FillInput): Promise<FillResult> {
  const outlineLines = input.outline
    .map((entry) => `${'  '.repeat(entry.level - 1)}- level ${entry.level}，预算 ${entry.budget} 字：${entry.title}`)
    .join('\n')
  const leaves = input.outline
    .map((entry, index) => ({ entry, index }))
    .filter(({ index }) => !hasDeeperSuccessor(input.outline, index))
  const byId = new Map(input.transcript.fragments.map((fragment) => [fragment.id, fragment]))
  const evidenceReady =
    leaves.length > 0 &&
    leaves.every(({ entry }) => (entry.evidence ?? []).some((id) => byId.has(id)))

  if (!evidenceReady) {
    const markdown = await fillWholeDocument(ctx, input, outlineLines)
    return { markdown, notes: [] }
  }

  const notes: string[] = []
  const missing: string[] = []
  const bodies = new Map<number, string>()

  for (const { entry, index } of leaves) {
    let source = ''
    let omitted = 0
    for (const id of entry.evidence ?? []) {
      const fragment = byId.get(id)
      if (fragment === undefined) continue
      const rendered = renderFragment(fragment)
      if (source.length > 0 && source.length + rendered.length > MAX_LEAF_EVIDENCE_CHARS) {
        omitted += 1
        continue
      }
      source = source.length > 0 ? `${source}\n\n${rendered}` : rendered
    }
    if (omitted > 0) {
      notes.push(`章节「${entry.title}」的证据片段过长，已略去排在后面的 ${omitted} 个片段。`)
    }

    const prompt = buildLeafPrompt(entry, outlineLines, source, input.detailLevel)
    const turn = await runModel(ctx, input.selection, prompt, input.signal)
    let body = leafBodyFromReply(turn.text, entry.title)
    if (body.length === 0) {
      body = INSUFFICIENT_MARKER
      missing.push(entry.title)
    }
    if (turn.truncated) {
      notes.push(`章节「${entry.title}」的正文可能被截断（模型达到输出上限）。`)
    }
    const used = countEffectiveChars(body)
    if (used > entry.budget) {
      notes.push(`章节「${entry.title}」正文约 ${used} 字，超过预算 ${entry.budget} 字。`)
    }
    bodies.set(index, body)
  }

  if (missing.length > 0) {
    notes.unshift(`以下章节在模型正文中缺失，已用占位标记补齐：${missing.join('、')}`)
  }

  const blocks = input.outline.map((entry, index) => {
    const body = bodies.get(index)
    return `${'#'.repeat(entry.level)} ${entry.title}${body !== undefined ? `\n\n${body}` : ''}`
  })
  return { markdown: blocks.join('\n\n'), notes }
}

function buildLeafPrompt(
  entry: PlannedEntry,
  outlineLines: string,
  source: string,
  detailLevel: DetailLevel,
): string {
  return `你正在为一篇结构化文档撰写其中一个叶子章节的正文。

目标章节：${entry.title}
所在层级：${entry.level}
字数预算：${entry.budget} 字（按汉字与可见字符计，不含空白；必须严格遵守）

全文大纲（仅供定位，只写目标章节，不要写其它章节）：
${outlineLines}

写作约束：
1）只写这一个章节的正文，只能使用下面给出的对话片段中与该主题直接相关的内容，不得跨章借用，不得补充片段之外的事实。
2）如果信息不足，写 ${INSUFFICIENT_MARKER}，不要编造。
3）遵守字数预算；超预算时优先保留具体结论和事实，删减过渡性表述。
4）只输出这一节的正文：不要输出章节标题、不要用 # 开头（标题由系统加）；可以使用列表、加粗和表格组织内容。
5）不要在正文中嵌入目录（TOC），TOC 由系统在下一步生成。

详细程度：${detailLevel}

直接相关的对话片段（仅这些）：
<<<
${source}
>>>`
}

/** Extract the body of one leaf from a reply that may (wrongly) repeat its own heading. */
function leafBodyFromReply(text: string, title: string): string {
  const trimmed = stripOuterFence(text).trim()
  if (trimmed.length === 0) return ''
  const parsed = parseMarkdownDocument(trimmed)
  if (parsed.sections.length === 0) return parsed.preamble.trim()

  const key = normalizeTitleKey(title)
  const own = parsed.sections.filter((section) => normalizeTitleKey(section.title) === key)
  if (own.length === 0) return trimmed

  const pieces = own.map((section) => section.body.trim()).filter(Boolean)
  for (const section of parsed.sections) {
    if (own.includes(section)) continue
    pieces.push(`${'#'.repeat(section.level)} ${section.title}\n\n${section.body.trim()}`)
  }
  return pieces.join('\n\n')
}

/** Legacy single-call fill, used when the outline carries no usable evidence ids. */
async function fillWholeDocument(ctx: Context, input: FillInput, outlineLines: string): Promise<string> {

  const prompt = `基于以下大纲，为每个叶子章节撰写正文。约束：
1）每一章只能使用对话记录中与该主题直接相关的内容，不得跨章借用。
2）如果某章信息不足，写 ${INSUFFICIENT_MARKER}，不要编造。
3）遵守每个章节的字数预算；超预算时优先保留具体结论和事实，删减过渡性表述。
4）输出完整的 Markdown 正文，用 #/##/### 控制层级；标题文本必须与大纲完全一致。
5）不要在正文中嵌入目录（TOC），TOC 由系统在下一步生成。
6）严格按大纲顺序输出，不要新增大纲之外的章节。

详细程度：${input.detailLevel}

大纲（缩进表示层级）：
${outlineLines}

对话记录如下：
<<<
${input.material}
>>>`

  const turn = await runModel(ctx, input.selection, prompt, input.signal)
  const markdown = stripOuterFence(turn.text).trim()
  if (markdown.length === 0) {
    throw new Error('session-to-doc: filling round returned an empty document')
  }
  return markdown
}

/** Remove a single Markdown fence wrapped around the whole response. */
function stripOuterFence(text: string): string {
  const trimmed = text.trim()
  const match = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/u.exec(trimmed)
  return match?.[1] ?? trimmed
}

// ---------------------------------------------------------------------------
// Deterministic assembly
// ---------------------------------------------------------------------------

interface Section {
  title: string
  level: number
  body: string
}

interface ParsedDocument {
  preamble: string
  sections: Section[]
}

/**
 * Rebuild the document from the authoritative outline: sections are reordered
 * to match the plan, repeated titles are merged into one section, and missing
 * leaves receive the explicit insufficiency marker.
 */
export function reconcileSections(
  markdown: string,
  outline: OutlineEntry[],
): { markdown: string; notes: string[] } {
  const parsed = parseMarkdownDocument(markdown)
  const notes: string[] = []

  const byTitle = new Map<string, Section[]>()
  for (const section of parsed.sections) {
    const key = normalizeTitleKey(section.title)
    const list = byTitle.get(key)
    if (list === undefined) byTitle.set(key, [section])
    else list.push(section)
  }

  const used = new Set<Section>()
  const blocks: string[] = []
  const missing: string[] = []

  outline.forEach((entry, index) => {
    const isLeaf = !hasDeeperSuccessor(outline, index)
    const matches = (byTitle.get(normalizeTitleKey(entry.title)) ?? []).filter(
      (section) => !used.has(section),
    )

    let body = ''
    if (matches.length > 1) {
      // Merging the same topic back into one chapter is the intended shape, not
      // a degraded result, so it does not produce a note.
      body = matches.map((section) => section.body.trim()).filter(Boolean).join('\n\n')
    } else if (matches.length === 1) {
      body = matches[0]!.body.trim()
    }
    for (const section of matches) used.add(section)

    if (body.length === 0 && isLeaf) {
      body = INSUFFICIENT_MARKER
      missing.push(entry.title)
    }

    blocks.push(`${'#'.repeat(entry.level)} ${entry.title}${body.length > 0 ? `\n\n${body}` : ''}`)
  })

  if (missing.length > 0) {
    notes.push(`以下章节在模型正文中缺失，已用占位标记补齐：${missing.join('、')}`)
  }

  const leftovers = parsed.sections.filter((section) => !used.has(section))
  if (leftovers.length > 0) {
    notes.push(`模型额外产出了 ${leftovers.length} 个大纲之外的小节，已追加到文末。`)
    for (const section of leftovers) {
      const level = clampInteger(section.level, 1, 3)
      blocks.push(`${'#'.repeat(level)} ${section.title}${section.body.trim() ? `\n\n${section.body.trim()}` : ''}`)
    }
  }

  const preamble = parsed.preamble.trim()
  const document = (preamble.length > 0 ? [preamble, ...blocks] : blocks).join('\n\n')
  return { markdown: document, notes }
}

function hasDeeperSuccessor(outline: OutlineEntry[], index: number): boolean {
  const current = outline[index]
  if (current === undefined) return false
  for (let next = index + 1; next < outline.length; next += 1) {
    const candidate = outline[next]
    if (candidate === undefined) continue
    if (candidate.level <= current.level) return false
    return true
  }
  return false
}

/**
 * A fence may be indented by at most three spaces (CommonMark); four or more
 * spaces start an indented code block instead, so its `#` lines are never
 * headings and never toggle fence state.
 */
const FENCE_LINE = /^( {0,3})(`{3,}|~{3,})(.*)$/u

/** An ATX heading may be indented by at most three spaces. */
const HEADING_LINE = /^( {0,3})(#{1,6})\s+(.*?)\s*$/u

/** Split Markdown into ATX-heading sections while ignoring `#` lines inside fenced code. */
export function parseMarkdownDocument(markdown: string): ParsedDocument {
  const lines = markdown.split(/\r?\n/u)
  const sections: Section[] = []
  let preamble: string[] = []
  let current: Section | undefined
  let fence: { marker: string; length: number } | undefined

  for (const line of lines) {
    const fenceMatch = FENCE_LINE.exec(line)
    if (fence !== undefined) {
      appendLine(line)
      if (
        fenceMatch !== null &&
        fenceMatch[2]!.startsWith(fence.marker) &&
        fenceMatch[2]!.length >= fence.length
      ) {
        fence = undefined
      }
      continue
    }
    if (fenceMatch !== null) {
      fence = { marker: fenceMatch[2]![0]!, length: fenceMatch[2]!.length }
      appendLine(line)
      continue
    }

    const heading = HEADING_LINE.exec(line)
    if (heading !== null) {
      const title = cleanTitle(heading[3]!.replace(/\s+#+\s*$/u, ''))
      current = { title, level: heading[2]!.length, body: '' }
      sections.push(current)
      continue
    }
    appendLine(line)
  }

  function appendLine(line: string): void {
    if (current === undefined) preamble.push(line)
    else current.body = current.body.length === 0 ? line : `${current.body}\n${line}`
  }

  return { preamble: preamble.join('\n'), sections }
}

/** Strip list markers, heading hashes and meta-descriptive prefixes from a title. */
export function cleanTitle(raw: string): string {
  let title = raw.replace(/\s+/gu, ' ').trim()
  title = title.replace(/^#{1,6}\s+/u, '')
  title = title.replace(/^\d+(?:\.\d+)*[.)、]\s*/u, '')
  title = title.replace(/^[-*+]\s+/u, '')
  title = stripInlineMarkup(title)
  title = title.replace(/^(?:用户|助手|提问者|回答者)\s*(?:询问|提问|问|回答|回复|提到|说明|指出|表示)(?:了|过)?\s*[:：]?\s*/u, '')
  return title.trim()
}

/**
 * Remove the inline markup that GitHub renders as styling rather than text:
 * HTML tags, paired emphasis markers and stray `*`/`~` characters. Underscores
 * inside words (snake_case identifiers) are preserved.
 */
function stripInlineMarkup(input: string): string {
  return input
    .replace(/<[^>]*>/gu, '')
    .replace(/\*\*(.+?)\*\*/gu, '$1')
    .replace(/__(.+?)__/gu, '$1')
    .replace(/~~(.+?)~~/gu, '$1')
    .replace(/(^|[\s(])\*([^*]+)\*(?=$|[\s).,])/gu, '$1$2')
    .replace(/(^|[\s(])_([^_]+)_(?=$|[\s).,])/gu, '$1$2')
    .replace(/[*~]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
}

/** Case/punctuation-insensitive key used to merge headings that name the same section. */
function normalizeTitleKey(title: string): string {
  return title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

// ---------------------------------------------------------------------------
// Table of contents
// ---------------------------------------------------------------------------

/**
 * GitHub-style anchor slug: lowercase, strip HTML tags and emphasis markers,
 * keep letters/numbers/spaces/hyphens, then turn spaces into hyphens.
 */
export function slugifyTitle(title: string): string {
  const withoutHtml = title.replace(/<[^>]*>/gu, '')
  const withoutEmphasis = withoutHtml.replace(/[*_~]/gu, '')
  const lowered = withoutEmphasis.toLowerCase()
  const kept = Array.from(lowered)
    .filter((char) => /[\p{L}\p{N}\s-]/u.test(char))
    .join('')
  const slug = kept.trim().replace(/\s+/gu, '-')
  return slug.length > 0 ? slug : 'section'
}

/**
 * Build a nested Markdown list of links from the document headings. Heading
 * lines inside fenced code blocks are ignored; duplicate titles receive
 * `-1`, `-2`, … suffixes so every anchor stays unique.
 */
export function generateToc(markdown: string): string {
  const headings = extractHeadings(markdown)
  if (headings.length === 0) return ''

  const minLevel = Math.min(...headings.map((heading) => heading.level))
  const seen = new Map<string, number>()
  const lines = headings.map((heading) => {
    const base = slugifyTitle(heading.title)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    const slug = count === 0 ? base : `${base}-${count}`
    const indent = '  '.repeat(heading.level - minLevel)
    return `${indent}- [${escapeLinkText(heading.title)}](#${slug})`
  })
  return lines.join('\n')
}

function escapeLinkText(title: string): string {
  return title.replace(/[[\]]/gu, (match) => `\\${match}`)
}

interface Heading {
  level: number
  title: string
}

function extractHeadings(markdown: string): Heading[] {
  const headings: Heading[] = []
  let fence: { marker: string; length: number } | undefined

  for (const line of markdown.split(/\r?\n/u)) {
    const fenceMatch = FENCE_LINE.exec(line)
    if (fence !== undefined) {
      if (
        fenceMatch !== null &&
        fenceMatch[2]!.startsWith(fence.marker) &&
        fenceMatch[2]!.length >= fence.length
      ) {
        fence = undefined
      }
      continue
    }
    if (fenceMatch !== null) {
      fence = { marker: fenceMatch[2]![0]!, length: fenceMatch[2]!.length }
      continue
    }

    const heading = HEADING_LINE.exec(line)
    if (heading === null) continue
    const title = cleanTitle(heading[3]!.replace(/\s+#+\s*$/u, ''))
    if (title.length === 0) continue
    headings.push({ level: heading[2]!.length, title })
  }
  return headings
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

function clampInteger(value: number, min: number, max: number): number {
  const rounded = Number.isFinite(value) ? Math.round(value) : min
  return Math.min(Math.max(rounded, min), max)
}

/** Pure helpers exposed for tests; not part of the plugin's public contract. */
export const internals = {
  extractTranscript,
  stripSystemReminders,
  parseOutlineJson,
  normalizeOutline,
  auditOutline,
  parseDigestJson,
  reconcileSections,
  parseMarkdownDocument,
  generateToc,
  slugifyTitle,
  cleanTitle,
  countEffectiveChars,
  normalizeOptions,
  readJsonBody,
  isLoopbackRequest,
}
