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
 * its dragged positions and the flat list is untouched. The durable registry
 * order is never written: switching back to Manual restores the arrangement
 * the user left, and a Workspace dragged while the sorted view is showing
 * snaps back to its recency position on the next snapshot.
 *
 * Everything lives inside the factory: browser client bundles are concatenated
 * into shared combo scripts, so top-level bindings would collide with other
 * plugins.
 */

window.__ModuleLoader__.load({
  id: '@local/workspace-recency-order',
  factory() {
    /** Prefix of the sidebar browser's persisted view state (`dsh.workspace.view.v5`). */
    const VIEW_STATE_PREFIX = 'dsh.workspace.view.'

    /** View state the browser starts with before it persists a choice. */
    const DEFAULT_VIEW = Object.freeze({ groupBy: 'workspace', orderBy: 'updated' })

    let cachedRaw = null
    let cachedView = DEFAULT_VIEW

    /**
     * Read the sidebar browser's saved view state.
     * The browser persists its whole store as JSON under one versioned key.
     * @returns raw text and parsed state, both cached until the stored text changes.
     */
    function currentView() {
      let raw = null
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index)
        if (key === null || !key.startsWith(VIEW_STATE_PREFIX)) continue
        raw = localStorage.getItem(key)
        break
      }
      if (raw !== cachedRaw) {
        cachedRaw = raw
        cachedView = raw === null ? DEFAULT_VIEW : JSON.parse(raw)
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
     * Wrap the Client Workspace snapshot source for this plugin's lifetime.
     * @param ctx - Client plugin context.
     */
    function apply(ctx) {
      const workspaceList = ctx.get('workspaces').list
      const sessionList = ctx.get('sessions').list
      const workspaceGetSnapshot = workspaceList.getSnapshot
      const workspaceSubscribe = workspaceList.subscribe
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
        const unsubscribeSessions = sessionList.subscribe(listener)
        return () => {
          unsubscribeWorkspaces()
          unsubscribeSessions()
        }
      }

      ctx.effect(() => {
        workspaceList.getSnapshot = getSnapshot
        workspaceList.subscribe = subscribe
        return () => {
          workspaceList.getSnapshot = workspaceGetSnapshot
          workspaceList.subscribe = workspaceSubscribe
        }
      }, 'workspace-recency-order: Workspace section order')
    }

    return { inject: ['workspaces', 'sessions'], apply }
  },
})
