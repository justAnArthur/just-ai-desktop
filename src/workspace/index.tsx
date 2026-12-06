import { useCommand, useHost, useStore } from '@just-apps/app-kit'
import { AlertDialog, Button, Checkbox, DesktopShell, DropdownContent, DropdownMenu, DropdownTrigger, Input, MenuItem, Toast, toast } from '@justanarthur/modo-ui'
import type { Command, InboxAction, InboxItem, PaletteItem, Profile, Project, Session, SessionGroup } from '@justanarthur/modo-ui-ai'
import Composer from '@justanarthur/modo-ui-ai/blocks/conversation/composer'
import FailureState, { type FailureKind } from '@justanarthur/modo-ui-ai/blocks/conversation/failure-states'
import CommandPalette from '@justanarthur/modo-ui-ai/blocks/dialogs/command-palette'
import ShortcutsSheet from '@justanarthur/modo-ui-ai/blocks/dialogs/shortcuts-sheet'
import SessionSidebar from '@justanarthur/modo-ui-ai/blocks/sessions/session-sidebar'
import { useIcon } from '@justanarthur/modo-ui-ai/lib/icons'
import { duration } from '@justanarthur/modo-ui-ai/lib/pace'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { allow, deny, notInstalled, setModel, setPermissionMode } from '@just-apps/claude-code'
import { initialSession, type SessionModel, type UserItem } from '@just-apps/claude-code'
import type { Attached } from '../attachments'
import { plural } from '../panes'
import { ago, basename, type Entry, groupSessions, inboxOf, projectsOf, statusOf } from '../sessions'
import { type Exit, type Held, NEW, type Sessions, useSessions } from '../use-sessions'
import { noVisits, step, type Visits, visit } from '../visits'
import { useUpdate } from '../use-update'
import { attach, Skipped } from './attach'
import { NewSession, type Target } from './new-session'
import { NotInstalled } from './not-installed'
import { COMPOSER, commandsOf, DEFAULT_RUN, flagsOf, modelAlias, modelName, modeLabel, modeValue, type Run, runProps, SHORTCUTS } from './options'
import { ProfilesView } from './profiles-view'
import { PANE_TABS, type PaneTab, SessionPane } from './side-pane'
import { SignInDialog, type SignInTarget } from './sign-in'
import { useSame, useStable } from './stable'
import { type PromptActions, type PromptState, PendingPrompt, SessionTranscript } from './transcript-view'

/** The palette's row for forking the session shown. */
const FORK_CHAT: Command = { name: 'Fork chat', description: 'A copy of this conversation, as a new session', kind: 'command' }

/** Rows a sidebar group lists before its Show more. */
const GROUP_ROWS = 5

// The kit memoizes rows and groups, but the sidebar itself would still re-render with every stream line: re-render on changed data only.
const Sidebar = memo(SessionSidebar, (a, b) => JSON.stringify(a) === JSON.stringify(b))

/** Re-renders on each minute of the clock, so the sidebar's "5m" labels move on while nothing else happens. */
function useMinuteTick() {
  const [, setTick] = useState(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>
    const next = () => {
      timer = setTimeout(() => {
        setTick(t => t + 1)
        next()
      }, 60_000 - (Date.now() % 60_000))
    }
    next()
    return () => clearTimeout(timer)
  }, [])
}

const firstUserText = (model?: SessionModel) =>
  model?.turns.find(t => t.kind === 'user')?.text.split('\n')[0]?.slice(0, 80) || undefined

function failureOf(model: SessionModel): FailureKind {
  const error = model.error ?? ''
  if (/not logged in|authentication_failed/i.test(error)) return 'auth-expired'
  if (model.rateLimit?.status === 'rejected' || /rate.?limit|usage limit/i.test(error)) return 'rate-limited'
  return 'cli-crashed'
}

/**
 * The session's title as plain text, an input only while renaming: the title bar zooms the window on a double-click,
 * which must not start an edit.
 */
