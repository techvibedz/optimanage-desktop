import { useEffect, useRef } from 'react'

/**
 * Calls `onRefresh` when the data a page shows may actually have changed:
 *  • connectivity flips (online ↔ offline — the source switches between the
 *    server and the local cache), or
 *  • a sync run finishes (queued offline records now exist on the server).
 *
 * It deliberately ignores the per-item progress ticks a sync emits and the
 * status pings after a background cache refresh. Reacting to every one of
 * those re-ran each open page's queries after almost every synced item —
 * the Dashboard alone is ~19 queries — competing with the sync itself.
 * Debounced to a single call within 300ms.
 */
export function useConnectivityRefresh(onRefresh: () => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const callbackRef = useRef(onRefresh)
  callbackRef.current = onRefresh

  useEffect(() => {
    let lastOnline: boolean | null = null
    let wasSyncing = false

    const scheduleRefresh = () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      timerRef.current = setTimeout(() => callbackRef.current(), 300)
    }

    // Baseline = the state the page loaded in. Until it is known, any report
    // counts as a change (an extra refresh is harmless; a missed one is not).
    let alive = true
    window.electronAPI?.getSyncStatus?.()
      .then((s: any) => { if (alive && lastOnline === null && typeof s?.isOnline === 'boolean') lastOnline = s.isOnline })
      .catch(() => {})

    const onlineChanged = (online: boolean) => {
      const changed = lastOnline !== online
      lastOnline = online
      return changed
    }

    const unsubConn = window.electronAPI?.onConnectivityStatus?.((online: boolean) => {
      if (onlineChanged(online)) scheduleRefresh()
    })

    const unsubSync = window.electronAPI?.onSyncStatus?.((s) => {
      const changed = typeof s?.isOnline === 'boolean' && onlineChanged(s.isOnline)
      if (s?.syncing) { wasSyncing = true; if (changed) scheduleRefresh(); return }
      const syncFinished = wasSyncing
      wasSyncing = false
      if (changed || syncFinished) scheduleRefresh()
    })

    return () => {
      alive = false
      if (timerRef.current) clearTimeout(timerRef.current)
      unsubConn?.()
      unsubSync?.()
    }
  }, [])
}
