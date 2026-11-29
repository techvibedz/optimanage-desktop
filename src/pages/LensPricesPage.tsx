import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth } from '@/lib/auth-context'
import { useTranslation } from '@/lib/use-translation'
import { useConnectivityRefresh } from '@/lib/use-connectivity-refresh'
import { toast } from 'sonner'
import { Tags, Plus, Search, Pencil, Trash2, Check, X, Loader2, FolderPlus } from 'lucide-react'

// Reference lens price list — separate from inventory. Rows are grouped by
// lens type ("HMC", "Blue Block"…), each row is a power ("2", "2/4", "uni")
// and its price. Works offline: the IPC layer reads/writes the local cache
// and queues changes for sync.

type LensPrice = {
  id: string
  lensType: string
  power: string
  price: number
  notes?: string | null
  sortOrder: number
  createdAt: string
  updatedAt: string
  userId: string
}

const fmt = (n: number) => `${Math.round(Number(n) || 0).toLocaleString('fr-FR')} DA`

// Parse bulk lines like "2/4 1800", "2/4 = 1 800", "uni;1500".
function parseBulkLines(text: string): { power: string; price: number }[] {
  const out: { power: string; price: number }[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const m = line.match(/^(.+?)[\s;:=\t,]+([\d\s.,]+)\s*(?:da)?$/i)
    if (!m) continue
    const power = m[1].trim()
    const price = Number(m[2].replace(/[\s,]/g, ''))
    if (power && Number.isFinite(price)) out.push({ power, price })
  }
  return out
}

