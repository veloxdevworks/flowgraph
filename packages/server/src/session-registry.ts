import type { ServerEvent, RunStatus, ThreadOwner } from "./types.js";

export type EventListener = (event: ServerEvent) => void;
export type GlobalEventListener = (threadId: string, event: ServerEvent) => void;

export interface ActiveSession {
  threadId: string;
  runId: string;
  status: RunStatus;
  graphName: string;
  label?: string;
  startedAt: string;
  yaml: string;
  abort: AbortController;
  pause: AbortController;
  /** Buffer for SSE replay (Last-Event-ID / seq). Empty while `onDisk`; read it with {@link SessionRegistry.eventsOf}. */
  events: ServerEvent[];
  /**
   * The run finished and nobody is watching, so `events` and `yaml` were
   * dropped from memory; the journal and the graph store have them.
   */
  onDisk?: boolean;
  /** An event could not be written to the journal: `events` is the only full copy and stays in memory. */
  journalIncomplete?: boolean;
  listeners: Set<EventListener>;
  /** Highest seq given to an event of this thread, -1 before the first one. */
  lastSeq: number;
  dryRun?: boolean;
  /** Principal that started the session (multi-user servers). */
  owner?: ThreadOwner;
}

export class SessionRegistry {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly maxEvents: number;
  private readonly globalListeners = new Set<GlobalEventListener>();
  private readonly statusListeners = new Set<(threadId: string, status: RunStatus) => void>();
  private readonly onPersist: ((threadId: string, event: ServerEvent) => boolean | void) | undefined;
  private readonly loadJournal: ((threadId: string) => ServerEvent[]) | undefined;

  constructor(
    maxEvents = 5000,
    opts: {
      /** Write one event to the journal. `false` (or a throw) means it was not written. */
      onPersist?: (threadId: string, event: ServerEvent) => boolean | void;
      loadJournal?: (threadId: string) => ServerEvent[];
    } = {},
  ) {
    this.maxEvents = maxEvents;
    this.onPersist = opts.onPersist;
    this.loadJournal = opts.loadJournal;
  }

  get(threadId: string): ActiveSession | undefined {
    return this.sessions.get(threadId);
  }

  /**
   * True if any run is live in this process (for AgentCore HealthyBusy).
   * A cold-subscribe placeholder (no run behind it) does not count, or a
   * client attaching to a thread this process never ran would keep the
   * AgentCore session busy until its max lifetime.
   */
  hasActiveWork(): boolean {
    for (const s of this.sessions.values()) {
      if (isLive(s)) return true;
    }
    return false;
  }

  activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (isLive(s)) n++;
    }
    return n;
  }

  /** True if this thread has a run in progress in this process. */
  hasLiveRun(threadId: string): boolean {
    const s = this.sessions.get(threadId);
    return s !== undefined && isLive(s);
  }

  create(opts: {
    threadId: string;
    runId: string;
    graphName: string;
    label?: string;
    yaml: string;
    dryRun?: boolean;
    owner?: ThreadOwner;
  }): ActiveSession {
    const existing = this.sessions.get(opts.threadId);
    // Placeholder from an early SSE subscribe (empty runId) can be upgraded in place.
    if (
      existing &&
      existing.runId &&
      (existing.status === "running" || existing.status === "started")
    ) {
      throw new Error(`Thread "${opts.threadId}" already has an active run.`);
    }

    const listeners = existing?.listeners ?? new Set<EventListener>();
    // A thread this process has not seen may have a journal from before a
    // restart: number on from it, and keep its events for replay.
    const events = existing ? existing.events : this.readJournal(opts.threadId);
    const lastSeq = existing ? existing.lastSeq : lastSeqOf(events);
    if (existing?.runId) {
      existing.abort.abort();
    }

    const session: ActiveSession = {
      threadId: opts.threadId,
      runId: opts.runId,
      status: "started",
      graphName: opts.graphName,
      ...(opts.label ? { label: opts.label } : {}),
      startedAt: new Date().toISOString(),
      yaml: opts.yaml,
      abort: new AbortController(),
      pause: new AbortController(),
      events,
      listeners,
      lastSeq,
      ...(existing?.onDisk ? { onDisk: true } : {}),
      ...(existing?.journalIncomplete ? { journalIncomplete: true } : {}),
      ...(opts.dryRun ? { dryRun: true } : {}),
      ...((opts.owner ?? existing?.owner) ? { owner: (opts.owner ?? existing?.owner) as ThreadOwner } : {}),
    };
    this.sessions.set(opts.threadId, session);
    return session;
  }

  setStatus(threadId: string, status: RunStatus): void {
    const s = this.sessions.get(threadId);
    if (!s) return;
    s.status = status;
    for (const listener of this.statusListeners) {
      try {
        listener(threadId, status);
      } catch {
        // ignore listener errors
      }
    }
    this.release(s);
  }

  /**
   * Be told whenever a thread's run status changes. A run's last event is pushed
   * before its status leaves "running" (the meta file is written in between), so
   * a stream that must end with the run watches this as well as the events.
   */
  onStatus(listener: (threadId: string, status: RunStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Record an event and hand it to the listeners. The engine numbers events per
   * process, so after a restart its `seq` starts again at 0, and events the
   * server makes itself carry -1. Clients reconnect with the last `seq` they
   * saw, so a number that would not move the thread forward is replaced by the
   * next one.
   */
  pushEvent(threadId: string, event: ServerEvent): void {
    const s = this.sessions.get(threadId);
    if (!s) return;
    const stamped = numberAfter(event.threadId === threadId ? event : { ...event, threadId }, s.lastSeq);
    s.lastSeq = stamped.seq;

    let written = this.onPersist !== undefined;
    try {
      if (this.onPersist?.(threadId, stamped) === false) written = false;
    } catch {
      // persist is best-effort
      written = false;
    }
    if (!written) {
      if (s.onDisk) this.load(s);
      s.journalIncomplete = true;
    }
    if (!s.onDisk) {
      s.events.push(stamped);
      if (s.events.length > this.maxEvents) {
        s.events.splice(0, s.events.length - this.maxEvents);
      }
    }
    for (const listener of s.listeners) {
      try {
        listener(stamped);
      } catch {
        // ignore listener errors
      }
    }
    for (const listener of this.globalListeners) {
      try {
        listener(threadId, stamped);
      } catch {
        // ignore
      }
    }
  }

  /** Subscribe to every thread's events (connect client / fan-out). */
  onGlobal(listener: GlobalEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  /**
   * Subscribe to live events. Optionally replay from after `afterSeq`
   * (Last-Event-ID; -1 = from the start). Returns an unsubscribe function.
   */
  subscribe(
    threadId: string,
    listener: EventListener,
    afterSeq?: number,
  ): () => void {
    let s = this.sessions.get(threadId);
    if (!s) {
      // Cold subscribe: create a placeholder so clients can attach before start
      // completes, or after process restart (replay from the on-disk journal).
      const loaded = this.readJournal(threadId);
      s = {
        threadId,
        runId: "",
        status: "started",
        graphName: "",
        startedAt: new Date().toISOString(),
        yaml: "",
        abort: new AbortController(),
        pause: new AbortController(),
        events: loaded,
        listeners: new Set(),
        lastSeq: lastSeqOf(loaded),
      };
      this.sessions.set(threadId, s);
    } else if (s.onDisk) {
      this.load(s);
    }

    // -1 replays everything, including seq 0 (the first event a fresh process emits).
    if (afterSeq != null && afterSeq >= -1) {
      for (const ev of s.events) {
        if (ev.seq > afterSeq) {
          try {
            listener(ev);
          } catch {
            // ignore
          }
        }
      }
    }

    const { listeners } = s;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      const current = this.sessions.get(threadId);
      if (current && current.listeners === listeners) this.release(current);
    };
  }

  /** A thread's replay events, from memory or, for a finished run, from the journal. */
  eventsOf(threadId: string): ServerEvent[] {
    const s = this.sessions.get(threadId);
    if (!s) return [];
    return s.onDisk ? this.readJournal(threadId) : s.events;
  }

  /** The newest journal events of a thread, as many as a session buffers. */
  private readJournal(threadId: string): ServerEvent[] {
    const events = this.loadJournal?.(threadId) ?? [];
    return events.length > this.maxEvents ? events.slice(-this.maxEvents) : events;
  }

  /** Bring a finished session's events back into memory. */
  private load(s: ActiveSession): void {
    s.events = this.readJournal(s.threadId);
    s.onDisk = false;
  }

  /**
   * Free what a session no longer needs in memory once nobody watches it: the
   * events and graph of a finished run, or a cold-subscribe placeholder
   * altogether. A finished session stays as a small record of its status. Runs
   * waiting to be resumed keep everything, and so does a session whose journal
   * is missing events.
   */
  private release(s: ActiveSession): void {
    if (s.listeners.size > 0) return;
    if (s.runId === "") {
      this.sessions.delete(s.threadId);
      return;
    }
    if (!FINISHED.has(s.status) || s.onDisk || s.journalIncomplete || !this.onPersist || !this.loadJournal) return;
    s.events = [];
    s.yaml = "";
    s.onDisk = true;
  }

  remove(threadId: string): void {
    this.sessions.delete(threadId);
  }

  list(): ActiveSession[] {
    return [...this.sessions.values()];
  }
}

/** Statuses a run does not leave by itself. */
const FINISHED: ReadonlySet<RunStatus> = new Set<RunStatus>(["completed", "error", "cancelled"]);

/** The event, renumbered when its `seq` does not come after `lastSeq`. */
function numberAfter(event: ServerEvent, lastSeq: number): ServerEvent {
  return typeof event.seq === "number" && event.seq > lastSeq ? event : { ...event, seq: lastSeq + 1 };
}

/**
 * Number a journal the way {@link SessionRegistry.pushEvent} does. Journals
 * written by servers that did not renumber repeat numbers after each restart.
 */
export function renumberJournal(events: ServerEvent[]): ServerEvent[] {
  let last = -1;
  return events.map((event) => {
    const numbered = numberAfter(event, last);
    last = numbered.seq;
    return numbered;
  });
}

function lastSeqOf(events: ServerEvent[]): number {
  return events.at(-1)?.seq ?? -1;
}

/** A session with a run behind it (not a cold-subscribe placeholder) that has not finished. */
function isLive(s: ActiveSession): boolean {
  return s.runId !== "" && (s.status === "running" || s.status === "started");
}