function SessionTitle({ title, renaming, onRename, onDone }: { title: string; renaming: boolean; onRename: (title: string) => void; onDone: () => void }) {
  // pl-2 is a compact field's text inset: renaming doesn't move the text.
  if (!renaming) return <span className="min-w-0 truncate pl-2 text-body weight-medium text-foreground">{title}</span>
  const finish = (value: string) => {
    const next = value.trim()
    if (next && next !== title) onRename(next)
    onDone()
  }
  return (
    <Input
      aria-label="Session title"
      defaultValue={title}
      size="compact"
      className="min-w-24 max-w-md"
      autoFocus
      onFocus={e => e.currentTarget.select()}
      onBlur={e => finish(e.currentTarget.value)}
      onKeyDown={e => {
        if (e.key === 'Enter') finish(e.currentTarget.value)
        if (e.key === 'Escape') onDone()
      }}
    />
  )
}

interface SessionComposerProps {
  cwd: string
  branch?: string
  profile: Profile
  commands: Command[]
  compacting?: boolean
  model: string
  effort: string
  mode: string
  context: number
  history: string[]
  busy: boolean
  /** The draft it opens with: an edited message's text. */
  defaultValue?: string
  actions: {
    onRunChange: (patch: Partial<Run>) => void
    onStop: () => void
    onSend: (text: string, files: File[]) => Promise<void>
    onCompact: () => void
    onProfileChange: (profileId: string) => void
  }
  /** Every profile, for continuing the session under another. */
  profiles: Profile[]
}

// Memoized: a stream line re-renders the session, which must not re-render the composer and its pickers with it.
const SessionComposer = memo(function SessionComposer({ cwd, branch, profile, profiles, model, effort, mode, busy, actions, ...props }: SessionComposerProps) {
  return (
    <Composer
      {...COMPOSER}
      {...props}
      {...runProps({ model, effort, mode }, actions.onRunChange)}
      projects={[{ label: basename(cwd), path: cwd }]}
      project={cwd}
      branches={branch ? [branch] : []}
      branch={branch}
      profiles={profiles}
      profile={profile.id}
      onProfileChange={actions.onProfileChange}
      status={busy ? 'streaming' : 'idle'}
      onStop={actions.onStop}
      onSend={actions.onSend}
      onCompact={actions.onCompact}
    />
  )
})

interface SessionMenuProps {
  canRename: boolean
  running: boolean
  /** Why the chat can't be forked now; unset when it can. Omitted, no Fork row. */
  fork?: { blocked?: string }
  actions: { onRename: () => void; onShortcuts: () => void; onKill: () => void; onFork: () => void }
}

// Memoized: the title bar's menu stays put while the session streams.
const SessionMenu = memo(function SessionMenu({ canRename, running, fork, actions }: SessionMenuProps) {
  const More = useIcon('more-horizontal')
  const Pencil = useIcon('pencil')
  const Fork = useIcon('git-fork')
  const Keyboard = useIcon('command')
  const Stop = useIcon('square')
  return (
    <DropdownMenu>
      <DropdownTrigger
        render={
          <Button variant="ghost" size="icon-compact" aria-label="Session options">
            <More />
          </Button>
        }
      />
      <DropdownContent align="end" sideOffset={4} className="w-60 min-w-0">
        {canRename && <MenuItem index={0} icon={Pencil} label="Rename" onSelect={actions.onRename} />}
        {fork && <MenuItem index={1} icon={Fork} label="Fork chat" disabled={Boolean(fork.blocked)} onSelect={actions.onFork} />}
        <MenuItem index={2} icon={Keyboard} label="Keyboard shortcuts" onSelect={actions.onShortcuts} />
        {running && <MenuItem index={3} icon={Stop} label="End the claude process" onSelect={actions.onKill} />}
      </DropdownContent>
    </DropdownMenu>
  )
})

/** Why a session's prompts can't be edited, rewound or forked now. */
const blockedOf = (busy: boolean) => (busy ? 'Stop the reply first' : undefined)

/** Forks the chat, all of it or up to a prompt's turn, and says so. */
function forkChat(sessions: Sessions, id: string, index?: number) {
  sessions
    .fork(id, index)
    .then(() => toast.success({ title: 'Forked', description: 'The copy opens here and starts with your next message; the original stays as it was.' }))
    .catch(error => toast.error({ title: 'Couldn’t fork the chat', description: String(error) }))
}