export default function LensPricesPage() {
  const { t } = useTranslation()
  const { user } = useAuth()
  const [rows, setRows] = useState<LensPrice[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')

  // Inline row edit
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editPower, setEditPower] = useState('')
  const [editPrice, setEditPrice] = useState('')
  const [editNotes, setEditNotes] = useState('')

  // Per-group quick add
  const [addDraft, setAddDraft] = useState<Record<string, { power: string; price: string }>>({})

  // Group rename
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')

  // New lens type modal
  const [showNewGroup, setShowNewGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')
  const [newGroupLines, setNewGroupLines] = useState('')
  const [busy, setBusy] = useState(false)
  // Types created without prices yet (kept client-side until a price is added).
  const [pendingEmptyGroups, setPendingEmptyGroups] = useState<string[]>([])

  const fetchRows = useCallback(async () => {
    if (!user?.id) return
    try {
      const res = await window.electronAPI.getLensPrices({ userId: user.id })
      if (res.error) toast.error(res.error)
      else setRows((res.data || []) as LensPrice[])
    } finally {
      setLoading(false)
    }
  }, [user?.id])

  useEffect(() => { fetchRows() }, [fetchRows])
  useConnectivityRefresh(fetchRows)

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase()
    const map = new Map<string, LensPrice[]>()
    for (const r of rows) {
      if (!map.has(r.lensType)) map.set(r.lensType, [])
      map.get(r.lensType)!.push(r)
    }
    const list = Array.from(map.entries()).map(([name, items]) => ({
      name,
      items: [...items].sort((a, b) => (a.sortOrder - b.sortOrder) || a.createdAt.localeCompare(b.createdAt)),
    }))
    if (!q) return list
    return list
      .map(g => g.name.toLowerCase().includes(q)
        ? g
        : { ...g, items: g.items.filter(i => i.power.toLowerCase().includes(q) || (i.notes || '').toLowerCase().includes(q)) })
      .filter(g => g.items.length > 0 || g.name.toLowerCase().includes(q))
  }, [rows, search])

  const nextSortOrder = (lensType: string) =>
    rows.filter(r => r.lensType === lensType).reduce((m, r) => Math.max(m, r.sortOrder), -1) + 1

  // ── Row actions ────────────────────────────────────────────────────────────
  const startEdit = (r: LensPrice) => {
    setEditingId(r.id)
    setEditPower(r.power)
    setEditPrice(String(r.price))
    setEditNotes(r.notes || '')
  }

  const saveEdit = async () => {
    if (!editingId) return
    const price = Number(String(editPrice).replace(/[\s,]/g, ''))
    if (!editPower.trim()) { toast.error(t('lensPrices.powerRequired')); return }
    if (!Number.isFinite(price) || price < 0) { toast.error(t('lensPrices.invalidPrice')); return }
    const res = await window.electronAPI.updateLensPrice(editingId, { power: editPower.trim(), price, notes: editNotes.trim() || null })
    if (res.error) { toast.error(res.error); return }
    setEditingId(null)
    fetchRows()
  }

  const deleteRow = async (r: LensPrice) => {
    if (!confirm(t('lensPrices.confirmDeleteRow', { power: r.power, type: r.lensType }))) return
    const res = await window.electronAPI.deleteLensPrice(r.id)
    if (res.error) { toast.error(res.error); return }
    setRows(prev => prev.filter(x => x.id !== r.id))
  }

  const addRow = async (lensType: string) => {
    const draft = addDraft[lensType] || { power: '', price: '' }
    const price = Number(String(draft.price).replace(/[\s,]/g, ''))
    if (!draft.power.trim()) { toast.error(t('lensPrices.powerRequired')); return }
    if (!Number.isFinite(price) || price < 0 || draft.price === '') { toast.error(t('lensPrices.invalidPrice')); return }
    const res = await window.electronAPI.createLensPrice({
      userId: user!.id, lensType, power: draft.power.trim(), price, sortOrder: nextSortOrder(lensType),
    })
    if (res.error) { toast.error(res.error); return }
    setAddDraft(prev => ({ ...prev, [lensType]: { power: '', price: '' } }))
    fetchRows()
  }

  // ── Group actions ──────────────────────────────────────────────────────────
  const saveRename = async () => {
    if (!renamingGroup) return
    const to = renameValue.trim()
    if (!to) { toast.error(t('lensPrices.typeRequired')); return }
    if (to !== renamingGroup && rows.some(r => r.lensType === to)) { toast.error(t('lensPrices.typeExists')); return }
    const res = await window.electronAPI.renameLensPriceGroup({ userId: user!.id, from: renamingGroup, to })
    if (res.error) { toast.error(res.error); return }
    setRenamingGroup(null)
    fetchRows()
  }

  const deleteGroup = async (name: string, items: LensPrice[]) => {
    if (!confirm(t('lensPrices.confirmDeleteGroup', { type: name, count: items.length }))) return
    setBusy(true)
    try {
      for (const r of items) {
        const res = await window.electronAPI.deleteLensPrice(r.id)
        if (res.error) { toast.error(res.error); break }
      }
    } finally {
      setBusy(false)
      fetchRows()
    }
  }

  const createGroup = async () => {
    const name = newGroupName.trim()
    if (!name) { toast.error(t('lensPrices.typeRequired')); return }
    const lines = parseBulkLines(newGroupLines)
    if (newGroupLines.trim() && lines.length === 0) { toast.error(t('lensPrices.bulkInvalid')); return }
    setBusy(true)
    try {
      let order = nextSortOrder(name)
      if (lines.length === 0) {
        // No prices yet: show the empty card so the first one can be typed in.
        setPendingEmptyGroups(prev => prev.includes(name) ? prev : [name, ...prev])
        toast.info(t('lensPrices.addFirstPrice'))
      }
      for (const l of lines) {
        const res = await window.electronAPI.createLensPrice({ userId: user!.id, lensType: name, power: l.power, price: l.price, sortOrder: order++ })
        if (res.error) { toast.error(res.error); break }
      }
      if (lines.length) toast.success(t('lensPrices.addedCount', { count: lines.length }))
      setShowNewGroup(false)
      setNewGroupName('')
      setNewGroupLines('')
    } finally {
      setBusy(false)
      fetchRows()
    }
  }

  const visibleGroups = useMemo(() => {
    const names = new Set(groups.map(g => g.name))
    const extra = pendingEmptyGroups.filter(n => !names.has(n) && !rows.some(r => r.lensType === n)).map(name => ({ name, items: [] as LensPrice[] }))
    return [...extra, ...groups]
  }, [groups, pendingEmptyGroups, rows])

  const totalCount = rows.length
  const searchRef = useRef<HTMLInputElement>(null)

  return (
    <div>
      <div className="page-header">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div>
            <h1 className="flex items-center gap-2"><Tags className="h-6 w-6" /> {t('lensPrices.title')}</h1>
            <p>{t('lensPrices.subtitle')}</p>
          </div>
          <button onClick={() => setShowNewGroup(true)}
            className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 text-sm font-medium">
            <FolderPlus className="h-4 w-4" /> {t('lensPrices.addType')}
          </button>
        </div>
      </div>

      <div className="flex items-center gap-3 mb-4 flex-wrap">
        <div className="relative flex-1 min-w-[220px] max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <input ref={searchRef} value={search} onChange={e => setSearch(e.target.value)}
            placeholder={t('lensPrices.searchPlaceholder')}
            className="w-full pl-9 pr-3 py-2 border border-border rounded-lg text-sm bg-background" />
        </div>
        <span className="text-sm text-muted-foreground">
          {t('lensPrices.summary', { types: groups.length, prices: totalCount })}
        </span>
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-40"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
      ) : visibleGroups.length === 0 ? (
        <div className="border border-dashed border-border rounded-xl p-12 text-center">
          <Tags className="h-10 w-10 mx-auto mb-3 text-muted-foreground" />
          <h3 className="font-semibold mb-1">{search ? t('common.noResults') : t('lensPrices.emptyTitle')}</h3>
          {!search && <p className="text-sm text-muted-foreground mb-4">{t('lensPrices.emptyHint')}</p>}
          {!search && (
            <button onClick={() => setShowNewGroup(true)}
              className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 text-sm font-medium">
              <FolderPlus className="h-4 w-4" /> {t('lensPrices.addType')}
            </button>
          )}
        </div>
      ) : (
        <div className="grid gap-4 grid-cols-1 lg:grid-cols-2 2xl:grid-cols-3">
          {visibleGroups.map(group => {
            const draft = addDraft[group.name] || { power: '', price: '' }
            const allItems = rows.filter(r => r.lensType === group.name)
            return (
              <div key={group.name} className="bg-card border border-border rounded-xl overflow-hidden flex flex-col">
                {/* Group header */}
                <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-border bg-muted/40">
                  {renamingGroup === group.name ? (
                    <div className="flex items-center gap-2 flex-1">
                      <input autoFocus value={renameValue} onChange={e => setRenameValue(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') saveRename(); if (e.key === 'Escape') setRenamingGroup(null) }}
                        className="flex-1 px-2 py-1 border border-border rounded-md text-sm bg-background" />
                      <button onClick={saveRename} className="p-1.5 rounded-md hover:bg-green-100 text-green-600 dark:hover:bg-green-900/30" title={t('common.save')}><Check className="h-4 w-4" /></button>
                      <button onClick={() => setRenamingGroup(null)} className="p-1.5 rounded-md hover:bg-muted" title={t('common.cancel')}><X className="h-4 w-4" /></button>
                    </div>
                  ) : (
                    <>
                      <div className="min-w-0">
                        <h3 className="font-semibold truncate">{group.name}</h3>
                        <p className="text-xs text-muted-foreground">{t('lensPrices.pricesCount', { count: allItems.length })}</p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {allItems.length > 0 && (
                          <button onClick={() => { setRenamingGroup(group.name); setRenameValue(group.name) }}
                            className="p-1.5 rounded-md hover:bg-muted text-muted-foreground" title={t('lensPrices.renameType')}>
                            <Pencil className="h-4 w-4" />
                          </button>
                        )}
                        <button disabled={busy}
                          onClick={() => allItems.length ? deleteGroup(group.name, allItems) : setPendingEmptyGroups(p => p.filter(n => n !== group.name))}
                          className="p-1.5 rounded-md hover:bg-red-100 text-red-500 dark:hover:bg-red-900/30 disabled:opacity-50" title={t('lensPrices.deleteType')}>
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </>
                  )}
                </div>

                {/* Rows */}
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-xs text-muted-foreground border-b border-border">
                      <th className="text-left font-medium px-4 py-2">{t('lensPrices.power')}</th>
                      <th className="text-right font-medium px-4 py-2">{t('common.price')}</th>
                      <th className="w-20"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.items.map(r => editingId === r.id ? (
                      <tr key={r.id} className="border-b border-border bg-primary/5">
                        <td className="px-3 py-1.5" colSpan={3}>
                          <div className="flex items-center gap-2">
                            <input autoFocus value={editPower} onChange={e => setEditPower(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditingId(null) }}
                              placeholder={t('lensPrices.power')}
                              className="w-24 px-2 py-1 border border-border rounded-md text-sm bg-background" />
                            <input value={editPrice} onChange={e => setEditPrice(e.target.value)} inputMode="numeric"
                              onKeyDown={e => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditingId(null) }}
                              placeholder={t('common.price')}
                              className="w-28 px-2 py-1 border border-border rounded-md text-sm bg-background text-right" />
                            <input value={editNotes} onChange={e => setEditNotes(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditingId(null) }}
                              placeholder={t('common.notes')}
                              className="flex-1 min-w-0 px-2 py-1 border border-border rounded-md text-sm bg-background" />
                            <button onClick={saveEdit} className="p-1.5 rounded-md hover:bg-green-100 text-green-600 dark:hover:bg-green-900/30" title={t('common.save')}><Check className="h-4 w-4" /></button>
                            <button onClick={() => setEditingId(null)} className="p-1.5 rounded-md hover:bg-muted" title={t('common.cancel')}><X className="h-4 w-4" /></button>
                          </div>
                        </td>
                      </tr>
                    ) : (
                      <tr key={r.id} className="border-b border-border last:border-0 hover:bg-muted/30 group/row">
                        <td className="px-4 py-2 font-medium">
                          {r.power}
                          {r.notes && <span className="ml-2 text-xs text-muted-foreground font-normal">{r.notes}</span>}
                        </td>
                        <td className="px-4 py-2 text-right tabular-nums">{fmt(r.price)}</td>
                        <td className="px-2 py-1 text-right whitespace-nowrap">
                          <button onClick={() => startEdit(r)} className="p-1.5 rounded-md hover:bg-muted text-muted-foreground opacity-60 group-hover/row:opacity-100" title={t('common.edit')}><Pencil className="h-3.5 w-3.5" /></button>
                          <button onClick={() => deleteRow(r)} className="p-1.5 rounded-md hover:bg-red-100 text-red-500 dark:hover:bg-red-900/30 opacity-60 group-hover/row:opacity-100" title={t('common.delete')}><Trash2 className="h-3.5 w-3.5" /></button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {/* Quick add */}
                <div className="mt-auto flex items-center gap-2 px-3 py-2 border-t border-border bg-muted/20">
                  <input value={draft.power}
                    onChange={e => setAddDraft(prev => ({ ...prev, [group.name]: { ...draft, power: e.target.value } }))}
                    onKeyDown={e => { if (e.key === 'Enter') addRow(group.name) }}
                    placeholder={t('lensPrices.powerPlaceholder')}
                    className="w-28 px-2 py-1.5 border border-border rounded-md text-sm bg-background" />
                  <input value={draft.price} inputMode="numeric"
                    onChange={e => setAddDraft(prev => ({ ...prev, [group.name]: { ...draft, price: e.target.value } }))}
                    onKeyDown={e => { if (e.key === 'Enter') addRow(group.name) }}
                    placeholder={t('common.price')}
                    className="flex-1 min-w-0 px-2 py-1.5 border border-border rounded-md text-sm bg-background text-right" />
                  <button onClick={() => addRow(group.name)}
                    className="flex items-center gap-1 px-3 py-1.5 bg-primary text-primary-foreground rounded-md hover:bg-primary/90 text-sm">
                    <Plus className="h-4 w-4" /> {t('common.add')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* New lens type modal */}
      {showNewGroup && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50" onClick={() => !busy && setShowNewGroup(false)}>
          <div className="bg-white dark:bg-gray-800 rounded-xl p-6 w-full max-w-md shadow-xl" onClick={e => e.stopPropagation()}>
            <h2 className="text-lg font-semibold mb-4">{t('lensPrices.addType')}</h2>
            <div className="space-y-3">
              <div>
                <label className="text-sm font-medium text-muted-foreground">{t('lensPrices.lensType')} *</label>
                <input autoFocus value={newGroupName} onChange={e => setNewGroupName(e.target.value)}
                  placeholder="HMC, Blue Block, 1.67 HMC…"
                  className="w-full px-3 py-2 border border-border rounded-lg text-sm bg-background" />
              </div>
              <div>
                <label className="text-sm font-medium text-muted-foreground">{t('lensPrices.bulkLabel')} ({t('common.optional')})</label>
                <textarea value={newGroupLines} onChange={e => setNewGroupLines(e.target.value)} rows={7}
                  placeholder={'2 1800\n4 1800\n2/4 2000\nuni 1500'}
                  className="w-full px-3 py-2 border border-border rounded-lg text-sm bg-background font-mono" />
                <p className="text-xs text-muted-foreground mt-1">
                  {t('lensPrices.bulkHint')}
                  {newGroupLines.trim() && <> · <strong>{t('lensPrices.bulkDetected', { count: parseBulkLines(newGroupLines).length })}</strong></>}
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2 mt-5">
              <button disabled={busy} onClick={() => setShowNewGroup(false)} className="px-4 py-2 border border-border rounded-lg text-sm hover:bg-muted">{t('common.cancel')}</button>
              <button disabled={busy} onClick={createGroup}
                className="flex items-center gap-2 px-4 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/90 text-sm font-medium disabled:opacity-60">
                {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t('common.create')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
