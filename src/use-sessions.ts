import { useHost, useStore } from '@just-apps/app-kit'
import { useEffect, useMemo, useRef, useState } from 'react'
import { interrupt as interruptLine, type Line, type PermissionMode, userMessage } from '@just-apps/claude-code'
import { canStop, type Commands, fromTranscript, initialSession, type Prompt, promptsOf, reduce, type SessionModel } from '@just-apps/claude-code'
import { parseUsage, SESSION_EXIT, SESSION_LINE, type SessionExit, type SessionLine } from '@just-apps/claude-code'
import type { Attached } from './attachments'
import { native } from './native/commands'
import { createNotifier, noticeOf } from './notify'
import { type Entry, limitsOf, mergeEntries, type Section, type Windows } from './sessions'
import { useProfiles } from './use-profiles'

/** The selection for a session not started yet. */
export const NEW = 'new'

export interface StartOptions {
  profileId: string
  cwd: string
  text: string
  attachments?: Attached[]
  model?: string
  mode?: PermissionMode
  effort?: string
}

/** A fork not started yet: it starts with its first message, as a copy of `from` up to `at` (all of it without). */
export interface Fork {
  from: string
  at?: string
  profileId: string
  configDir: string
  cwd: string
  gitBranch?: string
  title: string
  updated: number
}

/** What a session holds until its next message: a rewind (or an edit's) resume point, or the fork it starts as. */
export type Held = { kind: 'rewound' } | { kind: 'fork'; from: string }

export interface Exit {
  code: number | null
  stderr: string
}

function parse(line: string) {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

type Flags = Pick<StartOptions, 'model' | 'mode' | 'effort'>

const flags = ({ model, mode, effort }: Flags) => [
  ...(model ? ['--model', model] : []),
  ...(mode ? ['--permission-mode', mode] : []),
  ...(effort ? ['--effort', effort] : []),
  // Lets the composer switch a live session to bypass; it starts in `mode` all the same.
  '--allow-dangerously-skip-permissions',
]

/** The user turn a line just added, with each image's thumbnail over the full-size data the line carried. */
function withPreviews(model: SessionModel, attachments: Attached[]) {
  const previews = attachments.filter(a => a.kind === 'image').map(a => a.preview)
  const last = model.turns.at(-1)
  if (!previews.some(Boolean) || last?.kind !== 'user') return model
  let image = 0
  const shown = last.attachments.map(a => (a.kind === 'image' ? { ...a, src: previews[image++] ?? a.src } : a))
  return { ...model, turns: [...model.turns.slice(0, -1), { ...last, attachments: shown }] }
}

const without = (ids: string[], id: string) => ids.filter(i => i !== id)

const omit = <T>(all: Record<string, T>, id: string) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id))

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** How long a profile's listing waits for more turns to end before it re-reads its transcripts. */
const RELIST_DELAY = 1000

/** A live process this long without a turn is stopped; the next message resumes it. */
const IDLE_STOP = 10 * 60_000

/** How soon after the last refresh a focus refreshes the session lists again: switching windows often re-reads nothing. */
const FOCUS_STALE = 30_000

/** How soon after the last read a focus re-reads every profile's sign-in: one can expire, or be signed out elsewhere. */
const AUTH_STALE = 5 * 60_000

/** How many recently viewed sessions keep their transcript in memory; a running or waiting one always does. */
const KEEP_MODELS = 3

/** Calls `f` on focus at most every `stale` ms. */
function onFocusEvery(host: { window: { onFocusChange(f: (focused: boolean) => void): () => void } }, stale: number, f: () => void) {
  let last = Date.now()
  return host.window.onFocusChange(focused => {
    if (!focused || Date.now() - last < stale) return
    last = Date.now()
    f()
  })
}

