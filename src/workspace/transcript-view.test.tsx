import { describe, expect, test } from 'bun:test'
import type { ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PermissionUpdate } from '@just-apps/claude-code'
import { fromTranscript, initialSession, type Pending, reduce, type SessionModel } from '@just-apps/claude-code'
import { PendingPrompt, promptStates, SessionTranscript, WorkItems } from './transcript-view'

const lines = (name: string) =>
  Bun.file(Bun.fileURLToPath(import.meta.resolve(`@just-apps/claude-code/fixtures/${name}`))).text().then(t => t.split('\n').filter(Boolean))

const replay = (all: string[], until = all.length) => all.slice(0, until).reduce<SessionModel>(reduce, initialSession)

const text = (html: string) => html.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&')

const html = (model: SessionModel) => renderToStaticMarkup(<SessionTranscript model={model} />)

// A turn's work folds, and a folded body doesn't render: its items render on their own.
const work = (model: SessionModel) =>
  text(renderToStaticMarkup(<WorkItems items={model.turns.filter(t => t.kind !== 'user')} live={{ running: false, waiting: new Set() }} />))

const prompt = (pending: Pending) => text(renderToStaticMarkup(<PendingPrompt pending={pending} respond={() => {}} />))

const sent = (pending: Pending) => {
  const out: unknown[] = []
  const element = PendingPrompt({ pending, respond: line => out.push(JSON.parse(line)) }) as ReactElement<Record<string, (...a: unknown[]) => void>>
  return { props: element.props, out }
}

describe('SessionTranscript', () => {
  test('mounts only its last turns, the rest behind a button', () => {
    const turns = Array.from({ length: 250 }, (_, i) => ({ kind: 'user' as const, id: `u${i}`, text: `message ${i}.`, attachments: [] }))
    const out = text(html({ ...initialSession, status: 'idle', turns }))
    expect(out).toContain('Show earlier turns')
    expect(out).toContain('message 249.')
    expect(out).toContain('message 50.')
    expect(out).not.toContain('message 49.')
  })

  test('renders turns across blocks in order', () => {
    const turns = Array.from({ length: 120 }, (_, i) => ({ kind: 'user' as const, id: `u${i}`, text: `message ${i}.`, attachments: [] }))
    const out = text(html({ ...initialSession, status: 'idle', turns }))
    const at = turns.map(t => out.indexOf(t.text))
    expect(at.every((i, n) => i >= 0 && (n === 0 || i > at[n - 1]))).toBe(true)
  })

  test('past transcript', async () => {
    const model = fromTranscript(await lines('transcript.jsonl'))
    const markup = html(model)
    const out = text(markup)
    for (const text of ['List the files and plan the work', 'Here is a screenshot', '3 tool calls']) expect(out).toContain(text)
    // A finished session's task list would keep spinning its in-progress row: it shows only while the session works.
    expect(out).not.toContain('Write plan')
    expect(text(html({ ...model, status: 'running' }))).toContain('Write plan')
    expect(markup).toContain('aria-label="View Image 1"')
    for (const text of ['Bash', 'missing.md', 'error']) expect(work(model)).toContain(text)
  })

  test('a compaction is a folded row, an interrupt a marker, no harness tags', () => {
    const turns = [
      { kind: 'user' as const, id: 'u', text: 'go', attachments: [] },
      { kind: 'interrupted' as const, id: 'i' },
      { kind: 'compact' as const, id: 'c', summary: 'Summary: fix it.' },
    ]
    const out = text(html({ ...initialSession, status: 'idle', turns }))
    expect(out).toContain('Interrupted')
    expect(out).toContain('Conversation compacted')
    expect(out).not.toContain('[Request interrupted')
    expect(out).not.toContain('system-reminder')
  })

  test('live permission stream: question, write, draft, result', async () => {
    const all = await lines('permission.jsonl')
    const asked = all.findIndex(l => l.includes('"can_use_tool"')) + 1
    const waiting = replay(all, asked)
    expect(html(waiting)).toContain('AskUserQuestion')
    const question = prompt(waiting.pending[0])
    expect(question).toContain('Should the file be named a.txt or b.txt?')
    expect(question).toContain('Write the file as b.txt containing hi')

    const writeAsked = all.findIndex(l => l.includes('"can_use_tool"') && l.includes('"Write"')) + 1
    const write = replay(all, writeAsked)
    const permission = prompt(write.pending[0])
    expect(permission).toContain('Allow Write to run this?')
    expect(permission).toContain('/Users/you/project/a.txt')
    expect(permission).toContain('Always allow edits')

    const streaming = html(replay(all, all.findLastIndex(l => l.includes('"text_delta"')) + 1))
    expect(streaming).toContain('Done.')
    expect(streaming).toContain('role="status"')

    const done = html(replay(all))
    expect(done).toContain('Done.')
    expect(done).toContain('Worked for')
    expect(done).not.toContain('role="status"')
  })

  test('sub-agent run', async () => {
    const model = replay(await lines('subagent.jsonl'))
    expect(text(html(model))).toContain('1 tool call · 1 agent')
    const out = work(model)
    for (const text of ['general-purpose', 'Read hello.txt contents', '1 tool use', 'I did not modify anything', 'Write'])
      expect(out).toContain(text)
    expect(out).not.toContain('Subagent hand-back')
    expect(out).not.toContain('agentId')
  })

  test('a todo list reads as its progress', () => {
    const todos = [{ content: 'One', status: 'completed' }, { content: 'Two', status: 'pending' }]
    const model: SessionModel = { ...initialSession, turns: [{ kind: 'tool', id: 't1', name: 'TodoWrite', input: { todos }, children: [], result: 'Todos have been modified successfully.' }] }
    expect(work(model)).toContain('1 of 2 tasks done')
  })

  test('api error and an odd tool', async () => {
    const model = replay(await lines('auth-error.jsonl'))
    expect(() => html(model)).not.toThrow()
    const odd: SessionModel = {
      ...initialSession,
      status: 'running',
      turns: [{ kind: 'tool', id: 't1', name: 'mcp__x__y', input: { deep: { a: 1 } }, children: [] }],
      todos: [{ content: 'Step one', status: 'in_progress' }],
      draft: '',
    }
    const out = text(html(odd))
    expect(work(odd)).toContain('x · y')
    expect(out).toContain('Working…')
    expect(out).toContain('Step one')
  })
})