/** A message being edited in the composer. */
interface Editing {
  id: string
  /** The edited turn's item id. */
  item: string
  index: number
  first: boolean
  text: string
  /** Whether its files can come back to how they were when it was sent: unknown until the transcript is read. */
  files?: boolean
  restore: boolean
  /** Mounts the composer afresh with its text. */
  key: number
}

/** Rewinding to a prompt's turn, waiting on the confirm. */
interface Rewinding {
  id: string
  index: number
  later: number
  files?: boolean
  restore: boolean
}

/** What waits on the next message, over the composer: the edit, the rewind (with Undo) or the fork it starts. */
function HeldNotice({ edit, later, held, onEditChange, onUndo }: { edit?: Editing; later: number; held?: Held; onEditChange: (edit?: Editing) => void; onUndo: () => void }) {
  const row = 'flex min-h-7 items-center gap-3 text-caption text-muted-foreground'
  if (edit)
    return (
      <div className={row}>
        <span className="min-w-0 flex-1">
          {edit.first
            ? 'Editing your first message: it sends as a new chat, and this one stays.'
            : `Editing your message: sending drops it${later ? ` and the ${plural(later, 'turn')} after it` : ''}.${edit.files === false ? ' Files stay as they are.' : ''}`}
        </span>
        {edit.files && <Checkbox label="Also restore edited files (new ones stay)" checked={edit.restore} onCheckedChange={restore => onEditChange({ ...edit, restore })} />}
        <Button variant="ghost" size="compact" onClick={() => onEditChange(undefined)}>
          Cancel
        </Button>
      </div>
    )
  if (held?.kind === 'rewound')
    return (
      <div className={row}>
        <span className="min-w-0 flex-1">Rewound: your next message continues from here, and the turns after it leave the chat.</span>
        <Button variant="ghost" size="compact" onClick={onUndo}>
          Undo
        </Button>
      </div>
    )
  if (held?.kind === 'fork')
    return (
      <div className={row}>
        <span className="min-w-0 flex-1">A fork: it starts as a chat of its own with your next message; the original stays as it was.</span>
      </div>
    )
  return null
}

interface SessionViewProps {
  sessions: Sessions
  entry: Entry
  profile: Profile
  model: SessionModel
  exit?: Exit
  run: Run
  onRunChange: (patch: Partial<Run>) => void
  onSignIn: (profile: Profile, onSignedIn: () => void) => void
}

