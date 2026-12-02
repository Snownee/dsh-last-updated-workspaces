/**
 * Orders the sidebar's Workspace sections by their most recently updated
 * Session, while the saved view groups by Workspace and sorts by Last updated.
 *
 * The sidebar browser derives its sections from the Client Workspace snapshot
 * (`IWorkspaces.list`) and renders them in that snapshot's item order; only the
 * Sessions inside one section follow the browser's Last updated order. Nothing
 * it exposes can re-order the sections, so this bundle wraps that snapshot
 * source in place: `getSnapshot` re-sorts `items` by the newest `updatedAt`
 * among each Workspace's Sessions, and `subscribe` also follows the Session
 * list because the derived order changes with Session summaries.
 *
 * The wrapper is active only while the persisted view state says grouping is
 * not the single list and ordering is Last updated, so Manual ordering keeps
 * its dragged positions and the flat list is untouched. While it is active,
 * Workspace reorders are suppressed: the sidebar keeps its drag affordance,
 * but a drop no longer writes the durable registry order, so the arrangement
 * the user left in Manual ordering survives and the dragged row keeps its
 * recency position.
 *
 * Everything lives inside the factory: browser client bundles are concatenated
 * into shared combo scripts, so top-level bindings would collide with other
 * plugins.
 */

window.__ModuleLoader__.load({
  id: 'dsh-last-updated-workspaces',
  factory() {
    /** Prefix of the sidebar browser's persisted view state (`dsh.workspace.view.v5`). */
    const VIEW_STATE_PREFIX = 'dsh.workspace.view.'

    /** Version suffix of the persisted key; an older DSH version must not win. */
    const VIEW_STATE_VERSION = /^v(\d+)$/

    /** View state the browser starts with before it persists a choice. */
    const DEFAULT_VIEW = Object.freeze({ groupBy: 'workspace', orderBy: 'updated' })

    let cachedRaw = null
    let cachedView = DEFAULT_VIEW
    /** Storage key this page reads; undefined until resolved, null while nothing is stored. */
    let knownKey
    /** Whether an unrecognized view-state shape was already reported. */
    let reportedShape = false

    /**
     * Newest versioned key among the sidebar's persisted view states.
     * Keys from an older DSH release or an abandoned experiment must not
     * shadow the current one, and enumeration order is unspecified.
     * @returns the key, or null when the browser never persisted a view.
     */
    function findViewKey() {
      let key = null
      let version = -1
      for (let index = 0; index < localStorage.length; index++) {
        const candidate = localStorage.key(index)
        if (candidate === null || !candidate.startsWith(VIEW_STATE_PREFIX)) continue
        const match = VIEW_STATE_VERSION.exec(candidate.slice(VIEW_STATE_PREFIX.length))
        if (match === null) continue
        const candidateVersion = Number(match[1])
        if (candidateVersion <= version) continue
        key = candidate
        version = candidateVersion
      }
      return key
    }

    /**
     * Parse one persisted view state, falling back to the default view when the
     * stored text is damaged or is not a JSON object.
     * @param raw - stored JSON text.
     * @returns the parsed state.
     */
    function parseView(raw) {
      try {
        const parsed = JSON.parse(raw)
        if (typeof parsed === 'object' && parsed !== null) {
          if (!reportedShape && typeof parsed.orderBy !== 'string' && typeof parsed.groupBy !== 'string') {
            reportedShape = true
            console.warn('dsh-last-updated-workspaces: unrecognized view state; leaving the workspace order unchanged')
          }
          return parsed
        }
      } catch (error) {
        console.error('dsh-last-updated-workspaces: ignoring unreadable view state', error)
      }
      return DEFAULT_VIEW
    }

    /**
     * Read the sidebar browser's saved view state.
     * The browser persists its whole store as JSON under one versioned key.
     * @returns raw text and parsed state, both cached until the stored text changes.
     */
    function currentView() {
      if (knownKey === undefined) knownKey = findViewKey()
      let raw = knownKey === null ? null : localStorage.getItem(knownKey)
      if (raw === null) {
        // First persistence after page load, or the sidebar cleared its store.
        knownKey = findViewKey()
        raw = knownKey === null ? null : localStorage.getItem(knownKey)
      }
      if (raw !== cachedRaw) {
        cachedRaw = raw
        cachedView = raw === null ? DEFAULT_VIEW : parseView(raw)
      }
      return { raw: raw ?? '', view: cachedView }
    }

    /**
     * Whether the browser is showing the sectioned list ordered by Last updated.
     * @param view - parsed view state.
     * @returns true when Workspace sections should follow recency.
     */
    function wantsRecency(view) {
      return view.orderBy === 'updated' && view.groupBy !== 'flat'
    }

    /**
     * Latest update time among one Workspace's Sessions.
     * Subagent Sessions never appear in the browser and contribute no activity.
     * @param sessionIds - Workspace account membership.
     * @param summaries - current Session summaries by id.
     * @returns the newest `updatedAt`, or negative infinity for a silent Workspace.
     */
    function latestUpdate(sessionIds, summaries) {
      let latest = Number.NEGATIVE_INFINITY
      for (const sessionId of sessionIds) {
        const summary = summaries[sessionId]
        if (summary === undefined || summary.origin === 'subagent') continue
        if (summary.updatedAt > latest) latest = summary.updatedAt
      }
      return latest
    }

    /**
     * Order Workspaces newest activity first, keeping registry order for ties
     * and for Workspaces that have no Session yet.
     * @param items - Workspace rows in registry order.
     * @param summaries - current Session summaries by id.
     * @returns the same rows in recency order.
     */
    function orderByRecency(items, summaries) {
      return items
        .map((workspace, index) => ({
          workspace,
          index,
          latest: latestUpdate(workspace.sessionIds, summaries),
        }))
        .sort((left, right) => left.latest === right.latest
          ? left.index - right.index
          : right.latest - left.latest)
        .map(entry => entry.workspace)
    }

    /**
     * Wrap the Client Workspace snapshot source and suppress registry reorders
     * for this plugin's lifetime.
     * @param ctx - Client plugin context.
     */
    function apply(ctx) {
      const workspaces = ctx.get('workspaces')
      const workspaceList = workspaces.list
      const sessionList = ctx.get('sessions').list
      const workspaceGetSnapshot = workspaceList.getSnapshot
      const workspaceSubscribe = workspaceList.subscribe
      const workspaceInsertBefore = workspaces.insertBefore
      /** Own `insertBefore` a previously applied plugin installed, when there is one. */
      const previousInsertBefore = Object.getOwnPropertyDescriptor(workspaces, 'insertBefore')?.value
      let cachedSource
      let cachedSummaries
      let cachedRawView
      let cachedSnapshot

      const getSnapshot = function getSnapshot() {
        const snapshot = workspaceGetSnapshot.call(this)
        const current = currentView()
        if (!wantsRecency(current.view)) return snapshot
        const summaries = sessionList.getSnapshot().byId
        if (snapshot === cachedSource && summaries === cachedSummaries && current.raw === cachedRawView) {
          return cachedSnapshot
        }
        const items = orderByRecency(snapshot.items, summaries)
        cachedSource = snapshot
        cachedSummaries = summaries
        cachedRawView = current.raw
        cachedSnapshot = items.every((item, index) => item === snapshot.items[index])
          ? snapshot
          : { ...snapshot, items }
        return cachedSnapshot
      }

      const subscribe = function subscribe(listener) {
        const unsubscribeWorkspaces = workspaceSubscribe.call(this, listener)
        // Session summaries only move sections while recency sorting is active.
        const notifySession = () => {
          if (wantsRecency(currentView().view)) listener()
        }
        const unsubscribeSessions = sessionList.subscribe(notifySession)
        return () => {
          unsubscribeWorkspaces()
          unsubscribeSessions()
        }
      }

      /**
       * Suppress Workspace reorders while the sorted view is showing.
       * The sidebar keeps its drag affordance, but a drop would otherwise write
       * the durable registry order computed from recency positions, silently
       * replacing the arrangement Manual ordering shows.
       * @param workspaceId - Workspace to move.
       * @param beforeWorkspaceId - anchor Workspace; omitted appends.
       * @returns the completed call when blocked, otherwise the original call's promise.
       */
      const insertBefore = function insertBefore(workspaceId, beforeWorkspaceId) {
        if (wantsRecency(currentView().view)) return Promise.resolve()
        return workspaceInsertBefore.call(this, workspaceId, beforeWorkspaceId)
      }

      ctx.effect(() => {
        workspaces.insertBefore = insertBefore
        return () => {
          if (previousInsertBefore === undefined) delete workspaces.insertBefore
          else workspaces.insertBefore = previousInsertBefore
        }
      }, 'dsh-last-updated-workspaces: keep the registry order while sorted')

      ctx.effect(() => {
        workspaceList.getSnapshot = getSnapshot
        workspaceList.subscribe = subscribe
        return () => {
          workspaceList.getSnapshot = workspaceGetSnapshot
          workspaceList.subscribe = workspaceSubscribe
        }
      }, 'dsh-last-updated-workspaces: Workspace section order')
    }

    return { inject: ['workspaces', 'sessions'], apply }
  },
})