describe('PendingPrompt', () => {
  const base = { requestId: 'r1', toolUseId: 't1' }

  test('permission answers', () => {
    const pending: Pending = {
      ...base,
      kind: 'permission',
      tool: 'Edit',
      input: { file_path: '/a.ts', old_string: 'a', new_string: 'b' },
      suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
    }
    expect(prompt(pending)).toContain('/a.ts')
    const always = sent(pending)
    always.props.onAnswer('always')
    expect(always.out).toMatchObject([
      { response: { request_id: 'r1', response: { behavior: 'allow', updatedPermissions: pending.suggestions } } },
      { request: { subtype: 'set_permission_mode', mode: 'acceptEdits' } },
    ])
    const once = sent(pending)
    once.props.onAnswer('once')
    expect(once.out).toEqual([{ type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { behavior: 'allow' } } }])
    const denied = sent(pending)
    denied.props.onAnswer('deny')
    expect(denied.out).toMatchObject([{ response: { response: { behavior: 'deny' } } }])
  })

  test('always allow adds the suggested rule', () => {
    const rule: PermissionUpdate = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' }
    const pending: Pending = { ...base, kind: 'permission', tool: 'Bash', input: { command: 'npm test' }, suggestions: [rule] }
    expect(prompt(pending)).toContain('Always allow Bash(npm test)')
    const always = sent(pending)
    always.props.onAnswer('always')
    expect(always.out).toEqual([{ type: 'control_response', response: { subtype: 'success', request_id: 'r1', response: { behavior: 'allow', updatedPermissions: [rule] } } }])
  })

  test('a command shows in full', () => {
    const pending: Pending = { ...base, kind: 'permission', tool: 'Bash', input: { command: 'echo start &&\n  rm -rf ./build' } }
    expect(prompt(pending)).toContain('rm -rf ./build')
  })

  test('plan', () => {
    const pending: Pending = { ...base, kind: 'plan', tool: 'ExitPlanMode', input: { plan: '## Steps\n\n- **one**' } }
    const out = prompt(pending)
    expect(out).toContain('Steps')
    expect(renderToStaticMarkup(<PendingPrompt pending={pending} respond={() => {}} />)).toContain('<strong>one</strong>')
    const keep = sent(pending)
    keep.props.onDecide('keep-planning', 'more tests')
    expect(keep.out).toMatchObject([{ response: { response: { behavior: 'deny', message: 'more tests' } } }])
    const auto = sent(pending)
    auto.props.onDecide('auto', '')
    expect(auto.out).toMatchObject([{ response: { response: { behavior: 'allow' } } }, { request: { mode: 'acceptEdits' } }])
  })

  test('several questions show one at a time', () => {
    const pending: Pending = {
      ...base,
      kind: 'question',
      tool: 'AskUserQuestion',
      input: {
        questions: [
          { question: 'First?', header: 'One', options: [{ label: 'A' }, { label: 'B' }] },
          { question: 'Second?', header: 'Two', options: [{ label: 'C' }], multiSelect: true },
        ],
      },
    }
    const out = prompt(pending)
    expect(out).toContain('First?')
    expect(out).toContain('One · 1/2')
    expect(out).not.toContain('Second?')
  })
})

test('prompt actions: what can rewind, edit or fork, as Claude Code resumes only after the last compaction', () => {
  const user = (id: string) => ({ kind: 'user' as const, id, text: id, attachments: [] })
  const text = (id: string) => ({ kind: 'text' as const, id, text: id })
  const items = [user('u1'), text('t1'), user('u2'), text('t2'), user('c'), { kind: 'compact' as const, id: 'b', summary: 's' }, user('u3'), text('t3')]
  const states = [...promptStates(items).values()]
  const before = 'Before the last compaction: Claude Code can’t resume there'
  expect(states).toEqual([
    { index: 0, first: true, edit: undefined, rewind: before, fork: before },
    { index: 1, first: false, edit: before, rewind: before, fork: before },
    // The compaction ends the /compact turn: it can be rewound to and forked from, not edited.
    { index: 2, first: false, edit: before, rewind: undefined, fork: undefined },
    { index: 3, first: false, edit: undefined, rewind: 'This is the latest turn', fork: undefined },
  ])
})

test('a user turn carries its actions and an id the outline scrolls to', () => {
  const model = { ...initialSession, status: 'idle' as const, turns: [{ kind: 'user' as const, id: 'u1', text: 'go', attachments: [] }, { kind: 'text' as const, id: 't', text: 'ok' }] }
  const actions = { blocked: 'Stop the reply first', onEdit: () => {}, onRewind: () => {}, onFork: () => {} }
  const markup = renderToStaticMarkup(<SessionTranscript model={model} actions={actions} />)
  expect(markup).toContain('id="prompt-u1"')
  for (const label of ['Edit, as a new chat', 'Rewind to here', 'Fork from here']) expect(markup).toContain(`aria-label="${label}"`)
  expect(markup).toContain('aria-disabled="true"')
  expect(html(model)).not.toContain('Rewind to here')
})
