// One session, as Claude Code's own ~/.claude/sessions/<pid>.json describes
// it, or in a cloud session as the claude-code-remote server's list_sessions
// does (no pid, no folder).
export type SessionRow = {
  id: string
  pid?: number
  name: string
  cwd: string
  status: string
  updatedAt: number
  // The desktop app's id for a session it started: what a switch link opens.
  hostSessionId?: string
  // A cloud session's page on claude.ai: what Open goes to.
  url?: string
  // What a blocked cloud session is waiting on, as that session put it.
  needs?: string
  // The id of the session that spawned this one: from the desktop app's file
  // for a session it started, otherwise from the process table. null: looked
  // up and found none; undefined: not known yet.
  parent?: string | null
  // The model this session runs on, from the desktop app's file or its transcript.
  model?: string
  // When this session's file was found gone: it is history now, status 'ended',
  // or 'closed' for one the desktop app started and can reopen.
  endedAt?: number
  // When the person last wrote in this session, from its transcript. Undefined
  // with usedTo set: the transcript holds no message of theirs.
  usedAt?: number
  // How many bytes of the transcript usedAt covers, so only what was added
  // since is read next time.
  usedTo?: number
}

// tree: sessions under the one that started them. recent: one flat list, the
// session the person last wrote in first.
export type View = 'tree' | 'recent'

declare module 'claude-code' {
  interface PluginState {
    sessions: {
      rows: SessionRow[]
      sessionId: string
      now: number
      error: string
      autoOpened: boolean
      cloud: boolean
      parents: Record<string, string | null>
      models: Record<string, string>
      // Session id to true for a row whose sessions under it are folded away.
      folded: Record<string, boolean>
      showEnded: boolean
      // '' until the stored pick is read.
      view: View | ''
    }
  }
}