export function useSessions() {
  const host = useHost()
  const call = useMemo(() => native(host), [host])
  const profileState = useProfiles()
  const { profiles, defaultId, loading, signedIn } = profileState
  // Per profile: one re-reads its sessions without touching the others' lists.
  const [lists, setLists] = useState<Record<string, Entry[]>>({})
  const [started, setStarted] = useState<Entry[]>([])
  const [models, setModels] = useState<Record<string, SessionModel>>({})
  const [running, setRunning] = useState<string[]>([])
  const [exits, setExits] = useState<Record<string, Exit>>({})
  const [usage, setUsage] = useState<Record<string, Windows>>({})
  const [titles, setTitles] = useStore<Record<string, string>>('sessions.titles', {})
  const [pinned, setPinned] = useStore<string[]>('sessions.pinned', [])
  const [storedArchived, setArchived] = useStore<string[]>('sessions.archived', [])
  // Archived in the Claude desktop app shows archived here too, unless the user took it out here (`restored`) or pinned it.
  const [desktopArchived, setDesktopArchived] = useState<string[]>([])
  const [restored, setRestored] = useStore<string[]>('sessions.restored', [])
  const [sections] = useStore<Section[]>('sessions.sections', [])
  const [unread, setUnread] = useStore<string[]>('sessions.unread', [])
  const [selected, setSelected] = useStore<string>('sessions.selected', NEW)
  // Where a session's next start resumes (`--resume-session-at`), after a rewind or an edit: until then its transcript
  // still holds the turns that resume drops.
  const [rewound, setRewound] = useStore<Record<string, string>>('sessions.rewound', {})
  const [forks, setForks] = useStore<Record<string, Fork>>('sessions.forks', {})
  // Their synchronous twins: a send right after a rewind must see it before React re-renders.
  const held = useRef({ rewound, forks })
  held.current = { rewound, forks }
  // Forks started since launch: their first turn's end writes the title into their transcript.
  const untitled = useRef(new Set<string>())
  // Per profile, the last `system/init`'s commands: a new session lists them before its own init.
  const [profileCommands, setProfileCommands] = useStore<Record<string, Commands>>('sessions.commands', {})
  // Synchronous twins of `running`: a second start must see the first before React re-renders.
  const live = useRef(new Set<string>())
  const killed = useRef(new Set<string>())
  const listing = useRef(new Map<string, { timer?: ReturnType<typeof setTimeout>; seq: number }>())
  const idleTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const focused = useRef(typeof document === 'undefined' || document.hasFocus())
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const titleRef = useRef<(id: string) => string>(() => '')
  const [notifier] = useState(() =>
    createNotifier({
      wanted: id => !focused.current || id !== selectedRef.current,
      send: (id, body) => void host.notifications.send({ title: titleRef.current(id), body }).catch(error => console.error('[sessions] notify:', error)),
    }),
  )

  const archived = useMemo(
    () => [...new Set([...storedArchived, ...desktopArchived.filter(id => !restored.includes(id) && !pinned.includes(id))])],
    [storedArchived, desktopArchived, restored, pinned],
  )

  const profileKey = profiles.map(p => `${p.id}=${p.configDir}`).join()
  const past = useMemo(() => mergeEntries(profiles.map(p => lists[p.id] ?? [])), [lists, profileKey])
  const forkEntries = useMemo(
    () => Object.entries(forks).map(([id, f]): Entry => ({ id, profileId: f.profileId, configDir: f.configDir, cwd: f.cwd, gitBranch: f.gitBranch, title: f.title, updated: f.updated })),
    [forks],
  )
  const entries = useMemo(() => mergeEntries([started, forkEntries, past]), [started, forkEntries, past])
  const entryOf = (id: string) => entries.find(e => e.id === id)

  const update = (id: string, f: (model: SessionModel) => SessionModel) =>
    setModels(all => ({ ...all, [id]: f(all[id] ?? initialSession) }))

  const setLive = (id: string, on: boolean) => {
    if (on) live.current.add(id)
    else live.current.delete(id)
    setRunning([...live.current])
  }

  /** Re-lists these profiles after `delay`, one call each however often asked; a stale answer is dropped, an unchanged one kept. */
  function relist(targets: { id: string; configDir: string }[], delay = 0) {
    for (const { id, configDir } of targets) {
      const state = listing.current.get(id) ?? { seq: 0 }
      listing.current.set(id, state)
      clearTimeout(state.timer)
      state.timer = setTimeout(() => {
        const seq = ++state.seq
        call('list_sessions', { configDir })
          .then(list => {
            if (seq !== state.seq) return
            const next = list.map((s): Entry => ({ ...s, profileId: id, configDir }))
            setLists(all => (JSON.stringify(all[id]) === JSON.stringify(next) ? all : { ...all, [id]: next }))
          })
          .catch(error => console.error(`[sessions] list of ${configDir}:`, error))
      }, delay)
    }
  }

  useEffect(() => {
    if (!loading) relist(profiles)
  }, [call, loading, profileKey])

  useEffect(() => {
    let current = true
    Promise.all(profiles.map(p => host.store.get<Windows>(`usage.${p.id}`).then(w => (w ? [[p.id, w] as const] : [])))).then(
      // Under any fresher reading that came in first.
      pairs => current && setUsage(all => ({ ...Object.fromEntries(pairs.flat()), ...all })),
    )
    return () => {
      current = false
    }
  }, [host, profileKey])

  // A signed-in profile's limits from `/usage` when there is no current reading: after a sign-in, or a launch whose
  // stored windows have all reset. Not on a schedule: `/usage` also scans every local transcript (seconds of CPU,
  // half a GB), and a session's own `rate_limit_event` keeps the reading current for free. One profile at a time.
  const usageRead = useRef(new Set<string>())
  const signedInKey = profiles.filter(p => signedIn.includes(p.id)).map(p => `${p.id}=${p.configDir}`).join()
  useEffect(() => {
    const targets = profiles.filter(p => signedIn.includes(p.id) && p.provider === 'anthropic' && !usageRead.current.has(p.id))
    let live = true
    void (async () => {
      for (const { id, configDir } of targets) {
        const stored = await host.store.get<Windows>(`usage.${id}`)
        if (!live) return
        if (stored && limitsOf(stored).length > 0) continue
        usageRead.current.add(id)
        try {
          const windows = parseUsage(await call('auth_usage', { configDir }))
          if (Object.keys(windows).length === 0) continue
          setUsage(all => ({ ...all, [id]: windows }))
          void host.store.set(`usage.${id}`, windows)
        } catch (error) {
          console.error(`[sessions] usage of ${configDir}:`, error)
        }
      }
    })()
    return () => {
      live = false
    }
  }, [call, host, signedInKey])

  useEffect(() => {
    const read = () =>
      call('desktop_archived_sessions')
        .then(ids => setDesktopArchived(old => (old.length === ids.length && old.every((id, i) => id === ids[i]) ? old : ids)))
        .catch(error => console.error('[sessions] desktop archive:', error))
    read()
    return onFocusEvery(host, FOCUS_STALE, read)
  }, [call, host])

  useEffect(() => {
    call('session_running').then(ids => {
      for (const id of ids) live.current.add(id)
      setRunning([...live.current])
    })
  }, [call])

  useEffect(() => {
    if (!loading) return onFocusEvery(host, FOCUS_STALE, () => relist(profiles))
  }, [host, loading, profileKey])

  const refreshProfiles = profileState.refresh
  useEffect(() => onFocusEvery(host, AUTH_STALE, refreshProfiles), [host, refreshProfiles])

  useEffect(
    () =>
      host.window.onFocusChange(on => {
        focused.current = on
      }),
    [host],
  )

  // Stops each live process that has idled IDLE_STOP; any new turn or prompt clears its timer.
  useEffect(() => {
    const timers = idleTimers.current
    for (const [id, timer] of timers) {
      const model = models[id]
      if (running.includes(id) && model && canStop(model)) continue
      clearTimeout(timer)
      timers.delete(id)
    }
    for (const id of running) {
      const model = models[id]
      if (timers.has(id) || !model || !canStop(model)) continue
      timers.set(
        id,
        setTimeout(() => {
          timers.delete(id)
          void kill(id).catch(error => console.error(`[sessions] idle stop of ${id}:`, error))
        }, IDLE_STOP),
      )
    }
  }, [models, running])

  useEffect(() => () => idleTimers.current.forEach(clearTimeout), [])

  // A transcript can hold megabytes: keep only those shown, running or failed, and read the others again when shown.
  useEffect(() => {
    setModels(all => {
      const kept = Object.entries(all).filter(([id, model]) => id === selected || live.current.has(id) || model.status === 'failed')
      return kept.length === Object.keys(all).length ? all : Object.fromEntries(kept)
    })
  }, [selected, running])

  /** A session's transcript as it reads now: a fork not started yet reads its source's. */
  function linesOf(id: string) {
    const fork = held.current.forks[id]
    const configDir = fork?.configDir ?? entryOf(id)?.configDir
    if (!configDir) return Promise.reject(new Error(`no session ${id}`))
    return call('read_transcript', { configDir, sessionId: fork?.from ?? id })
  }

  /** Where the session's conversation ends until its next message: a held rewind's or a fork's point. */
  const leafOf = (id: string) => (held.current.forks[id] ? held.current.forks[id].at : held.current.rewound[id])

  const entry = entryOf(selected)
  useEffect(() => {
    if (!entry || models[selected]) return
    let current = true
    linesOf(selected)
      .then(lines => {
        if (!current) return
        const model = fromTranscript(lines, leafOf(selected))
        setModels(all => (all[selected] ? all : { ...all, [selected]: model }))
      })
      .catch(error => console.error(`[sessions] transcript of ${selected}:`, error))
    return () => {
      current = false
    }
  }, [call, selected, entry?.configDir])

  // A long transcript is megabytes once parsed: keep the last few viewed, and every live or waiting one; reopening reads it again.
  const recent = useRef<string[]>([])
  useEffect(() => {
    recent.current = [selected, ...recent.current.filter(id => id !== selected)].slice(0, KEEP_MODELS)
    setModels(all => {
      const keep = Object.keys(all).filter(id => recent.current.includes(id) || live.current.has(id) || all[id].pending.length > 0)
      return keep.length === Object.keys(all).length ? all : Object.fromEntries(keep.map(id => [id, all[id]]))
    })
  }, [selected])

  titleRef.current = id =>
    titles[id] ?? entryOf(id)?.title ?? models[id]?.turns.find(t => t.kind === 'user')?.text.split('\n')[0]?.slice(0, 80) ?? 'Untitled session'

  // The native events are subscribed once; they read this render's state through the ref.
  const on = useRef({ line: (_: SessionLine) => {}, exit: (_: SessionExit) => {} })
  on.current = {
    line({ key, line }) {
      update(key, model => reduce(model, line))
      const message = parse(line) as Line | undefined
      const notice = message && noticeOf(message)
      if (notice) notifier.push(key, notice)
      if (message?.type === 'system' && message.subtype === 'init') {
        const profileId = entryOf(key)?.profileId
        const commands: Commands = { slash: message.slash_commands ?? [], skills: message.skills ?? [] }
        if (profileId && JSON.stringify(profileCommands[profileId]) !== JSON.stringify(commands))
          setProfileCommands({ ...profileCommands, [profileId]: commands })
      }
      if (message?.type === 'rate_limit_event') {
        const windows = message.rate_limit_info?.unifiedWindows
        const profileId = entryOf(key)?.profileId
        if (!windows || !profileId) return
        setUsage(all => ({ ...all, [profileId]: windows }))
        void host.store.set(`usage.${profileId}`, windows)
      }
      if (message?.type === 'result') {
        const entry = entryOf(key)
        const title = titles[key]
        if (entry && title && untitled.current.delete(key))
          call('set_session_title', { configDir: entry.configDir, sessionId: key, title }).catch(error => console.error(`[sessions] title of ${key}:`, error))
        const profile = entry && profiles.find(p => p.id === entry.profileId)
        if (profile) relist([profile], RELIST_DELAY)
        if (key !== selected && !unread.includes(key)) setUnread([...unread, key])
      }
    },
    exit({ key, code, stderr }) {
      setLive(key, false)
      const failed = !killed.current.delete(key) && code !== 0
      if (failed) setExits(all => ({ ...all, [key]: { code, stderr } }))
      update(key, model => ({
        ...model,
        pending: [],
        draft: '',
        compacting: false,
        // A stop we asked for keeps a failed turn's banner but adds none.
        status: failed || model.status === 'failed' ? 'failed' : 'idle',
        error: failed ? (model.error ?? (stderr.trim().split('\n').pop() || `claude exited (${code ?? 'killed'})`)) : model.error,
      }))
    },
  }

  useEffect(() => {
    const offLine = host.on(SESSION_LINE, payload => on.current.line(payload as SessionLine))
    const offExit = host.on(SESSION_EXIT, payload => on.current.exit(payload as SessionExit))
    return () => {
      offLine()
      offExit()
    }
  }, [host])

  const fail = (id: string, error: unknown) => update(id, model => ({ ...model, status: 'failed', error: String(error) }))

  async function spawn(target: Entry, args: string[], options: Flags) {
    if (live.current.has(target.id)) return
    setLive(target.id, true)
    setExits(({ [target.id]: _, ...rest }) => rest)
    // The mode it starts in, until its `system/init` says so.
    if (options.mode) update(target.id, model => ({ ...model, permissionMode: options.mode }))
    try {
      await call('session_start', { key: target.id, configDir: target.configDir, cwd: target.cwd, args: [...args, ...flags(options)] })
    } catch (error) {
      setLive(target.id, false)
      throw error
    }
  }

  async function write(id: string, line: string, attachments: Attached[] = []) {
    update(id, model => withPreviews(reduce(model, line), attachments))
    await call('session_write', { key: id, line })
  }

  const select = (id: string) => {
    setSelected(id)
    if (unread.includes(id)) setUnread(without(unread, id))
  }

  async function start({ profileId, cwd, text, attachments, ...options }: StartOptions) {
    const profile = profiles.find(p => p.id === profileId)
    if (!profile) throw new Error(`no profile ${profileId}`)
    const id = crypto.randomUUID()
    const target: Entry = { id, profileId, configDir: profile.configDir, cwd, updated: Date.now(), title: text.split('\n')[0]?.slice(0, 80) }
    setStarted(all => [...all, target])
    setModels(all => ({ ...all, [id]: initialSession }))
    select(id)
    try {
      await spawn(target, ['--session-id', id], options)
      await write(id, userMessage(text, attachments), attachments)
    } catch (error) {
      fail(id, error)
    }
    return id
  }

  function setRewoundOf(id: string, at?: string) {
    const next = at ? { ...held.current.rewound, [id]: at } : omit(held.current.rewound, id)
    held.current = { ...held.current, rewound: next }
    setRewound(next)
  }

  function setFork(id: string, fork?: Fork) {
    const next = fork ? { ...held.current.forks, [id]: fork } : omit(held.current.forks, id)
    held.current = { ...held.current, forks: next }
    setForks(next)
  }

  /**
   * Starts the session's process with `--resume` unless it runs already: at its held point (dropping the turns after it),
   * and a fork as a new session id copying its source (`--fork-session`).
   */
  async function resume(id: string, options: Flags = {}) {
    const target = entryOf(id)
    if (!target) throw new Error(`no session ${id}`)
    if (live.current.has(id)) return
    const fork = held.current.forks[id]
    const at = leafOf(id)
    const from = fork ? ['--resume', fork.from, '--fork-session', '--session-id', id] : ['--resume', id]
    await spawn(target, [...from, ...(at ? ['--resume-session-at', at] : [])], options)
    if (fork) {
      // Listed from now on as any session started here, until its transcript lists it.
      setStarted(all => [...all.filter(e => e.id !== id), { ...target, updated: Date.now() }])
      untitled.current.add(id)
      setFork(id)
    } else if (at) setRewoundOf(id)
  }

  /** `options` apply only when this starts the process. */
  async function send(id: string, text: string, options: Flags = {}, attachments: Attached[] = []) {
    try {
      await resume(id, options)
      await write(id, userMessage(text, attachments), attachments)
    } catch (error) {
      fail(id, error)
    }
  }

  function respond(id: string, line: string) {
    notifier.answered(id)
    return write(id, line).catch(error => fail(id, error))
  }

  const interrupt = (id: string) => call('session_write', { key: id, line: interruptLine() }).catch(error => fail(id, error))

  async function kill(id: string) {
    if (!live.current.has(id)) return
    killed.current.add(id)
    await call('session_kill', { key: id })
  }

  /** Ends a live process and waits for its exit: the next turn starts from the transcript. */
  async function settle(id: string) {
    if (!live.current.has(id)) return
    await kill(id)
    for (let waited = 0; live.current.has(id) && waited < 5000; waited += 100) await sleep(100)
  }

  /**
   * The session's prompts as its transcript reads now, all of its active branch (a held rewind's dropped turns too:
   * their files can still come back). Read again each time: a live session's turns carry no uuids until then.
   */
  async function promptsNow(id: string) {
    const lines = await linesOf(id)
    return { lines, prompts: promptsOf(lines) }
  }

  /** The prompt shown at `index` among the session's user turns. */
  function promptAt(prompts: Prompt[], index: number) {
    const prompt = prompts[index]
    if (!prompt) throw new Error('That message is no longer in the transcript.')
    return prompt
  }

  // Read now, not in the updater: a send right after clears the held point before React applies it.
  function show(id: string, lines: string[]) {
    const model = fromTranscript(lines, leafOf(id))
    setModels(all => ({ ...all, [id]: model }))
  }

  /** Brings the files back to how they were when `prompt` was sent (`--rewind-files`). */
  async function restoreFiles(id: string, prompt?: Prompt) {
    const target = entryOf(id)
    if (!target || !prompt?.checkpoint) throw new Error('Claude Code kept no file checkpoint for that point.')
    return call('session_rewind_files', { configDir: target.configDir, cwd: target.cwd, sessionId: held.current.forks[id]?.from ?? id, messageId: prompt.id })
  }

  /** Whether the files can come back to how they were after the turn of the prompt at `index` (`after`), or before it. */
  async function canRestore(id: string, index: number, after: boolean) {
    const { prompts } = await promptsNow(id)
    return Boolean(prompts[after ? index + 1 : index]?.checkpoint)
  }

  /**
   * Drops the turns after the prompt at `index`: the next message continues from the end of its turn. A live process
   * stops first. With `files`, the files go back to how they were then; the conversation's rewind waits for the next
   * message (until then `unrewind` takes it back), the files' does not.
   */
  async function rewind(id: string, index: number, files = false) {
    const { lines, prompts } = await promptsNow(id)
    const { end } = promptAt(prompts, index)
    if (!end) throw new Error('Claude Code resumes only after the last compaction.')
    await settle(id)
    if (files) await restoreFiles(id, prompts[index + 1])
    if (held.current.forks[id]) setFork(id, { ...held.current.forks[id], at: end })
    else setRewoundOf(id, end)
    show(id, lines)
  }

  async function unrewind(id: string) {
    setRewoundOf(id)
    show(id, await linesOf(id))
  }

  /**
   * Sends `text` in place of the prompt at `index`: the conversation resumes before it, so it and the turns after it
   * drop. The first prompt has nothing before it: the new text starts a new session, and this one stays.
   * Resolves to the session the message went to.
   */
  async function edit(id: string, index: number, text: string, options: Flags = {}, attachments: Attached[] = [], files = false) {
    const target = entryOf(id)
    if (!target) throw new Error(`no session ${id}`)
    const { lines, prompts } = await promptsNow(id)
    const prompt = promptAt(prompts, index)
    if (prompt.first) return start({ profileId: target.profileId, cwd: target.cwd, text, attachments, ...options })
    if (!prompt.before) throw new Error('Claude Code resumes only after the last compaction.')
    await settle(id)
    if (files) await restoreFiles(id, prompt)
    if (held.current.forks[id]) setFork(id, { ...held.current.forks[id], at: prompt.before })
    else setRewoundOf(id, prompt.before)
    show(id, lines)
    await send(id, text, options, attachments)
    return id
  }

  /**
   * A new session (same profile and folder) holding this one's conversation up to the end of the prompt at `index`'s
   * turn, or all of it. It shows now and starts with its first message; the original stays as it is.
   */
  async function fork(id: string, index?: number) {
    const target = entryOf(id)
    if (!target) throw new Error(`no session ${id}`)
    const { lines, prompts } = await promptsNow(id)
    const at = index === undefined ? leafOf(id) : promptAt(prompts, index).end
    if (index !== undefined && !at) throw new Error('Claude Code resumes only after the last compaction.')
    const forkId = crypto.randomUUID()
    const title = `${titleRef.current(id)} (fork)`
    const from = held.current.forks[id]?.from ?? id
    setFork(forkId, { from, at, profileId: target.profileId, configDir: target.configDir, cwd: target.cwd, gitBranch: target.gitBranch, title, updated: Date.now() })
    setTitles({ ...titles, [forkId]: title })
    setModels(all => ({ ...all, [forkId]: fromTranscript(lines, at) }))
    select(forkId)
    return forkId
  }

  const heldOf = (id: string): Held | undefined => {
    const fork = forks[id]
    if (fork) return { kind: 'fork', from: fork.from }
    if (rewound[id]) return { kind: 'rewound' }
  }

  /**
   * Carries a session on under another profile: its transcript is copied into that profile's config dir (the original
   * stays), and the next turn resumes there, on that account and its limits. A running process stops first.
   */
  async function continueUnder(id: string, profileId: string) {
    const entry = entryOf(id)
    const profile = profiles.find(p => p.id === profileId)
    if (!entry || !profile || entry.profileId === profileId) return
    const fork = held.current.forks[id]
    if (fork) {
      // Not started yet: its source goes along, and it starts there.
      await call('copy_session', { fromConfigDir: fork.configDir, toConfigDir: profile.configDir, sessionId: fork.from })
      setFork(id, { ...fork, profileId, configDir: profile.configDir })
      return relist([profile], RELIST_DELAY)
    }
    await settle(id)
    await call('copy_session', { fromConfigDir: entry.configDir, toConfigDir: profile.configDir, sessionId: id })
    // Ahead of the listings: the copy is this session from now on.
    setStarted(all => [...all.filter(e => e.id !== id), { ...entry, profileId, configDir: profile.configDir, updated: Date.now() }])
    relist([profile, ...profiles.filter(p => p.id === entry.profileId)], RELIST_DELAY)
  }

  const dismiss = (id: string) => update(id, model => ({ ...model, status: 'idle', error: undefined }))

  async function restart(id: string) {
    dismiss(id)
    await resume(id).catch(error => fail(id, error))
  }

  const setIn = (ids: string[], id: string, on: boolean) => (on ? [...without(ids, id), id] : without(ids, id))

  // Pinned and archived exclude each other: a session shows in one list.
  function pin(id: string, on: boolean) {
    setPinned(setIn(pinned, id, on))
    if (on && archived.includes(id)) archive(id, false)
  }

  function archive(id: string, on: boolean) {
    setArchived(setIn(storedArchived, id, on))
    if (on) {
      if (restored.includes(id)) setRestored(without(restored, id))
      if (pinned.includes(id)) setPinned(without(pinned, id))
    } else if (desktopArchived.includes(id) && !restored.includes(id)) setRestored([...restored, id])
  }

  // The stored title shows at once; the transcript's `custom-title` carries it to the CLI and the next listing.
  function rename(id: string, title: string) {
    setTitles({ ...titles, [id]: title })
    const entry = entryOf(id)
    if (entry)
      call('set_session_title', { configDir: entry.configDir, sessionId: id, title }).catch(error =>
        console.error(`[sessions] title of ${id}:`, error),
      )
  }

  // The limits' "resets in" moves on with the minute, as the sidebar's labels do.
  const minute = Math.floor(Date.now() / 60_000)
  const shownProfiles = useMemo(
    () =>
      profiles.map(p => ({
        ...p,
        limits: limitsOf(usage[p.id]),
        running: running.filter(id => entries.find(e => e.id === id)?.profileId === p.id).length,
      })),
    [profiles, usage, running, entries, minute],
  )

  return {
    profileState,
    profiles: shownProfiles,
    defaultId,
    loading,
    entries,
    models,
    running,
    exits,
    titles,
    pinned,
    archived,
    sections,
    unread,
    selected,
    profileCommands,
    select,
    start,
    send,
    respond,
    interrupt,
    kill,
    continueUnder,
    rewind,
    unrewind,
    edit,
    fork,
    canRestore,
    heldOf,
    restart,
    dismiss,
    rename,
    pin,
    archive,
    markUnread: (id: string) => {
      if (!unread.includes(id)) setUnread([...unread, id])
    },
    reorderPinned: setPinned,
    refresh: () => relist(profiles),
  }
}

export type Sessions = ReturnType<typeof useSessions>