function SessionView({ sessions, entry, profile, model, exit, run, onRunChange, onSignIn }: SessionViewProps) {
  const { id } = entry
  const [skipped, setSkipped] = useState<string[]>([])
  const busy = sessions.running.includes(id) && (model.status === 'running' || model.status === 'waiting')
  const missing = model.status === 'failed' && notInstalled(model.error)
  const failure = model.status === 'failed' && !missing ? failureOf(model) : undefined
  // A turn that failed while its process lives on (an API error): the error itself, not a crash to restart.
  const turnError = failure === 'cli-crashed' && !exit && sessions.running.includes(id) ? model.error : undefined
  const kind = turnError ? undefined : failure
  const resetsAt = model.rateLimit?.resetsAt
  // "Not logged in": the profile's sign-in ended since it was read, so every picker should show it signed out.
  const refreshProfiles = sessions.profileState.refresh
  useEffect(() => {
    if (kind === 'auth-expired') refreshProfiles()
  }, [kind, refreshProfiles])
  const pending = model.pending[0]
  const stderr = (exit?.stderr || model.error || '').split('\n').filter(Boolean)
  const profileCommands = sessions.profileCommands[entry.profileId]
  const commands = useMemo(() => commandsOf(model.commands ?? profileCommands), [model.commands, profileCommands])
  const history = useSame(
    model.turns.flatMap(t => (t.kind === 'user' ? [t.text] : [])),
    (a, b) => a.length === b.length && a.every((text, i) => text === b[i]),
  )
  const actions = useStable({
    onRunChange,
    onStop: () => sessions.interrupt(id),
    onSend: async (text: string, files: File[]) => {
      const attachments = await attach(text, files, setSkipped)
      if (!attachments) return
      if (!edit) return sessions.send(id, text, flagsOf(run), attachments)
      setEditing(undefined)
      await sessions
        .edit(id, edit.index, text, flagsOf(run), attachments, edit.restore)
        .catch(error => toast.error({ title: 'Couldn’t send the edit', description: String(error) }))
    },
    onCompact: () => sessions.send(id, '/compact', flagsOf(run)),
    onProfileChange: (profileId: string) => {
      const next = sessions.profiles.find(p => p.id === profileId)
      if (!next || profileId === entry.profileId) return
      const move = () =>
        sessions
          .continueUnder(id, profileId)
          .then(() => toast.success({ title: `Continues under ${next.name}`, description: `The next message runs on ${next.name}; the copy under ${profile.name} stays as it was.` }))
          .catch(error =>
            toast.error({
              title: `Couldn’t move it to ${next.name}`,
              description: /its own later turns/.test(String(error))
                ? `${next.name}’s copy of this chat went on with turns of its own, so it isn’t overwritten.`
                : String(error),
            }),
          )
      if (sessions.profileState.signedOut.includes(profileId)) return onSignIn(next, () => void move())
      if (!sessions.profileState.signedIn.includes(profileId)) return void move()
      // Its sign-in was read at launch and may have expired since: a chat moved there would fail with "Not logged in".
      sessions.profileState
        .check(next.configDir)
        .then(status => {
          if (status.loggedIn) void move()
          else onSignIn(next, () => void move())
        })
        .catch(error => toast.error({ title: `Couldn’t check ${next.name}’s sign-in`, description: String(error) }))
    },
  })
  // Kept while unchanged: the composer is memoized, and a new list each render would re-render it with every line.
  const profiles = useSame(sessions.profiles, (a, b) => JSON.stringify(a) === JSON.stringify(b))

  const [editing, setEditing] = useState<Editing>()
  const edit = editing?.id === id ? editing : undefined
  const [rewinding, setRewinding] = useState<Rewinding>()
  const rewind = rewinding?.id === id ? rewinding : undefined
  const held = sessions.heldOf(id)
  const prompts = model.turns.filter(t => t.kind === 'user').length
  const blocked = blockedOf(busy)
  const promptHandlers = useStable({
    onEdit: (item: UserItem, state: PromptState) => {
      const next: Editing = { id, item: item.id, index: state.index, first: state.first, text: item.text, restore: false, key: Date.now() }
      setEditing(next)
      if (state.first) return
      sessions
        .canRestore(id, state.index, false)
        .then(files => setEditing(e => (e?.key === next.key ? { ...e, files } : e)))
        .catch(error => console.error('[sessions] checkpoints:', error))
    },
    onRewind: (state: PromptState) => {
      setRewinding({ id, index: state.index, later: prompts - state.index - 1, restore: false })
      sessions
        .canRestore(id, state.index, true)
        .then(files => setRewinding(r => (r?.id === id && r.index === state.index ? { ...r, files } : r)))
        .catch(error => console.error('[sessions] checkpoints:', error))
    },
    onFork: (state: PromptState) => forkChat(sessions, id, state.index),
  })
  const promptActions = useMemo<PromptActions>(() => ({ blocked, editing: edit?.item, ...promptHandlers }), [blocked, edit?.item, promptHandlers])

  // The edited text opens with the caret at its end, ready to change.
  const bottom = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!edit) return
    const frame = requestAnimationFrame(() => {
      const draft = bottom.current?.querySelector('textarea')
      draft?.focus()
      draft?.setSelectionRange(draft.value.length, draft.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [edit?.key])

  // Escape drops the edit, unless the composer or a menu over it takes the key.
  useEffect(() => {
    if (!edit) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"], [role="menu"]')) setEditing(undefined)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [edit?.key])

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {missing && <NotInstalled className="mx-auto max-w-lg" onCheck={() => sessions.dismiss(id)} />}
      {kind && (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-6 pt-3">
          <FailureState
            kind={kind}
            profile={profile}
            stderr={stderr}
            exitCode={exit ? (exit.code ?? 'signal') : undefined}
            resetsIn={resetsAt ? `in ${duration(Math.max(resetsAt * 1000 - Date.now(), 0) / 3_600_000)}` : undefined}
            alternatives={kind === 'rate-limited' ? sessions.profiles.filter(p => p.id !== entry.profileId && !sessions.profileState.signedOut.includes(p.id)) : undefined}
            onSwitchProfile={actions.onProfileChange}
            onRestart={() => sessions.restart(id)}
            onLogin={() => onSignIn(profile, () => sessions.dismiss(id))}
            onDismiss={() => sessions.dismiss(id)}
          />
        </div>
      )}
      <SessionTranscript
        key={id}
        model={model}
        actions={promptActions}
        footer={
          pending && (
            <>
              {model.pending.length > 1 && (
                <p className="m-0 text-caption text-muted-foreground">{plural(model.pending.length - 1, 'more prompt')} waiting after this one</p>
              )}
              <PendingPrompt key={pending.requestId} pending={pending} respond={line => sessions.respond(id, line)} />
            </>
          )
        }
      />
      <div ref={bottom} className="mx-auto flex w-full max-w-3xl flex-col gap-2 px-6 pb-4">
        <Skipped reasons={skipped} />
        {model.refused && <p className="m-0 text-caption text-destructive">Claude Code refused: {model.refused}</p>}
        {turnError && <p className="m-0 line-clamp-3 text-caption text-destructive">The turn failed: {turnError}</p>}
        <HeldNotice
          edit={edit}
          later={edit ? prompts - edit.index - 1 : 0}
          held={held}
          onEditChange={setEditing}
          onUndo={() => sessions.unrewind(id).catch(error => toast.error({ title: 'Couldn’t undo the rewind', description: String(error) }))}
        />
        <SessionComposer
          key={`${id}:${edit?.key ?? 0}`}
          defaultValue={edit?.text}
          cwd={entry.cwd}
          branch={entry.gitBranch}
          profile={profile}
          profiles={profiles}
          commands={commands}
          compacting={model.compacting}
          model={run.model}
          effort={run.effort}
          mode={run.mode}
          context={model.context?.window ? model.context.tokens / model.context.window : 0}
          history={history}
          busy={busy}
          actions={actions}
        />
      </div>
      <AlertDialog open={Boolean(rewind)} onOpenChange={open => !open && setRewinding(undefined)}>
        <AlertDialog.Content>
          <AlertDialog.Header>
            <AlertDialog.Title>Rewind to this turn?</AlertDialog.Title>
            <AlertDialog.Description>
              {`${rewind?.later === 1 ? 'The turn after it leaves' : `The ${rewind?.later} turns after it leave`} this chat, and your next message continues from here. Until you send it, Undo brings ${rewind?.later === 1 ? 'it' : 'them'} back${rewind?.restore ? ', but not the files' : ''}.`}
            </AlertDialog.Description>
          </AlertDialog.Header>
          {rewind?.files ? (
            <Checkbox
              label="Also put edited files back as they were after this turn; files created since stay"
              checked={rewind.restore}
              onCheckedChange={restore => setRewinding({ ...rewind, restore })}
            />
          ) : (
            <p className="m-0 text-caption text-muted-foreground">
              {rewind?.files === false ? 'Files stay as they are: Claude Code kept no checkpoint of them for this point.' : 'Looking for file checkpoints…'}
            </p>
          )}
          <AlertDialog.Footer>
            <AlertDialog.Cancel>Cancel</AlertDialog.Cancel>
            <AlertDialog.Action
              onClick={() => rewind && sessions.rewind(id, rewind.index, rewind.restore)}
              onError={error => toast.error({ title: 'Couldn’t rewind', description: String(error) })}
            >
              Rewind
            </AlertDialog.Action>
          </AlertDialog.Footer>
        </AlertDialog.Content>
      </AlertDialog>
    </div>
  )
}

export default function Workspace() {
  const host = useHost()
  const sessions = useSessions()
  useUpdate()
  const { profiles, entries, models, selected, select } = sessions
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [target, setTarget] = useState<Target>({})
  const [targetKey, setTargetKey] = useState(0)
  // Picks made in a session's composer, over what its process reports.
  const [runs, setRuns] = useState<Record<string, Partial<Run>>>({})
  const [renaming, setRenaming] = useState<string>()
  const [paneOpen, setPaneOpen] = useStore('workspace.pane.open', false)
  const [paneTab, setPaneTab] = useStore<PaneTab>('workspace.pane.tab', 'changes')
  // Taken off the project list by the user, by path: their sessions stay in the sidebar.
  const [hiddenProjects, setHiddenProjects] = useStore<string[]>('projects.hidden', [])
  const [view, setView] = useState<'sessions' | 'profiles'>('sessions')
  const [signIn, setSignIn] = useState<SignInTarget>()
  const Back = useIcon('arrow-left')
  useMinuteTick()
  const show = (id: string) => {
    setView('sessions')
    select(id)
  }
  // Profiles are the app's settings: ⌘, the menu's Settings… (`app://open-settings`), the sidebar's Settings row, the palette.
  const openProfiles = () => setView('profiles')
  useCommand({ id: 'session.new', title: 'New session', shortcut: 'Mod+N', run: () => show(NEW) })
  // Back and forward through the sessions shown, as a browser's history.
  const [visits, setVisits] = useState<Visits>(noVisits)
  useEffect(() => setVisits(v => visit(v, selected)), [selected])
  const go = (by: -1 | 1) => {
    const next = step(visits, by, id => id === NEW || entries.some(e => e.id === id))
    if (!next) return
    setVisits(next)
    show(next.ids[next.at])
  }
  useCommand({ id: 'session.back', title: 'Back', shortcut: 'Mod+[', run: () => go(-1) })
  useCommand({ id: 'session.forward', title: 'Forward', shortcut: 'Mod+]', run: () => go(1) })
  useCommand({ id: 'app.settings', title: 'Profiles', shortcut: 'Mod+,', run: openProfiles })
  useEffect(() => host.on('app://open-settings', openProfiles), [host])
  // Escape leaves Profiles as its back arrow does, unless a dialog or menu over it takes the key.
  useEffect(() => {
    if (view !== 'profiles') return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"], [role="menu"]')) setView('sessions')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [view])
  const signInTo = (profile: Profile, onSignedIn?: () => void) => setSignIn({ kind: 'sign-in', profile, onSignedIn })

  const now = Date.now()
  const entry = entries.find(e => e.id === selected)
  const profileOf = (e: Entry) => profiles.find(p => p.id === e.profileId)
  const titleOf = (e: Entry) => sessions.titles[e.id] ?? e.title ?? firstUserText(models[e.id]) ?? 'Untitled session'

  const all: Session[] = entries.map(e => {
    const model = models[e.id]
    const done = model?.todos.filter(t => t.status === 'completed').length ?? 0
    return {
      id: e.id,
      title: titleOf(e),
      status: statusOf(model, sessions.running.includes(e.id), sessions.unread.includes(e.id)),
      profile: e.profileId,
      updated: ago(e.updated, now),
      branch: e.gitBranch,
      project: basename(e.cwd),
      tasks: model?.todos.length ? { done, total: model.todos.length } : undefined,
    }
  })
  const cwds = new Map(entries.map(e => [e.id, e.cwd]))
  const cwdOf = (id: string) => cwds.get(id) ?? ''
  const grouped = groupSessions(all, cwdOf, sessions)
  const listed = projectsOf(entries, hiddenProjects)
  // A session folder the list leaves out (a scratch group's New session) stays pickable while it is the target.
  const kept = target.cwd && !listed.some(p => p.path === target.cwd) && entries.some(e => e.cwd === target.cwd) ? target.cwd : undefined
  const projects: Project[] = kept ? [{ label: basename(kept), path: kept }, ...listed] : listed
  const inbox = inboxOf(
    all.filter(s => s.status === 'waiting').map(s => ({ session: s, model: models[s.id], at: entries.find(e => e.id === s.id)?.updated ?? now })),
    now,
  )
  const profile = entry && profileOf(entry)
  const model = entry ? (models[entry.id] ?? initialSession) : undefined
  const running = entry && sessions.running.includes(entry.id)

  const newSession = (next: Target) => {
    setTarget(next)
    setTargetKey(k => k + 1)
    show(NEW)
  }

  const onPick = (item: PaletteItem) => {
    if (item.kind === 'session') show(item.id)
    if (item.kind === 'command' && item.name === FORK_CHAT.name && entry) forkChat(sessions, entry.id)
    if (item.kind === 'shortcuts') setShortcutsOpen(true)
    if (item.kind === 'profiles' || item.kind === 'settings') openProfiles()
    if (item.kind === 'new-session') newSession({ cwd: item.project, profileId: item.profile })
    if (item.kind === 'profile') newSession({ ...target, profileId: item.id })
    if (item.kind === 'pane' && PANE_TABS.includes(item.pane as PaneTab)) {
      setPaneTab(item.pane as PaneTab)
      setPaneOpen(true)
    }
  }

  const menu = useStable({
    onRename: () => entry && setRenaming(entry.id),
    onShortcuts: () => setShortcutsOpen(true),
    onKill: () => entry && sessions.kill(entry.id),
    onFork: () => entry && forkChat(sessions, entry.id),
  })
  const forkBlocked = entry && model ? blockedOf(Boolean(running) && (model.status === 'running' || model.status === 'waiting')) : undefined
  const canFork = Boolean(entry && model?.turns.some(t => t.kind === 'user'))

  const sidebar = useStable({
    onPinnedOrderChange: sessions.reorderPinned,
    onValueChange: (id: string) => id !== 'overview' && show(id),
    onPin: sessions.pin,
    onArchive: sessions.archive,
    onRename: (id: string) => {
      show(id)
      setRenaming(id)
    },
    onMarkUnread: sessions.markUnread,
    onNewSessionIn: (group: SessionGroup) => newSession({ ...target, cwd: group.path }),
    onInboxAction: (item: InboxItem, action: InboxAction) => {
      if (action === 'open') return show(item.sessionId)
      if (action === 'allow') return sessions.respond(item.sessionId, allow(item.id))
      if (action === 'deny') return sessions.respond(item.sessionId, deny(item.id, 'Denied by the user.'))
    },
    onSearch: () => setPaletteOpen(true),
    onOpenSettings: openProfiles,
  })

  const start = ({ run, ...options }: { cwd: string; profileId: string; text: string; attachments: Attached[]; run: Run }) => {
    // A new session in a removed folder puts it back on the list.
    if (hiddenProjects.includes(options.cwd)) setHiddenProjects(hiddenProjects.filter(p => p !== options.cwd))
    setTarget({ cwd: options.cwd, profileId: options.profileId })
    void sessions.start({ ...options, ...flagsOf(run) }).then(id => setRuns(all => ({ ...all, [id]: run })))
  }

  // A live process's mode is the one it reports: a switch it refused doesn't show as made.
  const runOf = (id: string, model: SessionModel): Run => {
    const run = { ...DEFAULT_RUN, model: modelName(model.model), mode: modeLabel(model.permissionMode), ...runs[id] }
    return sessions.running.includes(id) && model.permissionMode ? { ...run, mode: modeLabel(model.permissionMode) } : run
  }

  // A live process takes model and mode now; effort waits for its next start.
  const configure = (id: string, patch: Partial<Run>) => {
    const live = sessions.running.includes(id)
    const { mode: _, ...kept } = patch
    // The live mode lives in the model, from the process; a pick kept here would outlast it.
    setRuns(all => ({ ...all, [id]: { ...all[id], ...(live ? kept : patch) } }))
    if (!live) return
    if (patch.model) void sessions.respond(id, setModel(modelAlias(patch.model)))
    const mode = patch.mode && modeValue(patch.mode)
    if (mode) void sessions.respond(id, setPermissionMode(mode))
  }

  return (
    <>
    <DesktopShell
      titleBar="card"
      platform={host.kind === 'tauri' && host.os.platform === 'macos' ? 'mac' : 'linux'}
      leftLabel="Sessions sidebar"
      rightOpen={paneOpen && view === 'sessions'}
      onRightOpenChange={setPaneOpen}
      title={
        view === 'profiles' ? (
          <>
            <Button variant="ghost" size="icon-compact" aria-label="Back to sessions" onClick={() => setView('sessions')}>
              <Back />
            </Button>
            <span className="text-body weight-medium text-foreground">Profiles</span>
          </>
        ) : entry && profile && model ? (
          <>
            <SessionTitle
              key={entry.id}
              title={titleOf(entry)}
              renaming={renaming === entry.id}
              onRename={title => sessions.rename(entry.id, title)}
              onDone={() => setRenaming(undefined)}
            />
            <span className="hidden shrink-0 text-caption text-muted-foreground @2xl:inline">
              {profile.name} · {model.model ?? profile.defaultModel}
            </span>
          </>
        ) : (
          <span className="text-body weight-medium text-foreground">New session</span>
        )
      }
      trailing={
        <>
          <ShortcutsSheet groups={SHORTCUTS} open={shortcutsOpen} onOpenChange={setShortcutsOpen} />
          <SignInDialog target={signIn} profiles={sessions.profileState} onClose={() => setSignIn(undefined)} />
          <CommandPalette
            sessions={[...all.filter(s => !sessions.archived.includes(s.id)), ...grouped.archived]}
            projects={projects}
            profiles={profiles}
            commands={canFork && !forkBlocked ? [FORK_CHAT] : []}
            panes={PANE_TABS}
            settings={[]}
            searchTranscripts={false}
            profile={entry?.profileId ?? target.profileId ?? sessions.defaultId ?? undefined}
            project={entry?.cwd ?? target.cwd}
            onSelect={onPick}
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            trigger={null}
          />
          <SessionMenu canRename={Boolean(entry)} running={Boolean(running)} fork={canFork ? { blocked: forkBlocked } : undefined} actions={menu} />
        </>
      }
      left={
        <Sidebar
          {...grouped}
          groupLimit={GROUP_ROWS}
          {...sidebar}
          profiles={profiles}
          value={view === 'profiles' ? '' : entry ? entry.id : NEW}
          inbox={inbox}
        />
      }
      right={
        view === 'sessions' &&
        entry &&
        model && (
          <SessionPane
            cwd={entry.cwd}
            model={model}
            live={sessions.running.includes(entry.id)}
            open={paneOpen}
            tab={paneTab}
            onTabChange={setPaneTab}
            onClose={() => setPaneOpen(false)}
            onAsk={text => sessions.send(entry.id, text, flagsOf(runOf(entry.id, model)))}
            onInterrupt={() => sessions.interrupt(entry.id)}
          />
        )
      }
      main={
        view === 'profiles' ? (
          <ProfilesView
            profiles={profiles}
            state={sessions.profileState}
            onSignIn={profile => signInTo(profile)}
            onAdd={() => setSignIn({ kind: 'add' })}
          />
        ) : sessions.profileState.installed === false && !entry ? (
          <main className="flex min-h-0 flex-1 overflow-auto">
            <NotInstalled className="m-auto max-w-lg" onCheck={sessions.profileState.refresh} />
          </main>
        ) : entry && profile && model ? (
          <SessionView
            sessions={sessions}
            entry={entry}
            profile={profile}
            model={model}
            exit={sessions.exits[entry.id]}
            run={runOf(entry.id, model)}
            onRunChange={patch => configure(entry.id, patch)}
            onSignIn={signInTo}
          />
        ) : (
          <NewSession
            key={targetKey}
            projects={projects}
            profiles={profiles}
            commands={sessions.profileCommands}
            target={{ cwd: target.cwd, profileId: target.profileId ?? sessions.defaultId ?? undefined }}
            signedOut={sessions.profileState.signedOut}
            onSignIn={profile => signInTo(profile)}
            onAddProfile={() => setSignIn({ kind: 'add' })}
            onManageProfiles={openProfiles}
            onRemoveProject={path => {
              setHiddenProjects([...hiddenProjects, path])
              if (target.cwd === path) setTarget({ ...target, cwd: undefined })
            }}
            onTargetChange={setTarget}
            onStart={start}
          />
        )
      }
    />
    <Toast manager={toast} position="bottom-right" />
    </>
  )
}
