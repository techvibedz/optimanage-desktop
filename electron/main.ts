import { app, BrowserWindow, ipcMain, net, session, shell } from 'electron'
import { autoUpdater } from 'electron-updater'
import bcrypt from 'bcryptjs'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import crypto from 'node:crypto'
import Module from 'node:module'
import { WebSocketServer, WebSocket } from 'ws'
import { logger, logInfo, logError } from './logger'
import { initMonitoring, captureException, closeMonitoring, getIpcTimings } from './monitoring-stub'
import * as localCache from './localCache'
import * as syncManager from './syncManager'
import { effectiveOrderCogs, orderNetProfit } from './profit'
import { computeOrderBalance } from './balance'

// ─── Prisma: redirect requires to extraResources in production ───────────────
if (app.isPackaged) {
  const resPath = process.resourcesPath
  // Set native query engine path
  process.env.PRISMA_QUERY_ENGINE_LIBRARY = path.join(resPath, '.prisma', 'client', 'query_engine-windows.dll.node')

  // Monkey-patch Module._resolveFilename so require('@prisma/client') and
  // require('.prisma/client/default') find the copies in extraResources
  const origResolve = (Module as any)._resolveFilename
  ;(Module as any)._resolveFilename = function (request: string, ...args: any[]) {
    if (request === '@prisma/client' || request.startsWith('@prisma/client/')) {
      const target = path.join(resPath, request)
      return origResolve.call(this, target, ...args)
    }
    if (request === '.prisma/client/default' || request === '.prisma/client' || request.startsWith('.prisma/')) {
      const target = path.join(resPath, request)
      return origResolve.call(this, target, ...args)
    }
    return origResolve.call(this, request, ...args)
  }
}

// ─── Env Config ───────────────────────────────────────────────────────────────
const envPath = app.isPackaged
  ? path.join(process.resourcesPath, '.env.production')
  : path.join(app.getAppPath(), '.env')
if (fs.existsSync(envPath)) {
  const envContent = fs.readFileSync(envPath, 'utf-8')
  envContent.split('\n').forEach(line => {
    const [key, ...valueParts] = line.split('=')
    if (key && valueParts.length) {
      process.env[key.trim()] = valueParts.join('=').trim()
    }
  })
}

// ─── Prisma Client ───────────────────────────────────────────────────────────
const { PrismaClient } = require('@prisma/client')
const prisma = new PrismaClient()


// ─── Window ───────────────────────────────────────────────────────────────────
let mainWindow: BrowserWindow | null = null
const VITE_DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    title: 'OptiManage Desktop',
    icon: path.join(__dirname, '../public/icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    show: false,
    backgroundColor: '#f0f5fa',
  })

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(VITE_DEV_SERVER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

app.whenReady().then(() => {
  // ── Monitoring ──────────────────────────────────────────────────────────
  const appVersion = app.getVersion()
  initMonitoring(appVersion)
  logInfo('App starting', { version: appVersion, electron: process.versions.electron, node: process.versions.node, platform: process.platform })

  process.on('uncaughtException', (err) => {
    captureException(err, { type: 'uncaughtException' })
    logError('Uncaught exception', err)
  })
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    captureException(err, { type: 'unhandledRejection' })
    logError('Unhandled rejection', err)
  })

  // Allow camera/mic for the in-app barcode scanner (local app, trusted origin)
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    if (permission === 'media' || permission === 'mediaKeySystem') return callback(true)
    callback(false)
  })
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    if (permission === 'media') return true
    return false
  })

  registerIpcHandlers()
  registerAiHandlers()

  // Seed a default offline user so the app can be used without first going online
  ;(async () => {
    try {
      const d = localCache.getDb()
      const count = (d.prepare('SELECT COUNT(*) as c FROM users').get() as any)?.c || 0
      if (count === 0) {
        const hashedPassword = await bcrypt.hash('admin123', 10)
        const now = new Date().toISOString()
        localCache.cacheUser({
          id: 'local_default_admin',
          email: 'admin@optimanage.local',
          name: 'Offline Admin',
          password: hashedPassword,
          role: 'ADMIN',
          createdAt: now,
          updatedAt: now,
        })
        console.log('[LocalCache] Seeded default offline user: admin@optimanage.local / admin123')
      }
    } catch (err: any) {
      console.warn('[LocalCache] Seed failed:', err?.message || err)
    }
  })()

  // ── Monitoring IPC ──────────────────────────────────────────────────────
  ipcMain.handle('monitoring:timings', async () => getIpcTimings())

  createWindow()

  // ── Auto Update (React UI — no native dialogs) ──────────────────────────
  if (app.isPackaged) {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true

    autoUpdater.setFeedURL({
      provider: 'github',
      owner: 'techvibedz',
      repo: 'optimanage-desktop',
    })

    const sendStatus = (type: string, data?: any) => {
      mainWindow?.webContents.send('updater:status', { type, data })
    }

    autoUpdater.on('checking-for-update', () => {
      console.log('Auto-update: checking...')
      sendStatus('checking-for-update')
    })

    autoUpdater.on('update-available', (info: any) => {
      console.log('Auto-update: update available', info.version)
      sendStatus('update-available', {
        version: info.version,
        releaseDate: info.releaseDate,
        releaseNotes: info.releaseNotes,
      })
    })

    autoUpdater.on('update-not-available', (info: any) => {
      console.log('Auto-update: up to date. Current:', app.getVersion(), 'Latest:', info.version)
      sendStatus('update-not-available', { version: info.version })
    })

    autoUpdater.on('download-progress', (progress: any) => {
      sendStatus('download-progress', {
        percent: progress.percent,
        bytesPerSecond: progress.bytesPerSecond,
        transferred: progress.transferred,
        total: progress.total,
      })
    })

    autoUpdater.on('update-downloaded', (info: any) => {
      console.log('Auto-update: downloaded', info.version)
      sendStatus('update-downloaded', { version: info.version })
    })

    autoUpdater.on('error', (err: any) => {
      console.error('Auto-update error:', err.message)
      sendStatus('error', { message: err.message })
    })

    // Check for updates after 5 seconds (avoid blocking startup)
    setTimeout(() => {
      console.log('Auto-update: initiating check. App version:', app.getVersion())
      autoUpdater.checkForUpdates().catch((err: any) => {
        console.error('Auto-update check failed:', err.message)
      })
    }, 5000)
  }

  // ── Internet Connectivity Monitor ──────────────────────────────────────────
  // Poll net.isOnline() every 3s and push changes to the renderer
  let lastOnlineStatus = true
  const checkConnectivity = () => {
    try {
      const online = net.isOnline()
      if (online !== lastOnlineStatus) {
        lastOnlineStatus = online
        mainWindow?.webContents.send('connectivity:status', online)
        console.log(`[Connectivity] Status changed: ${online ? 'ONLINE' : 'OFFLINE'}`)
        if (online) {
          // Adapter is back — confirm the DB really answers before leaving offline mode.
          probeDb().catch(() => {})
        } else {
          markDbUnreachable()
        }
      }
    } catch { /* ignore */ }
  }
  setInterval(checkConnectivity, 3000)
  // While the DB is unreachable but an adapter is up, keep probing in the
  // background (never on a user request) so we notice when it comes back.
  setInterval(() => {
    if (!dbReachable && syncManager.isOnline()) probeDb().catch(() => {})
  }, 10_000)
  // Initial check after a short delay (let the window load first). Probe
  // before hydrating so an offline start drops to the local cache right away.
  setTimeout(() => {
    checkConnectivity()
    probeDb()
      .then(ok => { if (ok) hydrateCurrentUserCache('app-start-session-restore', true).catch(() => {}) })
      .catch(() => {})
  }, 1000)

  ipcMain.handle('connectivity:check', () => {
    try { return net.isOnline() } catch { return true }
  })

  // ── Sync queue status for the renderer ─────────────────────────────────
  ipcMain.handle('sync:status', () => ({
    pendingItems: currentUser?.id ? syncManager.getQueueLengthForUser(currentUser.id) : syncManager.getQueueLength(),
    quarantinedItems: syncManager.getQuarantineLength(),
    isOnline: isDbAvailable(),
    syncing: syncInProgress,
  }))

  // ── Sync Repair: diagnose what is stuck and why ────────────────────────
  // Returns pending + quarantined items in plain terms, plus, for any payment
  // whose order link is broken, the offline order's details and candidate
  // server orders so the user can relink it (see sync:relinkOrder).
  ipcMain.handle('sync:diagnose', async () => {
    try {
      const uid = currentUser?.id
      const all = [
        ...syncManager.getQueue().map((i: any) => ({ ...i, _q: false })),
        ...syncManager.getQuarantine().map((i: any) => ({ ...i, _q: true })),
      ].filter(i => !i.userId || !uid || i.userId === uid)

      const custName = (c: any) => c ? [c.firstName, c.lastName].filter(Boolean).join(' ').trim() : ''
      const items: any[] = []
      const unresolvedPayments: any[] = []

      for (const it of all) {
        const base = {
          id: it.id, action: it.action, quarantined: it._q,
          reason: it.reason || null, retries: it.retries || 0, createdAt: it.createdAt,
        }
        if (it.action === 'payments:create') {
          const oid = it.payload?.orderId
          const isLocal = typeof oid === 'string' && oid.startsWith('local_')
          const mapping = isLocal ? localCache.getLocalIdMapping(oid) : null
          const resolved = !isLocal || !!mapping
          items.push({ ...base, kind: 'payment', amount: it.payload?.amount, resolved })
          if (isLocal && !mapping) {
            const lo = localCache.getLocalOrder(oid)
            let candidates: any[] = []
            let serverCustomerId: string | null = lo?.customerId || null
            if (typeof serverCustomerId === 'string' && serverCustomerId.startsWith('local_')) {
              serverCustomerId = localCache.getLocalIdMapping(serverCustomerId)
            }
            if (uid && isDbAvailable()) {
              try {
                // Prefer the order's own customer; if the local order row is gone
                // (mapping lost AND record deleted), fall back to recent orders so
                // the user can still pick the right one manually.
                const where: any = serverCustomerId
                  ? { userId: uid, customerId: serverCustomerId }
                  : { userId: uid }
                const rows = await prisma.order.findMany({
                  where,
                  select: { id: true, orderNumber: true, totalPrice: true, createdAt: true, customer: { select: { firstName: true, lastName: true } } },
                  orderBy: { createdAt: 'desc' }, take: serverCustomerId ? 25 : 60,
                })
                candidates = rows.map((r: any) => ({ id: r.id, orderNumber: r.orderNumber, totalPrice: r.totalPrice, createdAt: r.createdAt, customerName: custName(r.customer) }))
              } catch { /* offline — no candidates */ }
            }
            unresolvedPayments.push({
              queueId: it.id, quarantined: it._q, amount: it.payload?.amount,
              paymentMethod: it.payload?.paymentMethod, paymentDate: it.payload?.paymentDate,
              localOrderId: oid,
              localOrder: lo ? { orderNumber: lo.orderNumber, totalPrice: lo.totalPrice, createdAt: lo.createdAt, customerName: custName(lo.customer) } : null,
              candidates,
            })
          }
        } else if (it.action === 'orders:create') {
          const linked = !!localCache.getLocalIdMapping(it.id)
          items.push({ ...base, kind: 'order', orderNumber: it.payload?.orderNumber, resolved: linked })
        } else {
          items.push({ ...base, kind: it.action.split(':')[0], resolved: true })
        }
      }

      return {
        pendingItems: uid ? syncManager.getQueueLengthForUser(uid) : syncManager.getQueueLength(),
        quarantinedItems: syncManager.getQuarantineLength(),
        isOnline: isDbAvailable(),
        items, unresolvedPayments,
      }
    } catch (err: any) {
      return { error: err?.message || String(err) }
    }
  })

  // ── Sync Repair: manually relink an offline order to its server order ───
  // Writes the lost local_→server mapping the user confirmed, re-queues any
  // quarantined items that referenced it, and kicks a sync pass. Never creates
  // or edits an order — it only restores the link.
  ipcMain.handle('sync:relinkOrder', async (_e, params: { localOrderId: string; serverOrderId: string }) => {
    try {
      const { localOrderId, serverOrderId } = params || ({} as any)
      if (!localOrderId || !serverOrderId) return { error: 'Missing localOrderId or serverOrderId' }
      if (isDbAvailable()) {
        const exists = await prisma.order.findUnique({ where: { id: serverOrderId }, select: { id: true } })
        if (!exists) return { error: 'Selected server order no longer exists' }
      }
      localCache.cacheLocalIdMapping(localOrderId, serverOrderId, 'order')
      // Re-queue any quarantined items tied to this order (the order-create itself
      // and any payments pointing at it) so they retry with the restored link.
      let requeued = 0
      for (const q of syncManager.getQuarantine()) {
        if (q.id === localOrderId || (typeof q.payload?.orderId === 'string' && q.payload.orderId === localOrderId)) {
          if (syncManager.requeueFromQuarantine(q.id)) requeued++
        }
      }
      console.log(`[Sync] Relinked ${localOrderId} → ${serverOrderId}; re-queued ${requeued} quarantined item(s)`)
      processSyncQueue()
      return { success: true, requeued }
    } catch (err: any) {
      return { error: err?.message || String(err) }
    }
  })

  // ── Sync Repair: manually discard a stuck item ─────────────────────────
  // Removes a single stuck queue/quarantine item the user has confirmed is fine
  // (record already on the server, or no longer needed). This is the deliberate
  // escape hatch for items that stay stuck but don't actually need to sync —
  // the renderer is responsible for confirming with the user first, and for
  // warning loudly before discarding financial data (payments).
  ipcMain.handle('sync:discardItem', async (_e, params: { id: string; action?: string }) => {
    try {
      const { id, action } = params || ({} as any)
      if (!id) return { error: 'Missing id' }
      const removed = syncManager.discardItem(id, action)
      console.log(`[Sync] Manually discarded ${removed} stuck item(s) for ${id}${action ? ` (${action})` : ''}`)
      return { success: true, removed }
    } catch (err: any) {
      return { error: err?.message || String(err) }
    }
  })

  // ── Sync Repair: force a sync pass now ─────────────────────────────────
  ipcMain.handle('sync:retryNow', async () => {
    // Move everything out of quarantine back into the live queue, then process.
    let requeued = 0
    for (const q of syncManager.getQuarantine()) {
      if (syncManager.requeueFromQuarantine(q.id)) requeued++
    }
    processSyncQueue()
    return { success: true, requeued }
  })

  ipcMain.handle('sync:hydrate', async () => {
    const ok = await hydrateCurrentUserCache('manual-sync-hydrate', true)
    return {
      success: ok,
      pendingItems: currentUser?.id ? syncManager.getQueueLengthForUser(currentUser.id) : syncManager.getQueueLength(),
      isOnline: isDbAvailable(),
    }
  })

  // When connectivity is restored, trigger sync processing
  let syncInProgress = false
  // Heartbeat, refreshed at run start AND after every processed item. The
  // watchdog fires only when a run makes NO per-item progress for the whole
  // window — a long queue legitimately taking minutes must never be declared
  // stuck (the old start-time check did exactly that, and the "recovered"
  // flag let a SECOND concurrent run race the first one → duplicate records).
  let syncHeartbeatAt = 0
  let lastLocalScanAt = 0
  let lastQuarantinePassAt = 0
  const SYNC_WATCHDOG_MS = 180_000

  // Push queue/progress state to the renderer's sync banner.
  const sendSyncStatus = (s: { pendingItems: number; syncing: boolean; done?: number; total?: number }) => {
    mainWindow?.webContents.send('sync:status', { isOnline: isDbAvailable(), ...s })
  }

  async function processSyncQueue() {
    if (syncInProgress) {
      if (syncHeartbeatAt && Date.now() - syncHeartbeatAt > SYNC_WATCHDOG_MS) {
        console.warn(`[Sync] Watchdog: a run made no progress for ${Math.round((Date.now() - syncHeartbeatAt) / 1000)}s — forcing recovery`)
        syncInProgress = false
      } else {
        return
      }
    }
    if (!isDbAvailable()) return
    if (!currentUser) return
    // Safety net that re-queues unsynced local_ rows. Pure SQLite, but it's 8
    // table scans — throttled instead of running on every 5s tick. Failed
    // online writes still enter the queue instantly via addToQueue.
    if (Date.now() - lastLocalScanAt > 60_000) {
      lastLocalScanAt = Date.now()
      try { queueUnsyncedLocalRecords(currentUser.id) } catch (e: any) { console.warn('[Sync] queueUnsyncedLocalRecords failed (continuing):', e?.message || e) }
    }
    // Nothing to sync → not a single DB roundtrip. The old flow probed the DB
    // and re-verified the session every 5 seconds even with an empty queue,
    // which kept the app busy (and laggy) the entire time it was online.
    if (syncManager.getQueueLengthForUser(currentUser.id) === 0) {
      // Quarantined items may have healed (their parent record synced, or the
      // stall passed) — give them a revival pass, but only every 5 minutes:
      // items stuck on genuine data errors must not re-trigger the full
      // pre-flight on every 5s tick.
      if (syncManager.getQuarantineLength() === 0) return
      if (Date.now() - lastQuarantinePassAt < 5 * 60_000) return
      lastQuarantinePassAt = Date.now()
    }
    syncInProgress = true
    syncHeartbeatAt = Date.now()
    let announcedProgress = false
    // The whole body runs inside try/finally so the flag is ALWAYS released —
    // even if any step throws. A leaked flag was the main cause of sync silently
    // wedging and "never syncing" until restart.
    try {
      // Ensure Prisma connection is fresh after offline period.
      // Every pre-flight step is timeout-bounded: a half-open socket after an
      // offline→online flip can make these hang indefinitely, which used to
      // wedge the whole sync until the watchdog fired.
      try { await syncManager.withTimeout(prisma.$connect(), 10_000, 'prisma.$connect') } catch (e: any) {
        console.warn('[Sync] Prisma reconnect failed, skipping sync:', e?.message)
        markDbUnreachable()
        return
      }
      // Verify DB is actually queryable with a lightweight check
      try {
        await syncManager.withTimeout(prisma.$queryRaw`SELECT 1`, 10_000, 'db-probe')
        markDbReachable()
      } catch (e: any) {
        console.warn('[Sync] DB not queryable, skipping sync:', e?.message?.slice(0, 200))
        markDbUnreachable()
        return
      }
      try { await syncManager.withTimeout(repairSessionUserId(), 15_000, 'repairSessionUserId') } catch (e: any) { console.warn('[Sync] repairSessionUserId failed (continuing):', e?.message || e) }
      if (!currentUser) return
      // Resolve the server-side userId ONCE per run. The handlers used to do a
      // prisma.user.findUnique for EVERY queued customer/order — one extra DB
      // roundtrip per item, for a value that cannot change mid-run.
      let runUserId: string = currentUser.id
      if (currentUser.email) {
        try {
          const serverUser: { id: string } | null = await syncManager.withTimeout(
            prisma.user.findUnique({ where: { email: currentUser.email }, select: { id: true } }),
            10_000, 'run userId lookup')
          if (serverUser) runUserId = serverUser.id
          else console.warn(`[Sync] No server user found for email ${currentUser.email}`)
        } catch (e: any) {
          console.warn(`[Sync] userId lookup failed (using session id): ${e?.message || e}`)
        }
      }
      const handlers: Record<string, (payload: any) => Promise<any>> = {
        'customers:create': async (p) => {
          const resolvedUserId = runUserId || p.userId
          if (!resolvedUserId) throw new Error('No userId resolved — cannot sync customer')

          // Idempotency: if a prior attempt already synced this customer
          // (crash or false timeout after the insert landed), adopt instead of
          // creating a duplicate.
          if (p.localId) {
            const alreadySynced = localCache.getLocalIdMapping(p.localId)
            if (alreadySynced) {
              console.log(`[Sync] Customer ${p.localId} already synced → ${alreadySynced}, skipping`)
              localCache.deleteSyncedLocalCustomer(p.localId)
              return { id: alreadySynced }
            }
          }

          const fields: any = cleanCustomerData(p)
          if (fields.dateOfBirth === null) delete fields.dateOfBirth
          fields.userId = resolvedUserId
          // Preserve the original offline creation date — otherwise Prisma's
          // @default(now()) stamps the sync day instead of the creation day.
          if (p.createdAt) fields.createdAt = new Date(p.createdAt)
          // Strip any stale date strings that Prisma might reject
          if (fields.dateOfBirth === '' || fields.dateOfBirth === 'null') delete fields.dateOfBirth

          // Server twin check: the insert may have landed on a previous attempt
          // whose response was lost (timeout), leaving no local mapping. Same
          // name + same millisecond-precision offline creation time = this
          // exact record — adopt it, never insert a second copy.
          if (p.createdAt) {
            const twin = await prisma.customer.findFirst({
              where: { userId: resolvedUserId, firstName: fields.firstName, lastName: fields.lastName, createdAt: new Date(p.createdAt) },
            })
            if (twin) {
              console.log(`[Sync] Customer already on server (${twin.id}), adopting instead of duplicating`)
              localCache.cacheCustomer(twin)
              if (p.localId) {
                localCache.cacheLocalIdMapping(p.localId, twin.id, 'customer')
                localCache.deleteSyncedLocalCustomer(p.localId)
              }
              return twin
            }
          }

          console.log('[Sync] Creating customer with userId:', fields.userId)
          const data = await prisma.customer.create({ data: fields })
          // Cache the synced record right away so offline reads keep working
          // without waiting for a full re-hydrate.
          localCache.cacheCustomer(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'customer')
            localCache.deleteSyncedLocalCustomer(p.localId)
          }
          return data
        },
        'customers:update': async (p) => {
          const data = await prisma.customer.update({ where: { id: p.id }, data: cleanCustomerData(p.updates) })
          localCache.cacheCustomer(data)
          return data
        },
        'customers:delete': (p) => prisma.customer.delete({ where: { id: p.id } }),
        'orders:create': async (p) => {
          // Idempotency: if this offline order was already synced in a prior cycle
          // (e.g. a crash left it in the queue), adopt the existing server record
          // instead of creating a second one with a fresh number.
          if (p.localId) {
            const alreadySynced = localCache.getLocalIdMapping(p.localId)
            if (alreadySynced) {
              console.log(`[Sync] Order ${p.localId} already synced → ${alreadySynced}, skipping`)
              await ensureAdoptedDeposit(alreadySynced, p, runUserId)
              localCache.deleteLocalOrder(p.localId)
              return { id: alreadySynced }
            }
          }
          const picked: any = pickFields(p, ORDER_FIELDS)
          // Preserve the original offline creation date — otherwise Prisma's
          // @default(now()) stamps the sync day instead of the creation day,
          // making orders created offline appear on the day they synced.
          if (p.createdAt) picked.createdAt = new Date(p.createdAt)
          const resolvedUserId = runUserId || picked.userId
          if (!resolvedUserId) throw new Error('No userId resolved — cannot sync order')
          picked.userId = resolvedUserId
          if (typeof picked.customerId === 'string' && picked.customerId.startsWith('local_')) {
            const mappedCustomerId = localCache.getLocalIdMapping(picked.customerId)
            if (mappedCustomerId) picked.customerId = mappedCustomerId
          }
          if (typeof picked.prescriptionId === 'string' && picked.prescriptionId.startsWith('local_')) {
            const mappedPrescriptionId = localCache.getLocalIdMapping(picked.prescriptionId)
            if (mappedPrescriptionId) picked.prescriptionId = mappedPrescriptionId
          }
          // Resolve frame and lens type local_ references to server IDs
          for (const fk of ['frameId', 'lensTypeId', 'vlRightEyeLensTypeId', 'vlLeftEyeLensTypeId', 'vpRightEyeLensTypeId', 'vpLeftEyeLensTypeId']) {
            if (typeof picked[fk] === 'string' && picked[fk].startsWith('local_')) {
              const mapped = localCache.getLocalIdMapping(picked[fk])
              if (mapped) picked[fk] = mapped
            }
          }
          if (typeof picked.customerId === 'string' && picked.customerId.startsWith('local_')) throw new Error(`Unresolved local customer reference: ${picked.customerId}`)
          // If prescription is still local_, try to sync it from local SQLite inline
          if (typeof picked.prescriptionId === 'string' && picked.prescriptionId.startsWith('local_')) {
            const localRx = localCache.getLocalPrescription(picked.prescriptionId)
            if (localRx) {
              const rxFields: any = pickFields({ ...localRx, hasVLData: Boolean(localRx.hasVLData), hasVPData: Boolean(localRx.hasVPData) }, PRESCRIPTION_FIELDS)
              // Resolve prescription's customerId from local_ to server ID
              if (typeof rxFields.customerId === 'string' && rxFields.customerId.startsWith('local_')) {
                const mappedCust = localCache.getLocalIdMapping(rxFields.customerId)
                rxFields.customerId = mappedCust || picked.customerId
              }
              if (localRx.createdAt) rxFields.createdAt = new Date(localRx.createdAt)
              console.log(`[Sync] Inline-syncing prescription ${picked.prescriptionId} for order`)
              const rxResult = await prisma.prescription.create({ data: rxFields })
              localCache.cachePrescription(rxResult)
              localCache.cacheLocalIdMapping(picked.prescriptionId, rxResult.id, 'prescription')
              picked.prescriptionId = rxResult.id
            } else {
              console.warn(`[Sync] Prescription ${picked.prescriptionId} not found locally — creating order without it`)
              picked.prescriptionId = null
            }
          }
          console.log('[Sync] Creating order for userId:', picked.userId, 'customerId:', picked.customerId)
          const depositAmount = Number(picked.depositAmount || 0)
          const frameId = picked.frameId
          const localCustomerId = typeof p.customerId === 'string' && p.customerId.startsWith('local_') ? p.customerId : null
          const localPrescriptionId = typeof p.prescriptionId === 'string' && p.prescriptionId.startsWith('local_') ? p.prescriptionId : null

          // Preserve the order number the user already wrote on the job offline.
          // First check whether that number is already taken on the server:
          //  • same number + same customer  → this order was already synced; adopt it (idempotent).
          //  • same number + different order → genuine collision (e.g. a second device);
          //    keep this order but let the server assign a fresh number so nothing is lost.
          const preferredNumber: string | undefined = picked.orderNumber
          if (preferredNumber) {
            const existingByNumber = await prisma.order.findUnique({
              where: { orderNumber_userId: { orderNumber: preferredNumber, userId: picked.userId } },
              select: { id: true, customerId: true },
            })
            if (existingByNumber) {
              if (existingByNumber.customerId === picked.customerId) {
                console.log(`[Sync] Order ${preferredNumber} already on server (${existingByNumber.id}), adopting`)
                await ensureAdoptedDeposit(existingByNumber.id, p, picked.userId)
                if (p.localId) {
                  localCache.cacheLocalIdMapping(p.localId, existingByNumber.id, 'order')
                  localCache.deleteLocalOrder(p.localId)
                }
                return existingByNumber
              }
              // Number is taken by a DIFFERENT customer's order. Before assuming this
              // is a brand-new order (and creating one under a fresh number), check
              // whether THIS offline order already exists on the server under a
              // changed number — otherwise the old renumber bug would make us create
              // a duplicate. Adopt the twin if found.
              const twin = await findServerOrderTwin({
                userId: picked.userId, customerId: picked.customerId,
                orderNumber: preferredNumber, totalPrice: picked.totalPrice, createdAt: picked.createdAt,
              })
              if (twin) {
                console.log(`[Sync] Offline order matches existing server order ${twin.orderNumber} (${twin.id}) — adopting instead of duplicating`)
                await ensureAdoptedDeposit(twin.id, p, picked.userId)
                if (p.localId) {
                  localCache.cacheLocalIdMapping(p.localId, twin.id, 'order')
                  localCache.deleteLocalOrder(p.localId)
                }
                return twin
              }
              console.warn(`[Sync] Order number ${preferredNumber} is taken by a different order — assigning a fresh number`)
              picked.orderNumber = undefined
            }
          }

          // The deposit is written in the SAME insert as the order (stamped with
          // the order's original creation date so revenue lands on the right
          // day). Two separate writes let a timeout between them leave the
          // order "paid" with no payment record.
          attachDepositPayment(picked, { amount: depositAmount, paymentDate: picked.createdAt || new Date(), createdAt: picked.createdAt, userId: picked.userId })
          const data = await createOrderSafe(picked, { preferredNumber: picked.orderNumber, include: { payments: true } })
          // Cache the synced order immediately — offline reads must not depend
          // on the (now throttled) full re-hydrate.
          localCache.cacheOrder(data)
          for (const pay of (data.payments || [])) localCache.cachePayment(pay)
          if (frameId) {
            await prisma.frame.updateMany({ where: { id: frameId, stock: { gt: 0 } }, data: { stock: { decrement: 1 } } })
          }
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'order')
            localCache.deleteLocalOrder(p.localId)
            if (localPrescriptionId) localCache.deleteSyncedLocalPrescription(localPrescriptionId)
            if (localCustomerId) localCache.deleteSyncedLocalCustomer(localCustomerId)
          }
          return data
        },
        'orders:update': async (p) => {
          const upd: any = pickFields(p.updates, ORDER_FIELDS)
          const totalChanged = upd.totalPrice !== undefined
          // Convert flat relation IDs back to Prisma connect syntax
          for (const rel of ['vlRightEyeLensType', 'vlLeftEyeLensType', 'vpRightEyeLensType', 'vpLeftEyeLensType', 'frame', 'lensType']) {
            const idKey = `${rel}Id`
            if (upd[idKey] !== undefined) {
              upd[rel] = upd[idKey] ? { connect: { id: upd[idKey] } } : { disconnect: true }
              delete upd[idKey]
            }
          }
          const data = await prisma.$transaction(async (tx: any) => {
            const updated = await tx.order.update({ where: { id: p.id }, data: upd })
            // A changed total must move the balance with it (total − Σ payments).
            return totalChanged ? (await recalcServerOrderBalance(tx, p.id)) || updated : updated
          })
          localCache.cacheOrder(data)
          localCache.recalcLocalOrderBalance(p.id, 0, { requirePayments: true })
          return data
        },
        'orders:delete': (p) => prisma.order.delete({ where: { id: p.id } }),
        'prescriptions:create': async (p) => {
          // Idempotency: adopt a previously-synced copy instead of duplicating.
          if (p.localId) {
            const alreadySynced = localCache.getLocalIdMapping(p.localId)
            if (alreadySynced) {
              console.log(`[Sync] Prescription ${p.localId} already synced → ${alreadySynced}, skipping`)
              localCache.deleteSyncedLocalPrescription(p.localId)
              return { id: alreadySynced }
            }
          }
          if (typeof p.customerId === 'string' && p.customerId.startsWith('local_')) {
            const mappedCustomerId = localCache.getLocalIdMapping(p.customerId)
            if (mappedCustomerId) p.customerId = mappedCustomerId
          }
          if (typeof p.customerId === 'string' && p.customerId.startsWith('local_')) throw new Error(`Unresolved local customer reference: ${p.customerId}`)
          const rxData: any = pickFields(p, PRESCRIPTION_FIELDS)
          if (p.createdAt) rxData.createdAt = new Date(p.createdAt)
          // Server twin check: same customer + same millisecond-precision offline
          // creation time = this exact record from a lost-response retry.
          if (p.createdAt && rxData.customerId) {
            const twin = await prisma.prescription.findFirst({
              where: { customerId: rxData.customerId, createdAt: new Date(p.createdAt) },
            })
            if (twin) {
              console.log(`[Sync] Prescription already on server (${twin.id}), adopting instead of duplicating`)
              localCache.cachePrescription(twin)
              if (p.localId) {
                localCache.cacheLocalIdMapping(p.localId, twin.id, 'prescription')
                localCache.deleteSyncedLocalPrescription(p.localId)
              }
              return twin
            }
          }
          const data = await prisma.prescription.create({ data: rxData })
          localCache.cachePrescription(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'prescription')
            localCache.deleteSyncedLocalPrescription(p.localId)
          }
          return data
        },
        'prescriptions:update': (p) => prisma.prescription.update({ where: { id: p.id }, data: pickFields(p.updates, PRESCRIPTION_FIELDS) }),
        'prescriptions:delete': (p) => prisma.prescription.delete({ where: { id: p.id } }),
        'frames:create': async (p) => {
          if (currentUser && p.userId !== currentUser.id) {
            console.warn(`[Sync] Fixing userId in queued frame: ${p.userId} → ${currentUser.id}`)
            p.userId = currentUser.id
          }
          const data = await prisma.frame.create({ data: pickFields(p, FRAME_FIELDS) as any })
          localCache.cacheFrame(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'frame')
            localCache.replaceLocalFrame(p.localId, data.id)
          }
          return data
        },
        'frames:update': (p) => prisma.frame.update({ where: { id: p.id }, data: pickFields(p.updates, FRAME_FIELDS) }),
        'frames:delete': async (p) => {
          await prisma.$transaction([
            prisma.order.updateMany({ where: { frameId: p.id }, data: { frameId: null } }),
            prisma.orderFrame.deleteMany({ where: { frameId: p.id } }),
            prisma.frame.delete({ where: { id: p.id } }),
          ])
        },
        'lensTypes:create': async (p) => {
          if (currentUser && p.userId !== currentUser.id) {
            console.warn(`[Sync] Fixing userId in queued lensType: ${p.userId} → ${currentUser.id}`)
            p.userId = currentUser.id
          }
          const data = await prisma.lensType.create({ data: pickFields(p, LENS_TYPE_FIELDS) as any })
          localCache.cacheLensType(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'lensType')
            localCache.replaceLocalLensType(p.localId, data.id)
          }
          return data
        },
        'lensTypes:update': (p) => prisma.lensType.update({ where: { id: p.id }, data: pickFields(p.updates, LENS_TYPE_FIELDS) }),
        'lensTypes:delete': (p) => prisma.lensType.delete({ where: { id: p.id } }),
        'contactLenses:create': async (p) => {
          if (currentUser && p.userId !== currentUser.id) {
            console.warn(`[Sync] Fixing userId in queued contactLens: ${p.userId} → ${currentUser.id}`)
            p.userId = currentUser.id
          }
          const data = await prisma.contactLens.create({ data: pickFields(p, CONTACT_LENS_FIELDS) as any })
          localCache.cacheContactLens(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'contactLens')
            localCache.deleteLocalContactLens(p.localId)
          }
          return data
        },
        'contactLenses:update': (p) => prisma.contactLens.update({ where: { id: p.id }, data: pickFields(p.updates, CONTACT_LENS_FIELDS) }),
        'contactLenses:delete': (p) => prisma.contactLens.delete({ where: { id: p.id } }),
        'payments:create': async (p) => {
          if (currentUser && p.userId !== currentUser.id) {
            console.warn(`[Sync] Fixing userId in queued payment: ${p.userId} → ${currentUser.id}`)
            p.userId = currentUser.id
          }
          const picked: any = pickFields(p, PAYMENT_FIELDS)
          if (p.createdAt) picked.createdAt = new Date(p.createdAt)
          // Use the stable receiptNumber minted when the payment was created offline.
          // Only mint a fresh one for legacy queue items that predate this fix —
          // never regenerate per attempt, or a retried insert would duplicate money.
          if (!picked.receiptNumber) picked.receiptNumber = `RCT-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          if (typeof picked.orderId === 'string' && picked.orderId.startsWith('local_')) {
            const mappedOrderId = localCache.getLocalIdMapping(picked.orderId)
            if (mappedOrderId) picked.orderId = mappedOrderId
          }
          if (typeof picked.orderId === 'string' && picked.orderId.startsWith('local_')) throw new Error(`Unresolved local order reference: ${picked.orderId}`)
          // Idempotency: if a payment with this receipt already synced (e.g. a prior
          // attempt's insert landed but its response was lost), adopt it instead of
          // inserting a second row and re-applying the balance change.
          const existingPayment = await prisma.payment.findUnique({ where: { receiptNumber: picked.receiptNumber }, select: { id: true } })
          if (existingPayment) {
            console.log(`[Sync] Payment ${picked.receiptNumber} already on server (${existingPayment.id}), adopting`)
            if (p.localId) localCache.deleteLocalPayment(p.localId)
            return existingPayment
          }
          // Insert the payment and adjust the order balance atomically, so a retry
          // can never leave a payment recorded without its balance update (or vice-versa).
          let updatedOrder: any = null
          const data = await prisma.$transaction(async (tx: any) => {
            const created = await tx.payment.create({ data: picked })
            if (picked.orderId) updatedOrder = await recalcServerOrderBalance(tx, picked.orderId, { depositDelta: Number(picked.amount) || 0 })
            return created
          })
          // Keep the local cache consistent without a full re-hydrate: the
          // payment row AND the order's new balance.
          localCache.cachePayment(data)
          if (p.localId) localCache.deleteLocalPayment(p.localId)
          if (updatedOrder) {
            localCache.cacheOrder(updatedOrder)
            // Other offline payments for this order may still be queued — keep
            // the local balance in line with every local payment row.
            localCache.recalcLocalOrderBalance(updatedOrder.id, 0, { requirePayments: true })
          }
          return data
        },
        'payments:delete': async (p) => {
          let updatedOrder: any = null
          await prisma.$transaction(async (tx: any) => {
            const existing = await tx.payment.findUnique({ where: { id: p.id }, select: { orderId: true, amount: true } })
            if (!existing) return // already gone (deleted elsewhere) — nothing to undo
            await tx.payment.delete({ where: { id: p.id } })
            if (existing.orderId) updatedOrder = await recalcServerOrderBalance(tx, existing.orderId, { depositDelta: -(Number(existing.amount) || 0) })
          })
          if (updatedOrder) {
            localCache.cacheOrder(updatedOrder)
            localCache.recalcLocalOrderBalance(updatedOrder.id, 0, { requirePayments: true })
          }
          return { id: p.id }
        },
        'expenses:create': async (p) => {
          if (currentUser && p.userId !== currentUser.id) {
            console.warn(`[Sync] Fixing userId in queued expense: ${p.userId} → ${currentUser.id}`)
            p.userId = currentUser.id
          }
          const fields: any = pickFields(p, EXPENSE_FIELDS)
          if (fields.date && typeof fields.date === 'string') fields.date = new Date(fields.date)
          if (p.createdAt) fields.createdAt = new Date(p.createdAt)
          // Server twin check: same user + amount + millisecond-precision offline
          // creation time = a lost-response retry — adopt, don't duplicate.
          if (p.createdAt && fields.userId) {
            const twin = await prisma.expense.findFirst({
              where: { userId: fields.userId, amount: fields.amount, createdAt: new Date(p.createdAt) },
            })
            if (twin) {
              console.log(`[Sync] Expense already on server (${twin.id}), adopting instead of duplicating`)
              if (p.localId) localCache.deleteLocalExpense(p.localId)
              localCache.cacheExpense(twin)
              return twin
            }
          }
          const data = await prisma.expense.create({ data: fields })
          if (p.localId) localCache.deleteLocalExpense(p.localId)
          localCache.cacheExpense(data)
          return data
        },
        'expenses:update': async (p) => {
          const updates: any = pickFields(p.updates, EXPENSE_FIELDS)
          if (updates.date && typeof updates.date === 'string') updates.date = new Date(updates.date)
          const data = await prisma.expense.update({ where: { id: p.id }, data: updates })
          localCache.cacheExpense(data)
          return data
        },
        'expenses:delete': (p) => prisma.expense.delete({ where: { id: p.id } }),
        'settings:update': (p) => prisma.setting.update({ where: { userId: p.userId }, data: p.updates }),
        // ── Users (admin edits made offline) ──
        'users:create': async (p) => {
          const existing = await prisma.user.findUnique({ where: { email: p.email } })
          if (existing) console.log(`[Sync] User ${p.email} already on server (${existing.id}), adopting`)
          const data = existing || await prisma.user.create({ data: { email: p.email, name: p.name, password: p.password, role: p.role || 'ASSISTANT' } })
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'user')
            localCache.deleteLocalUser(p.localId)
          }
          localCache.cacheUser(data)
          return { id: data.id }
        },
        'users:update': async (p) => {
          const data = await prisma.user.update({ where: { id: p.id }, data: pickFields(p.updates, USER_UPDATE_FIELDS) })
          localCache.cacheUser(data)
          return { id: data.id }
        },
        'users:delete': async (p) => {
          await prisma.user.deleteMany({ where: { id: p.id } })
          return { id: p.id }
        },
        // ── Lens price list ──
        'lensPrices:create': async (p) => {
          if (p.localId) {
            const alreadySynced = localCache.getLocalIdMapping(p.localId)
            if (alreadySynced) {
              localCache.deleteLocalLensPrice(p.localId)
              return { id: alreadySynced }
            }
          }
          const fields: any = cleanLensPriceData(p)
          fields.userId = runUserId || fields.userId
          if (p.createdAt) fields.createdAt = new Date(p.createdAt)
          // Lost-response retry: same user + type + power + ms-precision creation time.
          if (p.createdAt) {
            const twin = await prisma.lensPrice.findFirst({ where: { userId: fields.userId, lensType: fields.lensType, power: fields.power, createdAt: new Date(p.createdAt) } })
            if (twin) {
              localCache.cacheLensPrice(twin)
              if (p.localId) { localCache.cacheLocalIdMapping(p.localId, twin.id, 'lensPrice'); localCache.deleteLocalLensPrice(p.localId) }
              return twin
            }
          }
          const data = await prisma.lensPrice.create({ data: fields })
          localCache.cacheLensPrice(data)
          if (p.localId) {
            localCache.cacheLocalIdMapping(p.localId, data.id, 'lensPrice')
            localCache.deleteLocalLensPrice(p.localId)
          }
          return data
        },
        'lensPrices:update': async (p) => {
          const data = await prisma.lensPrice.update({ where: { id: p.id }, data: cleanLensPriceData(p.updates) })
          localCache.cacheLensPrice(data)
          return data
        },
        'lensPrices:delete': async (p) => {
          await prisma.lensPrice.deleteMany({ where: { id: p.id } })
          return { id: p.id }
        },
      }
      // Heal links that the old buggy sync lost: re-establish local_→server order
      // mappings so orphaned offline payments can resolve their order. Conservative
      // (only links on a confident match); never creates or edits an order.
      if (currentUser?.id) {
        try { await syncManager.withTimeout(reconcileOrphanedOrderRefs(currentUser.id), 30_000, 'reconcileOrphanedOrderRefs') }
        catch (e: any) { console.warn('[Sync] Reconcile pass failed:', e?.message || e) }
      }
      const count = await syncManager.processQueue(handlers, localCache.getAllLocalIdMappings(), currentUser?.id,
        (done, total) => {
          // Heartbeat (keeps the watchdog honest) + live progress for the banner.
          syncHeartbeatAt = Date.now()
          announcedProgress = true
          sendSyncStatus({ pendingItems: Math.max(0, total - done), syncing: done < total, done, total })
        })
      if (count > 0) {
        console.log(`[Sync] Processed ${count} queued items`)
        // Handlers cache every synced record locally as they go, so the full
        // re-hydrate is only background reconciliation now. It used to run
        // unconditionally after EVERY pass (full data re-download + cache
        // rewrite on the main process) — the main cause of the app freezing
        // during sync. hydrateCurrentUserCache throttles to one run per 30s.
        hydrateCurrentUserCache('post-sync').catch(() => {})
      }
    } catch (err: any) {
      console.warn('[Sync] Queue processing failed:', err?.message || err)
    } finally {
      syncInProgress = false
      // Close out the banner with the real remaining count (run may have aborted early).
      if (announcedProgress) {
        sendSyncStatus({
          pendingItems: currentUser?.id ? syncManager.getQueueLengthForUser(currentUser.id) : syncManager.getQueueLength(),
          syncing: false,
        })
      }
    }
  }
  setInterval(processSyncQueue, 5000)

  // ── Mobile Scanner Bridge ──────────────────────────────────────────────────
  // Lightweight WebSocket server (Node `ws`) bound to the LAN so an Expo
  // companion app on a phone can stream scanned barcodes into this Electron
  // app. Pairing is one-shot via QR code: the renderer reads
  // `mobileScanner:getPairingInfo`, displays a QR with `ws://<lan-ip>:8765/?token=<rand>`,
  // and the phone connects to that URL. Anything else is rejected.
  //
  // The pairing token is persisted to `userData/mobile-scanner.json` so phones
  // remain paired across desktop restarts; rotating it via the modal kicks
  // every client and writes a fresh token.
  const MOBILE_SCANNER_PORT = 8765
  // Per-client scan rate cap (sliding 1-second window).
  const SCAN_RATE_LIMIT = 12
  const tokenFile = path.join(app.getPath('userData'), 'mobile-scanner.json')

  const loadOrCreateToken = (): string => {
    try {
      if (fs.existsSync(tokenFile)) {
        const raw = fs.readFileSync(tokenFile, 'utf8')
        const parsed = JSON.parse(raw) as { token?: string }
        if (parsed.token && /^[a-f0-9]{8,64}$/i.test(parsed.token)) {
          console.log('[MobileScanner] Loaded persisted pairing token')
          return parsed.token
        }
      }
    } catch (err: any) {
      console.warn('[MobileScanner] Failed to read token file:', err.message)
    }
    const fresh = crypto.randomBytes(8).toString('hex')
    try {
      fs.writeFileSync(tokenFile, JSON.stringify({ token: fresh }), 'utf8')
      console.log('[MobileScanner] Generated and persisted new pairing token')
    } catch (err: any) {
      console.warn('[MobileScanner] Failed to persist token (will use in-memory only):', err.message)
    }
    return fresh
  }

  const writeToken = (token: string): void => {
    try { fs.writeFileSync(tokenFile, JSON.stringify({ token }), 'utf8') }
    catch (err: any) { console.warn('[MobileScanner] Failed to persist token:', err.message) }
  }

  let mobileScannerToken = loadOrCreateToken()
  let mobileScannerServerError: string | null = null
  // Track per-client scan timestamps for rate limiting.
  const scanWindow = new WeakMap<WebSocket, number[]>()
  const mobileScannerClients = new Set<WebSocket>()

  const getLanIPv4 = (): string => {
    const VIRTUAL_PATTERNS = /vmware|virtualbox|docker|hyper-v|vethernet|bluetooth|teredo|tap-windows|wintun|zerotier|tailscale|nordlynx|pangp|loopback|tunnel|pseudo/i
    const PREFERRED_PATTERNS = /wi-fi|wifi|wlan|ethernet|eth|local area/i

    const ifaces = os.networkInterfaces()
    const candidates: { name: string; address: string; preferred: boolean }[] = []

    for (const [name, list] of Object.entries(ifaces)) {
      if (!list) continue
      if (VIRTUAL_PATTERNS.test(name)) continue // skip virtual adapters
      const preferred = PREFERRED_PATTERNS.test(name)
      for (const net of list) {
        const isV4 = (net.family as any) === 'IPv4' || (net.family as any) === 4
        if (isV4 && !net.internal && net.address && !net.address.startsWith('127.')) {
          candidates.push({ name, address: net.address, preferred })
        }
      }
    }

    // Prefer real hardware (Wi-Fi/Ethernet), then fall back to any non-virtual.
    const preferred = candidates.find((c) => c.preferred)
    if (preferred) return preferred.address
    if (candidates.length > 0) return candidates[0].address
    return '127.0.0.1'
  }

  const broadcastClientCount = () => {
    mainWindow?.webContents.send('mobileScanner:clientChange', mobileScannerClients.size)
  }

  const wss = new WebSocketServer({ host: '0.0.0.0', port: MOBILE_SCANNER_PORT })
  wss.on('connection', (ws, req) => {
    // Validate ?token= query parameter against the active token.
    let providedToken = ''
    try {
      const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`)
      providedToken = url.searchParams.get('token') || ''
    } catch { providedToken = '' }

    if (providedToken !== mobileScannerToken) {
      console.log('[MobileScanner] Rejected connection: bad token')
      try { ws.close(4001, 'invalid token') } catch { /* ignore */ }
      return
    }

    mobileScannerClients.add(ws)
    scanWindow.set(ws, [])
    console.log(`[MobileScanner] Client paired (${mobileScannerClients.size} total)`)
    broadcastClientCount()

    ws.on('message', (raw) => {
      let msg: any
      try { msg = JSON.parse(raw.toString()) } catch { return }
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'ping') {
        try { ws.send(JSON.stringify({ type: 'pong', t: Date.now() })) } catch { /* ignore */ }
        return
      }

      if (msg.type === 'hello') {
        console.log('[MobileScanner] Hello from', msg.client || 'unknown', 'v' + (msg.version || '?'))
        try { ws.send(JSON.stringify({ type: 'welcome', server: 'optimanage-desktop', version: app.getVersion() })) } catch { /* ignore */ }
        return
      }

      if (msg.type === 'scan' && typeof msg.value === 'string') {
        const value = msg.value.trim()
        if (value.length === 0 || value.length > 64) return

        // Per-client sliding-window rate limit.
        const now = Date.now()
        const window = scanWindow.get(ws) || []
        const recent = window.filter((t) => now - t < 1000)
        if (recent.length >= SCAN_RATE_LIMIT) {
          console.warn('[MobileScanner] Scan rate limit hit, dropping value:', value)
          try { ws.send(JSON.stringify({ type: 'rate_limited' })) } catch { /* ignore */ }
          return
        }
        recent.push(now)
        scanWindow.set(ws, recent)

        console.log('[MobileScanner] Scan:', value)
        mainWindow?.webContents.send('mobileScanner:scan', value)
        try { ws.send(JSON.stringify({ type: 'ack', value })) } catch { /* ignore */ }
        return
      }
    })

    ws.on('close', () => {
      mobileScannerClients.delete(ws)
      scanWindow.delete(ws)
      console.log(`[MobileScanner] Client disconnected (${mobileScannerClients.size} remaining)`)
      broadcastClientCount()
    })

    ws.on('error', (err) => {
      console.warn('[MobileScanner] Client error:', err.message)
    })
  })
  wss.on('error', (err: any) => {
    console.error('[MobileScanner] Server error:', err.message)
    if (err && err.code === 'EADDRINUSE') {
      mobileScannerServerError = `Le port ${MOBILE_SCANNER_PORT} est déjà utilisé par une autre application.`
    } else {
      mobileScannerServerError = err.message || 'Erreur du serveur scanner mobile.'
    }
    mainWindow?.webContents.send('mobileScanner:serverError', mobileScannerServerError)
  })
  wss.on('listening', () => {
    mobileScannerServerError = null
    console.log(`[MobileScanner] WebSocket server listening on 0.0.0.0:${MOBILE_SCANNER_PORT}`)
  })

  // Kick all paired clients (forces re-pairing) — used by the "Regenerate" button.
  const kickAllMobileClients = (reason = 'token rotated') => {
    for (const c of mobileScannerClients) {
      try { c.close(4001, reason) } catch { /* ignore */ }
    }
    mobileScannerClients.clear()
    broadcastClientCount()
  }

  const buildPairingInfo = () => {
    const ip = getLanIPv4()
    console.log(`[MobileScanner] Pairing URL uses IP: ${ip}`)
    return {
      url: `ws://${ip}:${MOBILE_SCANNER_PORT}/?token=${mobileScannerToken}`,
      lanIp: ip,
      port: MOBILE_SCANNER_PORT,
      token: mobileScannerToken,
      connectedDevices: mobileScannerClients.size,
      serverError: mobileScannerServerError,
    }
  }

  ipcMain.handle('mobileScanner:getPairingInfo', () => buildPairingInfo())

  ipcMain.handle('mobileScanner:regenerateToken', () => {
    mobileScannerToken = crypto.randomBytes(8).toString('hex')
    writeToken(mobileScannerToken)
    kickAllMobileClients('token rotated')
    return buildPairingInfo()
  })

  // Stop the WS server on quit so the port isn't left half-bound.
  app.on('before-quit', () => {
    try { kickAllMobileClients('app quitting') } catch { /* ignore */ }
    try { wss.close() } catch { /* ignore */ }
  })

  // Updater IPC handlers — registered always (stubs in dev, real in production)
  ipcMain.handle('updater:check', async () => {
    if (!app.isPackaged) return { success: true }
    try {
      await autoUpdater.checkForUpdates()
      return { success: true }
    } catch (err: any) {
      return { error: err.message }
    }
  })

  ipcMain.handle('updater:download', async () => {
    if (!app.isPackaged) return { success: true }
    try {
      await autoUpdater.downloadUpdate()
      return { success: true }
    } catch (err: any) {
      return { error: err.message }
    }
  })

  ipcMain.handle('updater:install', () => {
    if (!app.isPackaged) return
    autoUpdater.quitAndInstall()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// ─── Native Print (A5 page size) ────────────────────────────────────────────
ipcMain.handle('print:slip', async () => {
  if (!mainWindow) return { error: 'No window' }
  return new Promise((resolve) => {
    mainWindow!.webContents.print({
      silent: false,
      printBackground: true,
      pageSize: { width: 148000, height: 210000 }, // A5 in microns
      margins: { marginType: 'none' },
      // ponytail: no dpi override. 300 dpi forces Chromium to rasterize every
      // non-vector bit (the base64 logo — rendered twice on the slip — and the
      // transform:scale half-pages) into a ~4.3M-px/page bitmap, which is what
      // made the slip crawl on low-end PCs while the vector-only facture flew.
      // Letting the driver use its native resolution keeps text/barcode vector
      // (still crisp) and cuts the raster payload ~10x. Raise back if the logo
      // ever looks too soft — but downscale the stored logo instead.
    }, (success, failureReason) => {
      if (success) resolve({ success: true })
      else resolve({ error: failureReason || 'Print cancelled' })
    })
  })
})

// ─── Persistent Session ──────────────────────────────────────────────────────
const sessionPath = path.join(app.getPath('userData'), 'session.json')

function loadSession(): { id: string; email: string; name: string; role: string } | null {
  try {
    if (fs.existsSync(sessionPath)) {
      const data = JSON.parse(fs.readFileSync(sessionPath, 'utf-8'))
      if (data?.id && data?.email) return data
    }
  } catch { /* ignore corrupt file */ }
  return null
}

function saveSession(user: { id: string; email: string; name: string; role: string } | null) {
  try {
    if (user) {
      fs.writeFileSync(sessionPath, JSON.stringify(user), 'utf-8')
    } else if (fs.existsSync(sessionPath)) {
      fs.unlinkSync(sessionPath)
    }
  } catch { /* ignore write errors */ }
}

let currentUser = loadSession()
const HYDRATE_MIN_INTERVAL_MS = 5 * 60_000
const HYDRATE_TIMEOUT_MS = 120_000
let lastHydrateAt = 0
let hydrateInProgress = false
const balancesReconciledFor = new Set<string>()
let dbReachable = true
let lastDbFailAt = 0

// net.isOnline() only says a network adapter is up — on Windows that stays
// true on Wi-Fi without internet, with a VPN or a virtual adapter. Once a DB
// call fails we therefore stay on the local cache until a background probe
// (below) actually reaches the database. The old rule re-tried the cloud on
// the next user request every 15s, so offline lists kept stalling for the
// full query timeout before falling back to the local cache.
function isDbAvailable(): boolean {
  if (!syncManager.isOnline()) return false
  return dbReachable
}

function markDbUnreachable() {
  const wasReachable = dbReachable
  dbReachable = false
  lastDbFailAt = Date.now()
  if (wasReachable) {
    mainWindow?.webContents.send('connectivity:status', false)
  }
}

function markDbReachable() {
  const wasReachable = dbReachable
  dbReachable = true
  if (!wasReachable) {
    mainWindow?.webContents.send('connectivity:status', true)
  }
}

const DB_PROBE_TIMEOUT_MS = 4_000
// Upper bounds for ONLINE reads (writes are never timed out — a write that
// commits after we gave up would be duplicated by the offline queue). Without
// these, a connection that dies mid-request hangs the page until the OS TCP
// timeout; with them the handler falls back to the local cache.
const READ_TIMEOUT_MS = 8_000
const REPORT_TIMEOUT_MS = 15_000 // dashboard / profit aggregates over many rows
let dbProbeInFlight: Promise<boolean> | null = null

// Cheap round-trip to the cloud DB. The only thing that brings the app back
// online after markDbUnreachable(), so user-facing reads never pay for it.
function probeDb(): Promise<boolean> {
  if (dbProbeInFlight) return dbProbeInFlight
  dbProbeInFlight = (async () => {
    if (!syncManager.isOnline()) return false
    try {
      await syncManager.withTimeout(prisma.$queryRaw`SELECT 1`, DB_PROBE_TIMEOUT_MS, 'db:probe')
      const cameBack = !dbReachable
      markDbReachable()
      if (cameBack) {
        console.log(`[Connectivity] Database reachable again after ${Math.round((Date.now() - lastDbFailAt) / 1000)}s`)
        // Back after an outage → refresh now; other devices may have changed data.
        hydrateCurrentUserCache('db-reachable', true).catch(() => {})
      }
      return true
    } catch (err: any) {
      if (isNetworkError(err)) markDbUnreachable()
      else markDbReachable() // DB answered (e.g. with an error) → it is reachable
      return dbReachable
    } finally {
      dbProbeInFlight = null
    }
  })()
  return dbProbeInFlight
}

async function hydrateCurrentUserCache(reason: string, force = false): Promise<boolean> {
  if (!currentUser) return false
  // Not just the adapter: a hydrate against an unreachable DB hangs 9 queries
  // and holds Prisma's connections, which then delays every later request.
  if (!isDbAvailable()) return false
  const now = Date.now()
  // A hydrate re-downloads the user's ENTIRE dataset (every customer, order,
  // payment, prescription…) and rewrites the SQLite mirror on the main
  // process. Online handlers already cache each record they read or sync, so
  // background refreshes only need to run occasionally — not every 30s, which
  // with the dashboard + post-sync triggers meant near-constant re-downloads.
  if (!force && (hydrateInProgress || now - lastHydrateAt < HYDRATE_MIN_INTERVAL_MS)) return false
  hydrateInProgress = true
  try {
    console.log(`[LocalCache] Hydrating cache (${reason}) for user ${currentUser.id}`)
    // Bounded so a connection that dies mid-download can't leave
    // hydrateInProgress stuck (which blocked every later hydrate).
    const uid = currentUser.id
    const { skipIds, recalcOrderIds } = pendingQueueState(uid)
    await syncManager.withTimeout(localCache.hydrateCache(prisma, uid, {
      skipIds,
      recalcOrderIds,
      // Heal drifted server balances once per session per user (cheap: uses
      // the rows the hydrate already downloaded).
      beforeWrite: async (orders, payments) => {
        if (balancesReconciledFor.has(uid)) return
        await reconcileServerBalances(orders, payments)
        balancesReconciledFor.add(uid)
      },
    }), HYDRATE_TIMEOUT_MS, 'hydrateCache')
    lastHydrateAt = Date.now()
    mainWindow?.webContents.send('sync:status', {
      pendingItems: currentUser?.id ? syncManager.getQueueLengthForUser(currentUser.id) : syncManager.getQueueLength(),
      isOnline: true,
    })
    return true
  } catch (err: any) {
    console.warn(`[LocalCache] Hydrate failed (${reason}):`, err?.message || err)
    return false
  } finally {
    hydrateInProgress = false
  }
}

async function repairSessionUserId(): Promise<boolean> {
  if (!currentUser?.email || !syncManager.isOnline()) return false
  try {
    console.log(`[Session] Checking server for user: email="${currentUser.email}", id="${currentUser.id}"`)
    let serverUser = await prisma.user.findUnique({ where: { email: currentUser.email } })
    if (!serverUser) {
      console.warn(`[Session] User not found by email "${currentUser.email}". Trying by id...`)
      serverUser = await prisma.user.findUnique({ where: { id: currentUser.id } })
    }
    if (!serverUser) {
      console.warn(`[Session] User not found on server (email: ${currentUser.email}, id: ${currentUser.id}). Forcing logout.`)
      console.warn(`[Session] Please log in with valid Supabase credentials at the login screen.`)
      currentUser = null
      saveSession(null)
      mainWindow?.webContents.send('auth:logged-out')
      return false
    }
    if (serverUser.id !== currentUser.id || serverUser.email !== currentUser.email) {
      console.warn(`[Session] Repairing session: id ${currentUser.id}→${serverUser.id}, email ${currentUser.email}→${serverUser.email}`)
      currentUser = { id: serverUser.id, email: serverUser.email, name: serverUser.name, role: serverUser.role }
      saveSession(currentUser)
      localCache.cacheUser(serverUser)
      return true
    }
    return false
  } catch (err: any) {
    console.warn(`[Session] repairSessionUserId failed:`, err?.message || err)
    if (isNetworkError(err)) markDbUnreachable()
    return false
  }
}

// Throw if the logged-in user is not an admin. Account management (create/edit/
// delete users) is the one privilege boundary enforced in the main process —
// the renderer's role-based hiding is cosmetic and bypassable from devtools.
// After a user account is edited: if it's the logged-in account, refresh the
// session (sidebar name, offline login) and tell the renderer.
function applySelfUpdate(id: string, data: any) {
  if (!currentUser || currentUser.id !== id || !data) return
  currentUser = { ...currentUser, name: data.name ?? currentUser.name, email: data.email ?? currentUser.email, role: data.role ?? currentUser.role }
  saveSession(currentUser)
  mainWindow?.webContents.send('auth:user-updated', currentUser)
}

function assertAdmin(): void {
  if (currentUser?.role !== 'ADMIN') {
    const err: any = new Error('Not authorized — administrator role required')
    err._forbidden = true
    throw err
  }
}

/**
 * Whitelist: picks only the allowed fields from an input object.
 * Used by create/update handlers to strip unknown fields (id, createdAt,
 * updatedAt, relations, etc.) that would otherwise cause Prisma
 * "Unknown argument" errors when clients send the whole record back.
 */
function pickFields<T extends Record<string, any>>(input: any, allowed: readonly (keyof T)[]): Partial<T> {
  if (!input || typeof input !== 'object') return {}
  const out: any = {}
  for (const key of allowed) {
    if (input[key as string] !== undefined) out[key] = input[key as string]
  }
  return out
}

// Allowed fields per model (mirror the Prisma schema writable columns)
const FRAME_FIELDS = ['brand', 'model', 'color', 'size', 'cost', 'sellingPrice', 'stock', 'userId'] as const
const LENS_TYPE_FIELDS = ['name', 'category', 'material', 'index', 'baseCost', 'priceRanges', 'sellingPrice', 'stock', 'reorderThreshold', 'supplierName', 'supplierContact', 'userId'] as const
const CONTACT_LENS_FIELDS = ['brand', 'model', 'price', 'cost', 'userId'] as const
const CUSTOMER_FIELDS = ['firstName', 'lastName', 'email', 'phone', 'dateOfBirth', 'address', 'insuranceProvider', 'insurancePolicyNumber', 'insuranceCoverageDetails', 'notes', 'userId'] as const
const PRESCRIPTION_FIELDS = ['customerId', 'examinationDate', 'doctorName', 'doctorLicense', 'pupillaryDistance', 'readingDistance', 'expirationDate', 'notes', 'hasVLData', 'hasVPData', 'vlLeftEyeAxis', 'vlLeftEyeCylinder', 'vlLeftEyePrism', 'vlLeftEyeSphere', 'vlRightEyeAxis', 'vlRightEyeCylinder', 'vlRightEyePrism', 'vlRightEyeSphere', 'vpLeftEyeAxis', 'vpLeftEyeCylinder', 'vpLeftEyePrism', 'vpLeftEyeSphere', 'vpRightEyeAxis', 'vpRightEyeCylinder', 'vpRightEyePrism', 'vpRightEyeSphere', 'vpLeftEyeAdd', 'vpRightEyeAdd'] as const
const ORDER_FIELDS = ['orderNumber', 'customerId', 'prescriptionId', 'frameId', 'lensTypeId', 'vlRightEyeLensTypeId', 'vlLeftEyeLensTypeId', 'vpRightEyeLensTypeId', 'vpLeftEyeLensTypeId', 'framePrice', 'vlRightEyeLensPrice', 'vlLeftEyeLensPrice', 'vpRightEyeLensPrice', 'vpLeftEyeLensPrice', 'basePrice', 'addonsPrice', 'totalPrice', 'orderCost', 'contactLensItems', 'depositAmount', 'balanceDue', 'status', 'expectedCompletionDate', 'actualCompletionDate', 'customerNotes', 'technicalNotes', 'userId', 'vlLeftEyeLensQuantity', 'vlRightEyeLensQuantity', 'vpLeftEyeLensQuantity', 'vpRightEyeLensQuantity'] as const
const PAYMENT_FIELDS = ['orderId', 'amount', 'paymentMethod', 'paymentDate', 'receiptNumber', 'reference', 'description', 'type', 'userId'] as const
const EXPENSE_FIELDS = ['description', 'amount', 'category', 'date', 'notes', 'userId'] as const
const LENS_PRICE_FIELDS = ['lensType', 'power', 'price', 'notes', 'sortOrder', 'userId'] as const
const USER_UPDATE_FIELDS = ['name', 'email', 'role', 'password'] as const

// Normalise customer create/update data the same way for the online write, the
// offline cache and the queued sync replay. Offline edits used to be queued
// raw: an empty email ('') or a date-only dateOfBirth ('1990-05-01') made the
// replayed prisma.customer.update throw a validation error on every attempt,
// so after 20 retries the edit (e.g. a renamed customer) was silently dropped.
function cleanCustomerData(input: any): any {
  const clean: any = pickFields(input, CUSTOMER_FIELDS)
  for (const key of ['email', 'phone', 'address', 'notes', 'insuranceProvider', 'insurancePolicyNumber', 'insuranceCoverageDetails']) {
    if (clean[key] === '') clean[key] = null
  }
  if (typeof clean.firstName === 'string') clean.firstName = clean.firstName.trim()
  if (typeof clean.lastName === 'string') clean.lastName = clean.lastName.trim()
  if ('dateOfBirth' in clean) {
    const v = clean.dateOfBirth
    if (v === '' || v === undefined || v === 'null') delete clean.dateOfBirth
    else if (v === null) clean.dateOfBirth = null
    else {
      const dt = v instanceof Date ? v : new Date(v)
      if (Number.isNaN(dt.getTime())) delete clean.dateOfBirth
      else clean.dateOfBirth = dt
    }
  }
  return clean
}

// Same normalisation for lens price rows.
function cleanLensPriceData(input: any): any {
  const clean: any = pickFields(input, LENS_PRICE_FIELDS)
  if (typeof clean.lensType === 'string') clean.lensType = clean.lensType.trim()
  if (typeof clean.power === 'string') clean.power = clean.power.trim()
  if (clean.price !== undefined) clean.price = Number(clean.price) || 0
  if (clean.sortOrder !== undefined) clean.sortOrder = Math.trunc(Number(clean.sortOrder) || 0)
  if (clean.notes === '') clean.notes = null
  return clean
}

// Server twin of localCache.recalcLocalOrderBalance: balanceDue is recomputed
// as totalPrice − Σ payment rows (electron/balance.ts) on every payment
// add/delete and total change, inside the caller's transaction, from a FRESH
// read of the payments. An order with no payment rows is unpaid.
// depositAmount keeps its existing meaning (the web/mobile apps use it as the
// first deposit): it only moves by depositDelta, and is cleared when no
// payment rows are left.
async function recalcServerOrderBalance(tx: any, orderId: string, opts: { depositDelta?: number } = {}): Promise<any> {
  if (!orderId) return null
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { totalPrice: true, depositAmount: true } })
  if (!order) return null
  const agg = await tx.payment.aggregate({ where: { orderId }, _sum: { amount: true }, _count: { _all: true } })
  const count = agg?._count?._all || 0
  const r = computeOrderBalance({
    totalPrice: order.totalPrice, depositAmount: order.depositAmount,
    paidSum: Number(agg?._sum?.amount || 0), paymentCount: count,
    depositDelta: opts.depositDelta,
  })
  const data: any = { balanceDue: r.balanceDue }
  if (opts.depositDelta || (count === 0 && Number(order.depositAmount || 0) !== 0)) data.depositAmount = r.depositAmount
  return tx.order.update({ where: { id: orderId }, data })
}

// New order id generated client-side, so the deposit payment (receipt
// DEP-<orderId>) can be created in the SAME insert as the order. The order and
// its deposit were two separate writes: a connection drop (or a sync timeout +
// retry) between them left orders "paid" with no payment record.
function newOrderId(): string {
  return `c${Date.now().toString(36)}${crypto.randomBytes(8).toString('hex')}`
}

function attachDepositPayment(createData: any, deposit: { amount: number; paymentDate: Date | string; createdAt?: Date | string; userId?: string | null }) {
  if (!(Number(deposit.amount) > 0)) return
  if (!createData.id) createData.id = newOrderId()
  createData.payments = {
    create: [{
      amount: Number(deposit.amount),
      paymentMethod: 'cash',
      receiptNumber: `DEP-${createData.id}`,
      reference: 'Initial deposit',
      paymentDate: new Date(deposit.paymentDate),
      ...(deposit.createdAt ? { createdAt: new Date(deposit.createdAt) } : {}),
      ...(deposit.userId ? { userId: deposit.userId } : {}),
    }],
  }
}

// Adopting an order that a previous sync attempt already created: if that
// attempt died before writing the deposit, write it now (only when the order
// has no payments at all — otherwise the deposit is already there or the
// order has since been paid some other way).
async function ensureAdoptedDeposit(orderId: string, p: any, userId: string): Promise<void> {
  const amount = Number(p?.depositAmount || 0)
  if (!orderId || !(amount > 0)) return
  const updated = await prisma.$transaction(async (tx: any) => {
    const count = await tx.payment.count({ where: { orderId } })
    if (count > 0) return null
    const when = p.createdAt ? new Date(p.createdAt) : new Date()
    await tx.payment.create({ data: { orderId, amount, paymentMethod: 'cash', receiptNumber: `DEP-${orderId}`, reference: 'Initial deposit', paymentDate: when, createdAt: when, userId } })
    return recalcServerOrderBalance(tx, orderId)
  })
  if (updated) {
    console.log(`[Sync] Restored missing deposit (${amount}) on adopted order ${updated.orderNumber}`)
    localCache.cacheOrder(updated)
  }
}

// Ids of records with pending (unsynced) local changes for a user, so a
// background hydrate doesn't overwrite them with the older server copy, plus
// the orders whose balance depends on a pending payment change.
function pendingQueueState(userId: string): { skipIds: Set<string>; recalcOrderIds: Set<string> } {
  const skipIds = new Set<string>()
  const recalcOrderIds = new Set<string>()
  for (const it of syncManager.getQueue()) {
    if (it.userId && it.userId !== userId) continue
    if (it.id) skipIds.add(it.id)
    if (it.payload?.id) skipIds.add(it.payload.id)
    if (it.action.startsWith('payments:') && typeof it.payload?.orderId === 'string') recalcOrderIds.add(it.payload.orderId)
  }
  return { skipIds, recalcOrderIds }
}

// Fix server orders whose stored balance doesn't match their payment rows:
//  • the old payment-delete bug (payment gone, balance never restored), and
//  • orders whose deposit payment was never written (shown "Paid" with an
//    empty payment history) — with no payment rows they are unpaid.
// Candidates come from the rows a hydrate already downloaded; each one is
// re-checked against a FRESH read inside a transaction before it's changed
// (the parallel downloads aren't one snapshot), and orders touched in the
// last 10 minutes are left alone so an in-flight create/sync can finish.
async function reconcileServerBalances(orders: any[], payments: any[]): Promise<number> {
  const sums = new Map<string, number>()
  for (const p of payments) {
    if (!p.orderId) continue
    sums.set(p.orderId, (sums.get(p.orderId) || 0) + Number(p.amount || 0))
  }
  const recentCutoff = Date.now() - 10 * 60_000
  let fixed = 0
  for (const o of orders) {
    const paid = sums.get(o.id) || 0
    const balance = Math.max(0, Number(o.totalPrice || 0) - paid)
    if (Math.abs(Number(o.balanceDue || 0) - balance) < 0.01) continue
    if (new Date(o.updatedAt || 0).getTime() > recentCutoff) continue
    try {
      const updated = await prisma.$transaction((tx: any) => recalcServerOrderBalance(tx, o.id))
      if (updated) {
        o.balanceDue = updated.balanceDue
        o.depositAmount = updated.depositAmount
        o.updatedAt = updated.updatedAt
        fixed++
        console.log(`[Reconcile] ${o.orderNumber}: balance → ${updated.balanceDue}`)
      }
    } catch (e: any) {
      console.warn(`[Reconcile] Could not fix balance of ${o.orderNumber || o.id}:`, e?.message || e)
    }
  }
  if (fixed > 0) console.log(`[Reconcile] Fixed ${fixed} order balance(s) that didn't match their payments`)
  return fixed
}

// ─── Order numbering ───────────────────────────────────────────────────────────
function parseOrderNum(orderNumber?: string | null): number {
  const m = orderNumber?.match(/ORD-(\d+)/)
  return m ? parseInt(m[1], 10) : 0
}
function formatOrderNumber(n: number): string {
  return `ORD-${String(n).padStart(3, '0')}`
}

// Next order number for a user, considering BOTH the server and the local cache.
// The local cache holds not-yet-synced offline orders, so consulting it keeps the
// online and offline paths on a single shared sequence — they never hand out the
// same number to two different orders.
async function computeNextOrderNumber(userId: string): Promise<number> {
  const serverOrders = await prisma.order.findMany({ where: { userId }, select: { orderNumber: true } })
  let maxNum = 0
  for (const o of serverOrders) maxNum = Math.max(maxNum, parseOrderNum(o.orderNumber))
  try { maxNum = Math.max(maxNum, localCache.getMaxOrderNumber(userId)) } catch {}
  return maxNum + 1
}

// Create an order with a guaranteed-unique orderNumber, even when an online
// create races the background sync. If `preferredNumber` is supplied (an offline
// order preserving the number the user already wrote on the job), we try it first
// and only fall back to a fresh number if it genuinely collides with a DIFFERENT
// existing order — so a number is never silently changed in the normal case, and
// an order is never dropped or duplicated.
async function createOrderSafe(
  createData: any,
  opts: { preferredNumber?: string | null; include?: any } = {}
): Promise<any> {
  const userId = createData.userId
  let candidate = opts.preferredNumber || formatOrderNumber(await computeNextOrderNumber(userId))
  for (let attempt = 0; ; attempt++) {
    try {
      createData.orderNumber = candidate
      return await prisma.order.create({ data: createData, ...(opts.include ? { include: opts.include } : {}) })
    } catch (err: any) {
      // P2002 = unique([orderNumber, userId]) collision. Recompute and retry.
      if (err?.code !== 'P2002' || attempt >= 25) throw err
      candidate = formatOrderNumber(await computeNextOrderNumber(userId))
    }
  }
}

// Find the server order that an OFFLINE order corresponds to, even if its
// ORD-NNN number was changed under the old buggy sync (which is why a payment
// can end up orphaned). Matches conservatively so we never link to the wrong
// order: first by exact orderNumber, then by a strong natural key
// (same customer + same total + same creation day). Returns a unique match or null.
async function findServerOrderTwin(args: {
  userId: string
  customerId: string
  orderNumber?: string | null
  totalPrice?: number | null
  createdAt?: string | Date | null
}): Promise<{ id: string; orderNumber: string } | null> {
  const { userId, customerId } = args
  if (!userId || !customerId) return null
  const candidates = await prisma.order.findMany({
    where: { userId, customerId },
    select: { id: true, orderNumber: true, totalPrice: true, createdAt: true },
  })
  if (candidates.length === 0) return null
  // 1) Exact preserved number.
  if (args.orderNumber) {
    const exact = candidates.find((c: any) => c.orderNumber === args.orderNumber)
    if (exact) return { id: exact.id, orderNumber: exact.orderNumber }
  }
  // 2) Renumbered order: same customer + same total + same creation day, and exactly one.
  const total = Number(args.totalPrice ?? NaN)
  const day = args.createdAt ? new Date(args.createdAt).toISOString().slice(0, 10) : null
  if (!Number.isNaN(total) && day) {
    const stable = candidates.filter((c: any) =>
      Math.abs(Number(c.totalPrice ?? NaN) - total) < 0.01 &&
      new Date(c.createdAt).toISOString().slice(0, 10) === day
    )
    if (stable.length === 1) return { id: stable[0].id, orderNumber: stable[0].orderNumber }
  }
  return null
}

// Scan the sync queue for offline orders (and orders referenced by queued
// payments) whose local_→server mapping was lost under the old buggy sync, and
// restore the mapping when we can confidently match the server twin. Once the
// mapping exists, processQueue's persistedIdMap rewrites the payment's orderId
// automatically, so the stuck payment finally syncs — without touching any order.
async function reconcileOrphanedOrderRefs(userId: string): Promise<number> {
  const queue = syncManager.getQueue().filter(i => !i.userId || i.userId === userId)
  if (queue.length === 0) return 0
  const localOrderIds = new Set<string>()
  for (const it of queue) {
    if (it.action === 'orders:create' && typeof it.id === 'string' && it.id.startsWith('local_')) localOrderIds.add(it.id)
    const oid = it.payload?.orderId
    if (typeof oid === 'string' && oid.startsWith('local_')) localOrderIds.add(oid)
  }
  let healed = 0
  for (const localId of localOrderIds) {
    if (localCache.getLocalIdMapping(localId)) continue // already linked
    const lo = localCache.getLocalOrder(localId)
    if (!lo) continue
    // Resolve the order's customer to a server id (it may itself be a local_ ref).
    let customerId: string | null = lo.customerId
    if (typeof customerId === 'string' && customerId.startsWith('local_')) {
      customerId = localCache.getLocalIdMapping(customerId)
    }
    if (!customerId) continue // customer not on server yet — let the normal flow run first
    const twin = await findServerOrderTwin({
      userId, customerId, orderNumber: lo.orderNumber,
      totalPrice: lo.totalPrice, createdAt: lo.createdAt,
    })
    if (twin) {
      localCache.cacheLocalIdMapping(localId, twin.id, 'order')
      healed++
      console.log(`[Sync] Reconciled offline order ${localId} → server ${twin.orderNumber} (${twin.id})`)
    } else {
      console.warn(`[Sync] Offline order ${localId} (ORD ${lo.orderNumber}) has no confident server match — needs manual relink`)
    }
  }
  if (healed > 0) console.log(`[Sync] Reconcile healed ${healed} lost order link(s)`)
  return healed
}

function isNetworkError(err: any): boolean {
  const msg = String(err?.message || '')
  return (
    msg.includes("Can't reach database server") ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ETIMEDOUT') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('fetch failed') ||
    msg.includes('Handler timeout after') ||
    err?.code === 'P1001' ||
    err?.code === 'P1002' ||
    err?.code === 'P1017' ||
    err?._offlineFastPath === true
  )
}

function requireDb() {
  if (!isDbAvailable()) {
    const err: any = new Error('DB unavailable (fast offline path)')
    err.code = 'P1001'
    err._offlineFastPath = true
    throw err
  }
}

function queueUnsyncedLocalRecords(userId: string) {
  const d = localCache.getDb()
  let total = 0

  const queueRows = (action: string, rows: any[], normalize: (row: any) => any = row => row) => {
    for (const row of rows) {
      // Skip records that were already synced (mapping exists)
      if (localCache.getLocalIdMapping(row.id)) continue
      const payload = normalize(row)
      syncManager.addToQueue(action, { ...payload, localId: row.id }, row.id, currentUser?.id)
      total++
    }
  }

  try {
    queueRows('customers:create', d.prepare(`SELECT * FROM customers WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    queueRows('prescriptions:create', d.prepare(`
      SELECT prescriptions.* FROM prescriptions
      LEFT JOIN customers ON customers.id = prescriptions.customerId
      WHERE prescriptions.id LIKE 'local_%'
        AND (customers.userId=? OR prescriptions.customerId LIKE 'local_%')
    `).all(userId) as any[], row => ({
      ...row,
      hasVLData: Boolean(row.hasVLData),
      hasVPData: Boolean(row.hasVPData),
    }))
  } catch { /* table might not exist */ }

  try {
    queueRows('orders:create', d.prepare(`SELECT * FROM orders WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    queueRows('frames:create', d.prepare(`SELECT * FROM frames WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    queueRows('lensTypes:create', d.prepare(`SELECT * FROM lensTypes WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    queueRows('contactLenses:create', d.prepare(`SELECT * FROM contactLenses WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    const payments = d.prepare(`
      SELECT payments.* FROM payments
      WHERE payments.id LIKE 'local_%'
        AND payments.userId=?
        AND payments.reference != 'Initial deposit'
    `).all(userId) as any[]
    queueRows('payments:create', payments, (row) => {
      if (typeof row.orderId === 'string' && row.orderId.startsWith('local_')) {
        const mapped = localCache.getLocalIdMapping(row.orderId)
        if (mapped) row.orderId = mapped
      }
      return row
    })
  } catch { /* table might not exist */ }

  try {
    queueRows('expenses:create', d.prepare(`SELECT * FROM expenses WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  try {
    queueRows('lensPrices:create', d.prepare(`SELECT * FROM lensPrices WHERE id LIKE 'local_%' AND userId=?`).all(userId) as any[])
  } catch { /* table might not exist */ }

  if (total > 0) console.log(`[Sync] Re-queued ${total} unsynced local_ records after fresh login`)
}

function registerIpcHandlers() {
  // ── Auth ──────────────────────────────────────────────────────────────────
  ipcMain.handle('auth:login', async (_e, email: string, password: string) => {
    try {
      requireDb()
      const user = await prisma.user.findUnique({ where: { email } })
      markDbReachable()
      if (user) {
        const passwordMatch = await bcrypt.compare(password, user.password)
        if (passwordMatch) {
          localCache.cacheUser(user)
          currentUser = { id: user.id, email: user.email, name: user.name, role: user.role }
          saveSession(currentUser)
          await repairSessionUserId()
          await hydrateCurrentUserCache('online-login', true)
          queueUnsyncedLocalRecords(currentUser.id)
          return { data: { user: currentUser } }
        }
      }
      return { error: 'Invalid email or password' }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const localUser = localCache.getLocalUser(email)
        if (localUser) {
          const passwordMatch = await bcrypt.compare(password, localUser.password)
          if (passwordMatch) {
            currentUser = { id: localUser.id, email: localUser.email, name: localUser.name, role: localUser.role }
            saveSession(currentUser)
            return { data: { user: currentUser, offline: true } }
          }
        }
        return { error: 'Unable to connect. Please check your internet and try again, or ensure you have logged in at least once before.' }
      }
      return { error: err.message || 'Login failed' }
    }
  })

  ipcMain.handle('auth:logout', async () => {
    currentUser = null
    saveSession(null)
    return { success: true }
  })

  ipcMain.handle('auth:session', async () => {
    if (!currentUser) return { data: null }
    try { await repairSessionUserId() } catch {}
    hydrateCurrentUserCache('auth-session', false).catch(() => {})
    return { data: { user: currentUser } }
  })

  // ── Customers ─────────────────────────────────────────────────────────────
  ipcMain.handle('customers:list', async (_e, params: { userId: string; query?: string; limit?: number }) => {
    try {
      requireDb()
      const where: any = { userId: params.userId }
      if (params.query?.trim()) {
        const s = params.query.trim()
        where.OR = [
          { firstName: { contains: s, mode: 'insensitive' } },
          { lastName: { contains: s, mode: 'insensitive' } },
          { phone: { contains: s, mode: 'insensitive' } },
          { email: { contains: s, mode: 'insensitive' } },
        ]
      }
      const data = await syncManager.withTimeout<any[]>(prisma.customer.findMany({
        where,
        select: { id: true, firstName: true, lastName: true, email: true, phone: true, createdAt: true, updatedAt: true, userId: true },
        orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
        ...(params.limit ? { take: params.limit } : {}),
      }), 5_000, 'customers:list')
      markDbReachable()
      // Partial select → partial upsert, so the cached address/notes/birth date
      // aren't wiped; skip customers with pending offline edits.
      try {
        const pending = pendingQueueState(params.userId).skipIds
        localCache.getDb().transaction(() => { for (const c of data) if (!pending.has(c.id)) localCache.cacheCustomerPartial(c) })()
      } catch {}
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const data = localCache.getLocalCustomers(params.userId, params.query, params.limit || 5000)
        return { data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('customers:get', async (_e, id: string) => {
    try {
      requireDb()
      const data = await prisma.customer.findUnique({ where: { id } })
      markDbReachable()
      if (data) localCache.cacheCustomer(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        return { data: localCache.getLocalCustomer(id) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('customers:create', async (_e, customer: any) => {
    try {
      requireDb()
      const fields: any = cleanCustomerData(customer)
      if (fields.dateOfBirth === null) delete fields.dateOfBirth
      const data = await prisma.customer.create({ data: fields })
      markDbReachable()
      localCache.cacheCustomer(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const sanitized = { ...pickFields(customer, CUSTOMER_FIELDS), userId: customer.userId || currentUser?.id }
        const data = localCache.createLocalCustomer(sanitized)
        syncManager.addToQueue('customers:create', { ...sanitized, createdAt: data.createdAt, localId: data.id }, data.id, currentUser?.id)
        return { data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('customers:update', async (_e, id: string, updates: any) => {
    try {
      // Not synced yet → only the local copy and its queued create exist.
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      const data = await prisma.customer.update({ where: { id }, data: cleanCustomerData(updates) })
      markDbReachable()
      localCache.cacheCustomer(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        // Same normalisation as online, so the queued replay can't be rejected
        // by Prisma (that used to drop offline renames after 20 retries).
        const clean = cleanCustomerData(updates)
        const existing = localCache.getLocalCustomer(id)
        if (existing) {
          const merged = { ...existing, ...clean, updatedAt: new Date().toISOString() }
          localCache.cacheCustomer(merged)
        }
        const queued = { ...clean, ...(clean.dateOfBirth instanceof Date ? { dateOfBirth: clean.dateOfBirth.toISOString() } : {}) }
        if (id.startsWith('local_') && syncManager.updateCreatePayload(id, queued)) {
          console.log(`[Offline] Merged customer edits into pending create for ${id}`)
        } else {
          // Merge with an already-queued update so an earlier offline edit of
          // another field isn't lost when this one replaces the payload.
          const prev = syncManager.getQueue().find(i => i.action === 'customers:update' && i.id === id)
          syncManager.addToQueue('customers:update', { id, updates: { ...(prev?.payload?.updates || {}), ...queued } }, id, currentUser?.id)
        }
        return { data: localCache.getLocalCustomer(id) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('customers:delete', async (_e, id: string) => {
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      await prisma.customer.delete({ where: { id } })
      localCache.deleteLocalCustomer(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalCustomer(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('customers:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Orders ────────────────────────────────────────────────────────────────
  ipcMain.handle('orders:list', async (_e, params: any) => {
    try {
      if (!isDbAvailable()) {
        const { orders, total } = localCache.getLocalOrders(params.userId, params)
        return { data: { orders, pagination: { total, pages: Math.ceil(total / (params.limit || 10)), page: params.page || 1, limit: params.limit || 10 } } }
      }
      const { userId, page = 1, limit = 10, status, search, paymentStatus, startDate, endDate, hasBalance } = params
      const where: any = { userId }

      if (status) {
        const statusList = status.split(',').map((s: string) => s.trim().toLowerCase())
        const expanded: string[] = []
        statusList.forEach((s: string) => {
          if (s === 'in_progress') expanded.push('in_progress', 'pending')
          else if (s === 'completed') expanded.push('completed', 'done', 'finished', 'delivered')
          else expanded.push(s)
        })
        where.status = { in: expanded }
      }

      if (search) {
        where.OR = [
          { orderNumber: { contains: search, mode: 'insensitive' } },
          { customer: { firstName: { contains: search, mode: 'insensitive' } } },
          { customer: { lastName: { contains: search, mode: 'insensitive' } } },
          { customerNotes: { contains: search, mode: 'insensitive' } },
          { technicalNotes: { contains: search, mode: 'insensitive' } },
        ]
      }

      if (startDate) where.createdAt = { ...(where.createdAt || {}), gte: new Date(startDate) }
      if (endDate) where.createdAt = { ...(where.createdAt || {}), lte: new Date(endDate) }
      if (hasBalance === 'true') where.balanceDue = { gt: 0 }

      if (paymentStatus === 'paid') where.balanceDue = { lte: 0 }
      else if (paymentStatus === 'partial') { where.balanceDue = { gt: 0 }; where.depositAmount = { gt: 0 } }
      else if (paymentStatus === 'unpaid') { where.balanceDue = { gt: 0 }; where.depositAmount = { equals: 0 } }

      const offset = (page - 1) * limit
      const [total, orders] = await syncManager.withTimeout(Promise.all([
        prisma.order.count({ where }),
        prisma.order.findMany({
          where,
          include: {
            customer: { select: { id: true, firstName: true, lastName: true, email: true } },
            prescription: true,
            vlRightEyeLensType: { select: { id: true, name: true } },
            vlLeftEyeLensType: { select: { id: true, name: true } },
            vpRightEyeLensType: { select: { id: true, name: true } },
            vpLeftEyeLensType: { select: { id: true, name: true } },
          },
          orderBy: [{ createdAt: 'desc' }, { orderNumber: 'desc' }],
          skip: offset,
          take: limit,
        }),
      ]), READ_TIMEOUT_MS, 'orders:list')

      // Cache returned data so offline copy stays fresh. Orders only: the
      // customer here is a partial select without userId, so caching it threw
      // (NOT NULL) and aborted the loop after the FIRST order of every page.
      const pendingIds = pendingQueueState(userId).skipIds
      for (const o of orders) {
        if (pendingIds.has(o.id)) continue // pending offline edit wins until it syncs
        try { localCache.cacheOrder(o) } catch {}
      }
      markDbReachable()
      return { data: { orders, pagination: { total, pages: Math.ceil(total / limit), page, limit } } }
    } catch (err: any) {
      if (isNetworkError(err)) {
        markDbUnreachable()
        const { orders, total } = localCache.getLocalOrders(params.userId, params)
        return { data: { orders, pagination: { total, pages: Math.ceil(total / (params.limit || 10)), page: params.page || 1, limit: params.limit || 10 } } }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:findByOrderNumber', async (_e, params: { userId: string; orderNumber: string }) => {
    try {
      const order = await prisma.order.findUnique({
        where: { orderNumber_userId: { orderNumber: params.orderNumber, userId: params.userId } },
        select: { id: true, orderNumber: true },
      })
      return { data: order }
    } catch (err: any) {
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:get', async (_e, id: string) => {
    try {
      requireDb()
      const data = await syncManager.withTimeout<any>(prisma.order.findUnique({
        where: { id },
        include: { customer: true, prescription: true, frame: true, lensType: true, payments: true, vlRightEyeLensType: true, vlLeftEyeLensType: true, vpRightEyeLensType: true, vpLeftEyeLensType: true },
      }), READ_TIMEOUT_MS, 'orders:get')
      markDbReachable()
      if (data) {
        localCache.cacheOrder(data)
        if (data.customer) localCache.cacheCustomer(data.customer)
        if (data.prescription) localCache.cachePrescription(data.prescription)
        if (data.frame) localCache.cacheFrame(data.frame)
        if (data.lensType) localCache.cacheLensType(data.lensType)
        if (data.payments) data.payments.forEach((p: any) => localCache.cachePayment(p))
        if (data.vlRightEyeLensType) localCache.cacheLensType(data.vlRightEyeLensType)
        if (data.vlLeftEyeLensType) localCache.cacheLensType(data.vlLeftEyeLensType)
        if (data.vpRightEyeLensType) localCache.cacheLensType(data.vpRightEyeLensType)
        if (data.vpLeftEyeLensType) localCache.cacheLensType(data.vpLeftEyeLensType)
        // Self-heal: the stored balance must equal total − Σ payments. Covers
        // the old payment-delete bug and orders whose deposit payment was never
        // written ("Paid" with an empty payment history → unpaid).
        if (Array.isArray(data.payments)) {
          const paid = data.payments.reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0)
          const balance = Math.max(0, Number(data.totalPrice || 0) - paid)
          const recent = Date.now() - new Date(data.updatedAt || 0).getTime() < 2 * 60_000
          if (Math.abs(Number(data.balanceDue || 0) - balance) >= 0.01 && !recent) {
            try {
              const updated = await prisma.$transaction((tx: any) => recalcServerOrderBalance(tx, data.id))
              if (updated) {
                data.balanceDue = updated.balanceDue
                data.depositAmount = updated.depositAmount
                localCache.cacheOrder(data)
                console.log(`[Reconcile] Fixed balance of ${data.orderNumber} → ${updated.balanceDue}`)
              }
            } catch (e: any) { console.warn('[Reconcile] balance fix failed:', e?.message || e) }
          }
        }
        // Attach cost of goods + net profit for this order (snapshot when
        // present, lens-estimate for legacy orders).
        ;(data as any)._cogs = Math.round(effectiveOrderCogs(data))
        ;(data as any)._netProfit = Math.round(orderNetProfit(data))
      }
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const local = localCache.getLocalOrder(id)
        if (local && Array.isArray(local.payments) && local.payments.length > 0) {
          const fixed = localCache.recalcLocalOrderBalance(id, 0, { requirePayments: true })
          if (fixed) local.balanceDue = fixed.balanceDue
        }
        return { data: local }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:create', async (_e, orderData: any) => {
    try {
      requireDb()
      const { depositAmount, frameId, ...rest } = orderData
      const createData: any = { ...rest, depositAmount }
      delete createData.customer
      delete createData.prescription
      delete createData.frame
      delete createData.lensType
      // Server assigns the number atomically (shared sequence with offline orders).
      delete createData.orderNumber

      delete createData.payments
      // Order + deposit payment in ONE insert — never an order marked paid
      // without its payment record.
      attachDepositPayment(createData, { amount: Number(depositAmount) || 0, paymentDate: new Date(), userId: orderData.userId })
      const data = await createOrderSafe(createData, {
        include: { customer: true, prescription: true, frame: true, lensType: true, payments: true, vlRightEyeLensType: true, vlLeftEyeLensType: true, vpRightEyeLensType: true, vpLeftEyeLensType: true },
      })

      if (frameId) {
        await prisma.frame.updateMany({
          where: { id: frameId, stock: { gt: 0 } },
          data: { stock: { decrement: 1 } },
        })
      }

      // Cache for offline (with its deposit, so offline details show it)
      markDbReachable()
      localCache.cacheOrder(data)
      for (const pay of (data.payments || [])) { try { localCache.cachePayment(pay) } catch {} }
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        orderData.userId = orderData.userId || currentUser?.id
        const data = localCache.createLocalOrder(orderData, orderData.userId)
        // Carry the locally-assigned orderNumber into the queue so sync PRESERVES
        // the number the user already wrote on the job, instead of reassigning one.
        syncManager.addToQueue('orders:create', { ...orderData, orderNumber: data.orderNumber, createdAt: data.createdAt, localId: data.id }, data.id, currentUser?.id)
        return { data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:update', async (_e, id: string, updates: any) => {
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      const totalChanged = updates?.totalPrice !== undefined
      const data = await prisma.$transaction(async (tx: any) => {
        const updated = await tx.order.update({ where: { id }, data: updates })
        // Balance follows the total: total − Σ payments.
        return totalChanged ? (await recalcServerOrderBalance(tx, id)) || updated : updated
      })
      markDbReachable()
      localCache.cacheOrder(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const existing = localCache.getLocalOrder(id)
        if (existing) {
          // Translate Prisma relation syntax { connect: { id } } to flat ID fields
          const flat: any = { ...updates }
          for (const rel of ['vlRightEyeLensType', 'vlLeftEyeLensType', 'vpRightEyeLensType', 'vpLeftEyeLensType', 'frame', 'lensType']) {
            if (flat[rel]?.connect?.id) {
              flat[`${rel}Id`] = flat[rel].connect.id
              delete flat[rel]
            }
          }
          const merged = { ...existing, ...flat, updatedAt: new Date().toISOString() }
          localCache.cacheOrder(merged)
        }
        // Store flat updates for sync (strip Prisma relation syntax)
        const flatUpdates: any = { ...updates }
        for (const rel of ['vlRightEyeLensType', 'vlLeftEyeLensType', 'vpRightEyeLensType', 'vpLeftEyeLensType', 'frame', 'lensType']) {
          if (flatUpdates[rel]?.connect?.id) {
            flatUpdates[`${rel}Id`] = flatUpdates[rel].connect.id
            delete flatUpdates[rel]
          }
        }
        if (id.startsWith('local_') && syncManager.updateCreatePayload(id, flatUpdates)) {
          console.log(`[Offline] Merged order edits into pending create for ${id}`)
        } else {
          // Merge with an already-queued update (status change + price edit
          // made offline must both survive — the queue keeps one per order).
          const prev = syncManager.getQueue().find(i => i.action === 'orders:update' && i.id === id)
          syncManager.addToQueue('orders:update', { id, updates: { ...(prev?.payload?.updates || {}), ...flatUpdates } }, id, currentUser?.id)
        }
        return { data: localCache.getLocalOrder(id) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:delete', async (_e, id: string) => {
    try {
      requireDb()
      await prisma.order.delete({ where: { id } })
      markDbReachable()
      localCache.deleteLocalOrder(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        localCache.deleteLocalOrder(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('orders:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('orders:latestNumber', async (_e, userId: string) => {
    try {
      if (!isDbAvailable()) {
        const { orders } = localCache.getLocalOrders(userId, { limit: 999999 })
        let maxNum = 0
        for (const o of orders) {
          const match = o.orderNumber?.match(/ORD-(\d+)/)
          if (match) { const num = parseInt(match[1], 10); if (num > maxNum) maxNum = num }
        }
        return { data: maxNum > 0 ? `ORD-${String(maxNum).padStart(3, '0')}` : null }
      }
      const orders = await prisma.order.findMany({
        where: { userId },
        select: { orderNumber: true },
      })
      if (orders.length === 0) return { data: null }
      let maxNum = 0
      for (const o of orders) {
        const match = o.orderNumber?.match(/ORD-(\d+)/)
        if (match) {
          const num = parseInt(match[1], 10)
          if (num > maxNum) maxNum = num
        }
      }
      return { data: maxNum > 0 ? `ORD-${String(maxNum).padStart(3, '0')}` : null }
    } catch (err: any) {
      if (isNetworkError(err)) {
        // Fall back to local orders
        const { orders } = localCache.getLocalOrders(userId, { limit: 99999 })
        if (orders.length === 0) return { data: null }
        let maxNum = 0
        for (const o of orders) {
          const match = o.orderNumber?.match(/ORD-(\d+)/)
          if (match) {
            const num = parseInt(match[1], 10)
            if (num > maxNum) maxNum = num
          }
        }
        return { data: maxNum > 0 ? `ORD-${String(maxNum).padStart(3, '0')}` : null }
      }
      return { error: err.message }
    }
  })

  // ── Prescriptions ─────────────────────────────────────────────────────────
  ipcMain.handle('prescriptions:list', async (_e, params: any) => {
    try {
      requireDb()
      const { userId, customerId, search, page = 1, limit = 10 } = params
      const where: any = {}
      if (customerId) where.customerId = customerId
      else if (userId) where.customer = { userId }

      if (search?.trim()) {
        const s = search.trim()
        const searchFilter = {
          OR: [
            { doctorName: { contains: s, mode: 'insensitive' } },
            { customer: { firstName: { contains: s, mode: 'insensitive' } } },
            { customer: { lastName: { contains: s, mode: 'insensitive' } } },
          ]
        }
        const existing = { ...where }
        Object.keys(where).forEach(k => delete where[k])
        where.AND = [existing, searchFilter]
      }

      const offset = (page - 1) * limit
      const [total, prescriptions] = await syncManager.withTimeout(Promise.all([
        prisma.prescription.count({ where }),
        prisma.prescription.findMany({
          where,
          include: { customer: { select: { id: true, firstName: true, lastName: true, email: true } } },
          orderBy: { examinationDate: 'desc' },
          skip: offset,
          take: limit,
        }),
      ]), 5_000, 'prescriptions:list')

      markDbReachable()
      try { for (const rx of prescriptions) localCache.cachePrescription(rx) } catch {}
      return { data: { prescriptions, pagination: { total, pages: Math.ceil(total / limit), page, limit } } }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        if (params.customerId) {
          const prescriptions = localCache.getLocalPrescriptions(params.customerId)
          return { data: { prescriptions, pagination: { total: prescriptions.length, pages: 1, page: 1, limit: prescriptions.length } } }
        }
        // The Prescriptions page lists all of the user's prescriptions — this
        // used to return [] offline, so the page showed nothing.
        const page = params.page || 1
        const limit = params.limit || 10
        const { prescriptions, total } = localCache.getLocalPrescriptionsForUser(params.userId, { search: params.search, page, limit })
        return { data: { prescriptions, pagination: { total, pages: Math.max(1, Math.ceil(total / limit)), page, limit } } }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('prescriptions:get', async (_e, id: string) => {
    const fromCache = () => {
      const data = localCache.getLocalPrescriptionDetails(id)
      return data ? { data } : { error: 'Prescription not found' }
    }
    // Created offline and not synced yet → only the local cache knows it.
    if (typeof id === 'string' && id.startsWith('local_')) return fromCache()
    try {
      requireDb()
      const data = await syncManager.withTimeout<any>(prisma.prescription.findUnique({
        where: { id },
        include: { customer: { select: { id: true, firstName: true, lastName: true, email: true, phone: true } }, orders: { select: { id: true, orderNumber: true, createdAt: true, status: true } } },
      }), 5_000, 'prescriptions:get')
      markDbReachable()
      if (!data) return { error: 'Prescription not found' }
      // Only the prescription: `data.customer` is a partial select (no userId),
      // and re-caching it would fail NOT NULL / wipe the cached full record.
      try { localCache.cachePrescription(data) } catch {}
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        return fromCache()
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('prescriptions:create', async (_e, prescription: any) => {
    try {
      requireDb()
      const data = await prisma.prescription.create({ data: prescription })
      markDbReachable()
      localCache.cachePrescription(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const data = localCache.createLocalPrescription(prescription)
        syncManager.addToQueue('prescriptions:create', { ...prescription, createdAt: data.createdAt, localId: data.id }, data.id, currentUser?.id)
        return { data: data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('prescriptions:update', async (_e, id: string, updates: any) => {
    try {
      requireDb()
      const data = await prisma.prescription.update({ where: { id }, data: updates })
      localCache.cachePrescription(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (id.startsWith('local_') && syncManager.updateCreatePayload(id, updates)) {
          console.log(`[Offline] Merged prescription edits into pending create for ${id}`)
        } else {
          syncManager.addToQueue('prescriptions:update', { id, updates }, id, currentUser?.id)
        }
        const existing = localCache.getLocalPrescription(id)
        if (existing) {
          const merged = { ...existing, ...updates, updatedAt: new Date().toISOString() }
          localCache.cachePrescription(merged)
        }
        return { data: existing ? { ...existing, ...updates } : updates }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('prescriptions:delete', async (_e, id: string) => {
    try {
      requireDb()
      await prisma.prescription.delete({ where: { id } })
      localCache.deleteLocalPrescription(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalPrescription(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('prescriptions:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Frames ────────────────────────────────────────────────────────────────
  ipcMain.handle('frames:list', async (_e, params: { userId: string; query?: string }) => {
    try {
      requireDb()
      const where: any = { userId: params.userId }
      if (params.query) {
        where.OR = [
          { brand: { contains: params.query, mode: 'insensitive' } },
          { model: { contains: params.query, mode: 'insensitive' } },
          { color: { contains: params.query, mode: 'insensitive' } },
          { size: { contains: params.query, mode: 'insensitive' } },
        ]
      }
      const data = await syncManager.withTimeout<any[]>(prisma.frame.findMany({ where, orderBy: [{ stock: 'desc' }, { brand: 'asc' }] }), 5_000, 'frames:list')
      try { for (const f of data) localCache.cacheFrame(f) } catch {}
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        return { data: localCache.getLocalFrames(params.userId, params.query) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('frames:create', async (_e, frame: any) => {
    try {
      requireDb()
      const data = await prisma.frame.create({ data: pickFields(frame, FRAME_FIELDS) as any })
      localCache.cacheFrame(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const row = { ...pickFields(frame, FRAME_FIELDS), userId: frame.userId || currentUser?.id, id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        localCache.cacheFrame(row)
        syncManager.addToQueue('frames:create', { ...row, localId: row.id }, row.id, currentUser?.id)
        return { data: row }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('frames:update', async (_e, id: string, updates: any) => {
    try {
      requireDb()
      const data = await prisma.frame.update({ where: { id }, data: pickFields(updates, FRAME_FIELDS) })
      localCache.cacheFrame(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const existing = localCache.getLocalFrames(currentUser?.id || '').find((f: any) => f.id === id)
        if (existing) localCache.cacheFrame({ ...existing, ...pickFields(updates, FRAME_FIELDS), updatedAt: new Date().toISOString() })
        if (id.startsWith('local_')) syncManager.updateCreatePayload(id, pickFields(updates, FRAME_FIELDS))
        else syncManager.addToQueue('frames:update', { id, updates }, id, currentUser?.id)
        return { data: updates }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('frames:delete', async (_e, id: string) => {
    try {
      requireDb()
      // Detach the frame from any orders before deleting so the FK constraint
      // (Order.frameId / OrderFrame.frameId, both Restrict) doesn't block us.
      // Order financials (framePrice, totalPrice, balanceDue) are snapshots and
      // stay intact — only the relational link is cleared.
      await prisma.$transaction([
        prisma.order.updateMany({ where: { frameId: id }, data: { frameId: null } }),
        prisma.orderFrame.deleteMany({ where: { frameId: id } }),
        prisma.frame.delete({ where: { id } }),
      ])
      localCache.deleteLocalFrame(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalFrame(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('frames:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Lens Types ────────────────────────────────────────────────────────────
  ipcMain.handle('lensTypes:list', async (_e, params: { userId: string; search?: string }) => {
    try {
      requireDb()
      const where: any = { userId: params.userId }
      if (params.search) {
        where.OR = [
          { name: { contains: params.search, mode: 'insensitive' } },
          { category: { contains: params.search, mode: 'insensitive' } },
          { material: { contains: params.search, mode: 'insensitive' } },
        ]
      }
      const data = await syncManager.withTimeout<any[]>(prisma.lensType.findMany({ where, orderBy: { name: 'asc' } }), 5_000, 'lensTypes:list')
      try { for (const lt of data) localCache.cacheLensType(lt) } catch {}
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        return { data: localCache.getLocalLensTypes(params.userId) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('lensTypes:create', async (_e, lensType: any) => {
    try {
      requireDb()
      const data = await prisma.lensType.create({ data: pickFields(lensType, LENS_TYPE_FIELDS) as any })
      localCache.cacheLensType(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const row = { ...pickFields(lensType, LENS_TYPE_FIELDS), userId: lensType.userId || currentUser?.id, id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        localCache.cacheLensType(row)
        syncManager.addToQueue('lensTypes:create', { ...row, localId: row.id }, row.id, currentUser?.id)
        return { data: row }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('lensTypes:update', async (_e, id: string, updates: any) => {
    try {
      requireDb()
      const data = await prisma.lensType.update({ where: { id }, data: pickFields(updates, LENS_TYPE_FIELDS) })
      localCache.cacheLensType(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const existing = localCache.getLocalLensTypes(currentUser?.id || '').find((l: any) => l.id === id)
        if (existing) localCache.cacheLensType({ ...existing, ...pickFields(updates, LENS_TYPE_FIELDS), updatedAt: new Date().toISOString() })
        if (id.startsWith('local_')) syncManager.updateCreatePayload(id, pickFields(updates, LENS_TYPE_FIELDS))
        else syncManager.addToQueue('lensTypes:update', { id, updates }, id, currentUser?.id)
        return { data: updates }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('lensTypes:delete', async (_e, id: string) => {
    try {
      requireDb()
      await prisma.lensType.delete({ where: { id } })
      localCache.deleteLocalLensType(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalLensType(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('lensTypes:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Contact Lenses ──────────────────────────────────────────────────────
  ipcMain.handle('contactLenses:list', async (_e, params: { userId: string; search?: string }) => {
    try {
      requireDb()
      const where: any = { userId: params.userId }
      if (params.search) {
        where.OR = [
          { brand: { contains: params.search, mode: 'insensitive' } },
          { model: { contains: params.search, mode: 'insensitive' } },
        ]
      }
      const data = await syncManager.withTimeout<any[]>(prisma.contactLens.findMany({ where, orderBy: { brand: 'asc' } }), 5_000, 'contactLenses:list')
      try { for (const c of data) localCache.cacheContactLens(c) } catch {}
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        return { data: localCache.getLocalContactLenses(params.userId, params.search) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('contactLenses:create', async (_e, contactLens: any) => {
    try {
      requireDb()
      const data = await prisma.contactLens.create({ data: pickFields(contactLens, CONTACT_LENS_FIELDS) as any })
      localCache.cacheContactLens(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const row = { ...pickFields(contactLens, CONTACT_LENS_FIELDS), userId: contactLens.userId || currentUser?.id, id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        localCache.cacheContactLens(row)
        syncManager.addToQueue('contactLenses:create', { ...row, localId: row.id }, row.id, currentUser?.id)
        return { data: row }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('contactLenses:update', async (_e, id: string, updates: any) => {
    try {
      requireDb()
      const data = await prisma.contactLens.update({ where: { id }, data: pickFields(updates, CONTACT_LENS_FIELDS) })
      localCache.cacheContactLens(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const existing = localCache.getLocalContactLenses(currentUser?.id || '').find((c: any) => c.id === id)
        if (existing) localCache.cacheContactLens({ ...existing, ...updates, updatedAt: new Date().toISOString() })
        if (id.startsWith('local_')) syncManager.updateCreatePayload(id, updates)
        else syncManager.addToQueue('contactLenses:update', { id, updates }, id, currentUser?.id)
        return { data: updates }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('contactLenses:delete', async (_e, id: string) => {
    try {
      requireDb()
      await prisma.contactLens.delete({ where: { id } })
      localCache.deleteLocalContactLens(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalContactLens(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('contactLenses:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Payments ──────────────────────────────────────────────────────────────
  ipcMain.handle('payments:list', async (_e, params: any) => {
    try {
      requireDb()
      const { userId, orderId, search, startDate, endDate, paymentMethod, page = 1, limit = 15 } = params
      const userFilter = userId ? { OR: [{ userId }, { order: { userId } }] } : {}
      const where: any = { ...userFilter }
      if (orderId) where.orderId = orderId
      if (startDate) where.paymentDate = { ...(where.paymentDate || {}), gte: new Date(startDate) }
      if (endDate) where.paymentDate = { ...(where.paymentDate || {}), lte: new Date(endDate) }
      if (paymentMethod) where.paymentMethod = { contains: paymentMethod, mode: 'insensitive' }
      if (search) {
        const existing = { ...where }
        Object.keys(where).forEach(k => delete where[k])
        where.AND = [
          existing,
          { OR: [
            { receiptNumber: { contains: search, mode: 'insensitive' } },
            { reference: { contains: search, mode: 'insensitive' } },
            { description: { contains: search, mode: 'insensitive' } },
          ]}
        ]
      }

      const offset = (page - 1) * limit
      const [total, payments, agg] = await syncManager.withTimeout(Promise.all([
        prisma.payment.count({ where }),
        prisma.payment.findMany({
          where,
          include: { order: { select: { id: true, orderNumber: true, customer: { select: { id: true, firstName: true, lastName: true } } } } },
          orderBy: { paymentDate: 'desc' },
          skip: offset,
          take: limit,
        }),
        prisma.payment.aggregate({ where, _sum: { amount: true } }),
      ]), READ_TIMEOUT_MS, 'payments:list')

      markDbReachable()
      try { for (const p of payments) localCache.cachePayment(p) } catch {}
      return { data: { payments, pagination: { total, pages: Math.ceil(total / limit), page, limit }, totalAmount: agg._sum.amount || 0 } }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const { payments, total } = localCache.getLocalPayments(params.userId, params)
        // Sum ALL payments (not just current page) for accurate total
        const d = localCache.getDb()
        const agg = (d.prepare('SELECT COALESCE(SUM(amount),0) as s FROM payments WHERE userId=? OR orderId IN (SELECT id FROM orders WHERE userId=?)').get(params.userId, params.userId) as any)
        const totalAmount = agg?.s || 0
        return { data: { payments, pagination: { total, pages: Math.ceil(total / (params.limit || 10)), page: params.page || 1, limit: params.limit || 10 }, totalAmount } }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('payments:create', async (_e, payment: any) => {
    try {
      requireDb()
      if (!payment.receiptNumber) {
        payment.receiptNumber = `RCT-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      }
      // A payment on an order that only exists offline must go through the
      // queue (its order isn't on the server yet).
      if (typeof payment.orderId === 'string' && payment.orderId.startsWith('local_')) {
        throw Object.assign(new Error('local order'), { _offlineFastPath: true })
      }
      const picked: any = pickFields(payment, PAYMENT_FIELDS)
      picked.amount = Number(picked.amount) || 0
      let updatedOrder: any = null
      const data = await prisma.$transaction(async (tx: any) => {
        const created = await tx.payment.create({ data: picked })
        if (picked.orderId) updatedOrder = await recalcServerOrderBalance(tx, picked.orderId, { depositDelta: picked.amount })
        return created
      })
      markDbReachable()

      localCache.cachePayment(data)
      // Keep the offline copy of the order in step — the Orders table reads it
      // whenever the app is (or drops) offline.
      if (updatedOrder) localCache.cacheOrder(updatedOrder)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const safePayment = { ...pickFields(payment, PAYMENT_FIELDS), amount: Number(payment.amount) || 0, userId: payment.userId || currentUser?.id }
        const data = localCache.createLocalPayment(safePayment)
        // Carry the stable receiptNumber minted at creation into the queue so the
        // sync handler can use it as an idempotency key — a retried payment is
        // then recognised instead of inserted twice (which would double-count money).
        syncManager.addToQueue('payments:create', { ...safePayment, receiptNumber: data.receiptNumber, createdAt: data.createdAt, localId: data.id }, data.id, currentUser?.id)
        return { data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('payments:delete', async (_e, id: string) => {
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      // Delete the payment AND give the money back to the order's balance in
      // one transaction. The old handler only deleted the row, leaving the
      // order "paid" in the Orders table while its details said "unpaid".
      let updatedOrder: any = null
      await prisma.$transaction(async (tx: any) => {
        const existing = await tx.payment.findUnique({ where: { id }, select: { orderId: true, amount: true } })
        if (!existing) return
        await tx.payment.delete({ where: { id } })
        if (existing.orderId) updatedOrder = await recalcServerOrderBalance(tx, existing.orderId, { depositDelta: -(Number(existing.amount) || 0) })
      })
      markDbReachable()
      localCache.deleteLocalPayment(id)
      if (updatedOrder) {
        localCache.cacheOrder(updatedOrder)
        localCache.recalcLocalOrderBalance(updatedOrder.id, 0, { requirePayments: true })
      }
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const row = localCache.getLocalPayment(id)
        localCache.deleteLocalPayment(id)
        if (row?.orderId) {
          localCache.recalcLocalOrderBalance(row.orderId, -(Number(row.amount) || 0))
          // Deleting the initial deposit of an order that only exists offline:
          // the queued order create must not re-create that deposit on sync.
          if (row.reference === 'Initial deposit' && typeof row.orderId === 'string' && row.orderId.startsWith('local_')) {
            const o = localCache.getLocalOrder(row.orderId)
            syncManager.updateCreatePayload(row.orderId, { depositAmount: 0, balanceDue: o?.balanceDue ?? undefined })
          }
        }
        if (id.startsWith('local_')) syncManager.discardItem(id, 'payments:create')
        else syncManager.addToQueue('payments:delete', { id, orderId: row?.orderId || null }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Expenses ──────────────────────────────────────────────────────────────
  ipcMain.handle('expenses:list', async (_e, params: any) => {
    try {
      requireDb()
      const { userId, date, category, page = 1, limit = 10 } = params
      const where: any = { userId }
      if (date) {
        const start = new Date(date)
        const end = new Date(date)
        end.setDate(end.getDate() + 1)
        where.date = { gte: start, lt: end }
      }
      if (category && category !== 'all') where.category = category

      const offset = (page - 1) * limit
      const [total, expenses] = await syncManager.withTimeout(Promise.all([
        prisma.expense.count({ where }),
        prisma.expense.findMany({ where, orderBy: { date: 'desc' }, skip: offset, take: limit }),
      ]), READ_TIMEOUT_MS, 'expenses:list')

      try { for (const e of expenses) localCache.cacheExpense(e) } catch {}

      // Merge in any local-only (unsynced) expenses on the first page so they're visible
      // while waiting for the sync queue to drain
      let merged = expenses
      let mergedTotal = total
      if (page === 1) {
        try {
          const pending = localCache.getLocalExpenses(userId, { ...params, page: 1, limit: 1000 }).expenses
            .filter((e: any) => typeof e.id === 'string' && e.id.startsWith('local_'))
          if (pending.length > 0) {
            merged = [...pending, ...expenses].slice(0, limit)
            mergedTotal = total + pending.length
          }
        } catch {}
      }

      return { data: { expenses: merged, pagination: { total: mergedTotal, pages: Math.ceil(mergedTotal / limit), page, limit } } }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const { expenses, total } = localCache.getLocalExpenses(params.userId, params)
        return { data: { expenses, pagination: { total, pages: Math.ceil(total / (params.limit || 10)), page: params.page || 1, limit: params.limit || 10 } } }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('expenses:create', async (_e, expense: any) => {
    try {
      requireDb()
      const fields: any = pickFields(expense, EXPENSE_FIELDS)
      if (fields.date && typeof fields.date === 'string') fields.date = new Date(fields.date)
      const data = await prisma.expense.create({ data: fields })
      localCache.cacheExpense(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const isoDate = expense.date
          ? (expense.date instanceof Date ? expense.date.toISOString() : new Date(expense.date).toISOString())
          : new Date().toISOString()
        const row = { ...expense, date: isoDate, userId: expense.userId || currentUser?.id, id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
        localCache.cacheExpense(row)
        syncManager.addToQueue('expenses:create', { ...row, localId: row.id }, row.id, currentUser?.id)
        return { data: row }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('expenses:update', async (_e, id: string, updates: any) => {
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      if (updates.date && typeof updates.date === 'string') updates.date = new Date(updates.date)
      const data = await prisma.expense.update({ where: { id }, data: updates })
      localCache.cacheExpense(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const clean: any = pickFields(updates, EXPENSE_FIELDS)
        if (clean.date instanceof Date) clean.date = clean.date.toISOString()
        const existing = localCache.getDb().prepare('SELECT * FROM expenses WHERE id=?').get(id) as any
        const merged = existing ? { ...existing, ...clean, updatedAt: new Date().toISOString() } : null
        if (merged) localCache.cacheExpense(merged)
        if (id.startsWith('local_') && syncManager.updateCreatePayload(id, clean)) {
          console.log(`[Offline] Merged expense edits into pending create for ${id}`)
        } else {
          const prev = syncManager.getQueue().find(i => i.action === 'expenses:update' && i.id === id)
          syncManager.addToQueue('expenses:update', { id, updates: { ...(prev?.payload?.updates || {}), ...clean } }, id, currentUser?.id)
        }
        return { data: merged || clean }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('expenses:delete', async (_e, id: string) => {
    try {
      requireDb()
      await prisma.expense.delete({ where: { id } })
      localCache.deleteLocalExpense(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        localCache.deleteLocalExpense(id)
        if (id.startsWith('local_')) syncManager.removeFromQueue(id)
        else syncManager.addToQueue('expenses:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Settings ──────────────────────────────────────────────────────────────
  ipcMain.handle('settings:get', async (_e, userId: string) => {
    try {
      requireDb()
      let data = await syncManager.withTimeout<any>(prisma.setting.findUnique({ where: { userId } }), READ_TIMEOUT_MS, 'settings:get')
      if (!data) {
        data = await prisma.setting.create({
          data: {
            userId,
            opticianName: 'Optical Shop',
            opticianAddress: '123 Main Street, City, Country',
            opticianPhone: '+1 234 567 8900',
            language: 'en',
            currency: 'DA',
            timezone: 'Africa/Algiers',
          },
        })
      }
      localCache.cacheSetting(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        let data = localCache.getLocalSettings(userId)
        if (!data) {
          data = {
            id: `local_settings_${userId}`, userId,
            opticianName: 'Optical Shop',
            opticianAddress: '123 Main Street, City, Country',
            opticianPhone: '+1 234 567 8900',
            language: 'en', currency: 'DA', timezone: 'Africa/Algiers',
            showLensCosts: false,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          }
          localCache.cacheSetting(data)
        }
        return { data }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('settings:update', async (_e, userId: string, updates: any) => {
    try {
      requireDb()
      const data = await prisma.setting.update({ where: { userId }, data: updates })
      localCache.cacheSetting(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        const existing = localCache.getLocalSettings(userId) || {}
        const merged = { ...existing, ...updates, userId, updatedAt: new Date().toISOString() }
        localCache.cacheSetting(merged)
        syncManager.addToQueue('settings:update', { userId, updates }, userId, currentUser?.id)
        return { data: merged }
      }
      return { error: err.message }
    }
  })

  // ── Users (Admin) ─────────────────────────────────────────────────────────
  ipcMain.handle('users:list', async () => {
    const fromCache = () => {
      const d = localCache.getDb()
      return d.prepare('SELECT id, name, email, role, createdAt, updatedAt FROM users ORDER BY createdAt DESC').all()
    }
    try {
      requireDb()
      const data = await syncManager.withTimeout<any[]>(prisma.user.findMany({
        select: { id: true, name: true, email: true, role: true, createdAt: true, updatedAt: true },
        orderBy: { createdAt: 'desc' },
      }), READ_TIMEOUT_MS, 'users:list')
      markDbReachable()
      // Refresh names/roles of accounts already known on this PC (renames made
      // on another device used to stay stale here forever).
      try {
        const pending = pendingQueueState(currentUser?.id || '').skipIds
        for (const u of data) if (!pending.has(u.id)) localCache.updateLocalUser(u.id, { name: u.name, email: u.email, role: u.role })
      } catch {}
      // Offline-created accounts waiting to sync stay visible.
      const localOnly = (fromCache() as any[]).filter(u => typeof u.id === 'string' && u.id.startsWith('local_'))
      return { data: [...localOnly, ...data] }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        return { data: fromCache() }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('users:create', async (_e, userData: any) => {
    let hashedPassword = ''
    try {
      assertAdmin()
      if (!userData?.email || !userData?.name || !userData?.password) return { error: 'Name, email and password are required' }
      hashedPassword = await bcrypt.hash(userData.password, 10)
      requireDb()
      const data = await prisma.user.create({
        data: { email: userData.email, name: userData.name, password: hashedPassword, role: userData.role || 'ASSISTANT' },
        select: { id: true, name: true, email: true, role: true, createdAt: true, updatedAt: true },
      })
      markDbReachable()
      localCache.cacheUser({ ...data, password: hashedPassword })
      return { data }
    } catch (err: any) {
      if (err?._forbidden) return { error: err.message }
      if (isNetworkError(err) && hashedPassword) {
        if (!err._offlineFastPath) markDbUnreachable()
        if (localCache.getLocalUser(userData.email)) return { error: 'A user with this email already exists' }
        const now = new Date().toISOString()
        const row = { id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, email: userData.email, name: userData.name, password: hashedPassword, role: userData.role || 'ASSISTANT', createdAt: now, updatedAt: now }
        localCache.cacheUser(row)
        syncManager.addToQueue('users:create', { email: row.email, name: row.name, password: hashedPassword, role: row.role, localId: row.id }, row.id, currentUser?.id)
        const { password: _pw, ...safe } = row
        return { data: safe }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('users:update', async (_e, id: string, updates: any) => {
    let clean: any = {}
    try {
      assertAdmin()
      clean = pickFields(updates, USER_UPDATE_FIELDS)
      if (!clean.password) delete clean.password
      else clean.password = await bcrypt.hash(clean.password, 10)
      if (typeof clean.name === 'string') clean.name = clean.name.trim()
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      const data = await prisma.user.update({
        where: { id },
        data: clean,
        select: { id: true, name: true, email: true, role: true, createdAt: true, updatedAt: true },
      })
      markDbReachable()
      localCache.updateLocalUser(id, clean)
      applySelfUpdate(id, data)
      return { data }
    } catch (err: any) {
      if (err?._forbidden) return { error: err.message }
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const merged = localCache.updateLocalUser(id, clean)
        if (id.startsWith('local_')) {
          syncManager.updateCreatePayload(id, clean)
        } else {
          const prev = syncManager.getQueue().find(i => i.action === 'users:update' && i.id === id)
          syncManager.addToQueue('users:update', { id, updates: { ...(prev?.payload?.updates || {}), ...clean } }, id, currentUser?.id)
        }
        const safe = merged ? { id: merged.id, name: merged.name, email: merged.email, role: merged.role, createdAt: merged.createdAt, updatedAt: merged.updatedAt } : { id, ...clean, password: undefined }
        applySelfUpdate(id, safe)
        return { data: safe }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('users:delete', async (_e, id: string) => {
    try {
      assertAdmin()
      if (id === currentUser?.id) return { error: 'You cannot delete the account you are logged in with' }
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      await prisma.user.delete({ where: { id } })
      markDbReachable()
      localCache.deleteLocalUser(id)
      return { success: true }
    } catch (err: any) {
      if (err?._forbidden) return { error: err.message }
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        localCache.deleteLocalUser(id)
        if (id.startsWith('local_')) syncManager.discardItem(id)
        else syncManager.addToQueue('users:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Lens price list (reference prices — separate from inventory) ─────────
  ipcMain.handle('lensPrices:list', async (_e, params: { userId: string; search?: string }) => {
    const userId = params?.userId || currentUser?.id || ''
    // Offline-first: the list is small and fully mirrored locally, so read
    // the cache and refresh it from the server in the background.
    const local = () => localCache.getLocalLensPrices(userId, params?.search)
    if (!isDbAvailable()) return { data: local() }
    try {
      const rows = await syncManager.withTimeout<any[]>(prisma.lensPrice.findMany({ where: { userId } }), READ_TIMEOUT_MS, 'lensPrices:list')
      markDbReachable()
      const pending = pendingQueueState(userId).skipIds
      const d = localCache.getDb()
      d.transaction(() => { for (const r of rows) if (!pending.has(r.id)) localCache.cacheLensPrice(r) })()
      // Drop rows deleted on another device (never local_/pending ones).
      const serverIds = new Set(rows.map(r => r.id))
      for (const r of localCache.getLocalLensPrices(userId)) {
        if (!r.id.startsWith('local_') && !serverIds.has(r.id) && !pending.has(r.id)) localCache.deleteLocalLensPrice(r.id)
      }
      return { data: local() }
    } catch (err: any) {
      if (isNetworkError(err)) markDbUnreachable()
      return { data: local() }
    }
  })

  ipcMain.handle('lensPrices:create', async (_e, input: any) => {
    const fields: any = cleanLensPriceData(input)
    fields.userId = fields.userId || currentUser?.id
    if (!fields.lensType || !fields.power) return { error: 'Lens type and power are required' }
    try {
      requireDb()
      const data = await prisma.lensPrice.create({ data: fields })
      markDbReachable()
      localCache.cacheLensPrice(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const now = new Date().toISOString()
        const row = { ...fields, id: `local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, createdAt: now, updatedAt: now }
        localCache.cacheLensPrice(row)
        syncManager.addToQueue('lensPrices:create', { ...row, localId: row.id }, row.id, currentUser?.id)
        return { data: localCache.getLocalLensPrice(row.id) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('lensPrices:update', async (_e, id: string, updates: any) => {
    const clean: any = cleanLensPriceData(updates)
    delete clean.userId
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      const data = await prisma.lensPrice.update({ where: { id }, data: clean })
      markDbReachable()
      localCache.cacheLensPrice(data)
      return { data }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        const existing = localCache.getLocalLensPrice(id)
        if (existing) localCache.cacheLensPrice({ ...existing, ...clean, updatedAt: new Date().toISOString() })
        if (id.startsWith('local_') && syncManager.updateCreatePayload(id, clean)) {
          // merged into the pending create
        } else {
          const prev = syncManager.getQueue().find(i => i.action === 'lensPrices:update' && i.id === id)
          syncManager.addToQueue('lensPrices:update', { id, updates: { ...(prev?.payload?.updates || {}), ...clean } }, id, currentUser?.id)
        }
        return { data: localCache.getLocalLensPrice(id) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('lensPrices:delete', async (_e, id: string) => {
    try {
      if (typeof id === 'string' && id.startsWith('local_')) throw Object.assign(new Error('local record'), { _offlineFastPath: true })
      requireDb()
      await prisma.lensPrice.deleteMany({ where: { id } })
      markDbReachable()
      localCache.deleteLocalLensPrice(id)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        localCache.deleteLocalLensPrice(id)
        if (id.startsWith('local_')) syncManager.discardItem(id)
        else syncManager.addToQueue('lensPrices:delete', { id }, id, currentUser?.id)
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // Rename a whole lens type group (e.g. "HC" → "HC 1.50") in one go.
  ipcMain.handle('lensPrices:renameGroup', async (_e, params: { userId: string; from: string; to: string }) => {
    const userId = params?.userId || currentUser?.id || ''
    const from = String(params?.from ?? '').trim()
    const to = String(params?.to ?? '').trim()
    if (!from || !to) return { error: 'Lens type name is required' }
    if (from === to) return { success: true }
    const rows = localCache.getLocalLensPrices(userId).filter((r: any) => r.lensType === from)
    try {
      requireDb()
      await prisma.lensPrice.updateMany({ where: { userId, lensType: from }, data: { lensType: to } })
      markDbReachable()
      localCache.renameLocalLensPriceGroup(userId, from, to)
      return { success: true }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        localCache.renameLocalLensPriceGroup(userId, from, to)
        // Queue per-row updates (local_ rows: merge into their pending create).
        for (const r of rows) {
          if (r.id.startsWith('local_') && syncManager.updateCreatePayload(r.id, { lensType: to })) continue
          const prev = syncManager.getQueue().find(i => i.action === 'lensPrices:update' && i.id === r.id)
          syncManager.addToQueue('lensPrices:update', { id: r.id, updates: { ...(prev?.payload?.updates || {}), lensType: to } }, r.id, currentUser?.id)
        }
        return { success: true }
      }
      return { error: err.message }
    }
  })

  // ── Dashboard Stats (matches web app's /api/dashboard/stats exactly) ─────
  // Net profit summary — its own section (kept separate from revenue/payments).
  // Net profit = Σ(order.totalPrice − order cost) − expenses, over the period.
  ipcMain.handle('orders:profitSummary', async (_e, params: any) => {
    try {
      if (!isDbAvailable()) {
        return { data: localCache.getLocalOrderProfitSummary(params.userId, params.filter, params.startDate, params.endDate) }
      }
      const { userId, filter = 'all', startDate: startParam, endDate: endParam } = params
      const now = new Date()
      let startDate: Date | null = null
      let endDate = new Date(now)
      switch (filter) {
        case 'today': startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate()); break
        case 'week': { const day = now.getDay(); startDate = new Date(now); startDate.setDate(now.getDate() - day); startDate.setHours(0, 0, 0, 0); break }
        case 'month': startDate = new Date(now.getFullYear(), now.getMonth(), 1); break
        case 'custom':
          if (startParam) startDate = new Date(startParam)
          if (endParam) { endDate = new Date(endParam); if (String(endParam).indexOf('T') === -1) endDate.setHours(23, 59, 59, 999) }
          break
      }

      const orderWhere: any = startDate ? { AND: [{ userId }, { createdAt: { gte: startDate, lte: endDate } }] } : { userId }
      const expenseWhere: any = { userId, ...(startDate ? { date: { gte: startDate, lte: endDate } } : {}) }
      // Revenue = money actually RECEIVED on orders (by payment date) — unpaid
      // balances are not counted. Cost = FULL cost of orders CREATED in the period.
      const paymentWhere: any = {
        AND: [
          { order: { userId } },
          ...(startDate ? [{ paymentDate: { gte: startDate, lte: endDate } }] : []),
        ],
      }

      const [orders, paymentsAgg, expenseAgg] = await syncManager.withTimeout(Promise.all([
        prisma.order.findMany({
          where: orderWhere,
          select: {
            totalPrice: true, orderCost: true,
            vlRightEyeLensQuantity: true, vlLeftEyeLensQuantity: true, vpRightEyeLensQuantity: true, vpLeftEyeLensQuantity: true,
            // Only the powers the lens-cost estimate reads (profit.ts) — the
            // full prescription row was ~35 columns × every order in range.
            prescription: { select: {
              vlRightEyeSphere: true, vlRightEyeCylinder: true, vlLeftEyeSphere: true, vlLeftEyeCylinder: true,
              vpRightEyeSphere: true, vpRightEyeCylinder: true, vpLeftEyeSphere: true, vpLeftEyeCylinder: true,
            } },
            lensType: { select: { baseCost: true, priceRanges: true } },
            vlRightEyeLensType: { select: { baseCost: true, priceRanges: true } },
            vlLeftEyeLensType: { select: { baseCost: true, priceRanges: true } },
            vpRightEyeLensType: { select: { baseCost: true, priceRanges: true } },
            vpLeftEyeLensType: { select: { baseCost: true, priceRanges: true } },
          },
        }),
        prisma.payment.aggregate({ where: paymentWhere, _sum: { amount: true } }),
        prisma.expense.aggregate({ where: expenseWhere, _sum: { amount: true } }),
      ]), REPORT_TIMEOUT_MS, 'orders:profitSummary')

      let cogs = 0
      for (const o of orders) cogs += effectiveOrderCogs(o)
      const orderRevenue = paymentsAgg._sum.amount || 0
      const expenses = expenseAgg._sum.amount || 0
      const grossProfit = orderRevenue - cogs
      const netProfit = grossProfit - expenses

      markDbReachable()
      return {
        data: {
          orderRevenue: Math.round(orderRevenue),
          cogs: Math.round(cogs),
          grossProfit: Math.round(grossProfit),
          expenses: Math.round(expenses),
          netProfit: Math.round(netProfit),
          orderCount: orders.length,
          filter,
          currency: 'DA',
        },
      }
    } catch (err: any) {
      if (isNetworkError(err)) {
        return { data: localCache.getLocalOrderProfitSummary(params.userId, params.filter, params.startDate, params.endDate) }
      }
      return { error: err.message }
    }
  })

  ipcMain.handle('dashboard:stats', async (_e, params: any) => {
    try {
      if (!isDbAvailable()) {
        return { data: localCache.getLocalDashboardStats(params.userId, params.filter) }
      }
      const { userId, filter = 'all', startDate: startParam, endDate: endParam } = params
      const now = new Date()

      let startDate: Date | null = null
      let endDate = new Date(now)

      switch (filter) {
        case 'today':
          startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
          break
        case 'week': {
          const day = now.getDay()
          startDate = new Date(now)
          startDate.setDate(now.getDate() - day)
          startDate.setHours(0, 0, 0, 0)
          break
        }
        case 'month':
          startDate = new Date(now.getFullYear(), now.getMonth(), 1)
          break
        case 'custom':
          if (startParam) startDate = new Date(startParam)
          if (endParam) {
            endDate = new Date(endParam)
            if (String(endParam).indexOf('T') === -1 || String(endParam).endsWith('T00:00:00.000Z')) {
              endDate.setHours(23, 59, 59, 999)
            }
          }
          break
      }

      // Combined date filter for orders
      const combinedDateFilter: any = startDate
        ? { AND: [{ userId }, { createdAt: { gte: startDate, lte: endDate } }] }
        : { userId }

      // Payment where: payments linked to user's orders OR directly to user
      const paymentWhere: any = {
        AND: [
          { OR: [{ order: { userId } }, { userId }] },
          ...(startDate ? [{ paymentDate: { gte: startDate, lte: endDate } }] : []),
        ],
      }

      const expenseWhere: any = {
        userId,
        ...(startDate ? { date: { gte: startDate, lte: endDate } } : {}),
      }

      // Build previous period filters for growth calculation
      let prevPaymentWhere: any = null
      let prevExpenseWhere: any = null
      let prevOrderWhere: any = null
      let prevCustomerWhere: any = null
      let prevPrescriptionWhere: any = null
      if (startDate) {
        const periodLength = endDate.getTime() - startDate.getTime()
        const previousStart = new Date(startDate.getTime() - periodLength)
        const previousEnd = new Date(startDate.getTime())
        prevPaymentWhere = { AND: [{ OR: [{ order: { userId } }, { userId }] }, { paymentDate: { gte: previousStart, lt: previousEnd } }] }
        prevExpenseWhere = { userId, date: { gte: previousStart, lt: previousEnd } }
        prevOrderWhere = { AND: [{ userId }, { createdAt: { gte: previousStart, lt: previousEnd } }] }
        prevCustomerWhere = { userId, createdAt: { gte: previousStart, lt: previousEnd } }
        prevPrescriptionWhere = { customer: { userId }, createdAt: { gte: previousStart, lt: previousEnd } }
      }

      // Single batch: ALL queries in parallel
      const queries: Promise<any>[] = [
        prisma.customer.count({ where: { userId } }),                                              // 0
        prisma.order.count({ where: combinedDateFilter }),                                          // 1
        prisma.prescription.count({ where: { customer: { userId } } }),                            // 2
        prisma.payment.aggregate({ where: paymentWhere, _sum: { amount: true } }),                 // 3
        prisma.payment.groupBy({ by: ['paymentMethod'], where: paymentWhere, _sum: { amount: true } }), // 4
        prisma.expense.aggregate({ where: expenseWhere, _sum: { amount: true } }),                 // 5
        prisma.order.aggregate({ where: combinedDateFilter, _sum: { totalPrice: true, depositAmount: true } }), // 6
      ]
      // Previous period queries (only when date-filtered)
      if (startDate) {
        queries.push(
          prisma.payment.aggregate({ where: prevPaymentWhere, _sum: { amount: true } }),           // 7
          prisma.expense.aggregate({ where: prevExpenseWhere, _sum: { amount: true } }),            // 8
          prisma.order.count({ where: prevOrderWhere }),                                            // 9
          prisma.customer.count({ where: prevCustomerWhere }),                                      // 10
          prisma.prescription.count({ where: prevPrescriptionWhere }),                              // 11
        )
      }

      const results = await syncManager.withTimeout(Promise.all(queries), REPORT_TIMEOUT_MS, 'dashboard:stats')
      const totalCustomers = results[0]
      const filteredOrders = results[1]
      const totalPrescriptions = results[2]
      const totalPayments = results[3]
      const revenueBreakdown = results[4]
      const totalExpenses = results[5]
      const orderStats = results[6]
      const previousRevenueAmount = startDate ? (results[7]._sum.amount || 0) : 0
      const previousExpensesAmount = startDate ? (results[8]._sum.amount || 0) : 0
      const prevOrders = startDate ? results[9] : 0
      const prevCustomers = startDate ? results[10] : 0
      const prevPrescriptions = startDate ? results[11] : 0

      // Process results — revenue = payments minus expenses (matches payments page)
      const revenueAmount = totalPayments._sum.amount || 0
      const expensesAmount = totalExpenses._sum.amount || 0
      const netRevenue = revenueAmount - expensesAmount
      const formattedRevenue = Math.round(netRevenue)
      const formattedPayments = Math.round(revenueAmount)

      const previousNetRevenue = previousRevenueAmount - previousExpensesAmount
      const revenueGrowth = previousNetRevenue > 0
        ? Math.round(((netRevenue - previousNetRevenue) / previousNetRevenue) * 100)
        : netRevenue > 0 ? 100 : 0

      const calcGrowth = (current: number, previous: number) =>
        previous > 0 ? Math.round(((current - previous) / previous) * 100) : current > 0 ? 100 : 0
      const customerGrowth = startDate ? calcGrowth(totalCustomers, prevCustomers) : 0
      const orderGrowth = startDate ? calcGrowth(filteredOrders, prevOrders) : 0
      const prescriptionGrowth = startDate ? calcGrowth(totalPrescriptions, prevPrescriptions) : 0

      const orderAmountsTotal = orderStats._sum.totalPrice || 0
      const depositsTotal = orderStats._sum.depositAmount || 0

      const paymentMethodBreakdown = revenueBreakdown.map((item: any) => ({
        method: item.paymentMethod || 'Unknown',
        amount: Math.round(item._sum.amount || 0),
        percentage: formattedPayments > 0 ? Math.round(((item._sum.amount || 0) / formattedPayments) * 100) : 0,
      }))

      // Keep local cache fresh after every online dashboard view (debounced)
      hydrateCurrentUserCache('dashboard-online', false).catch(() => {})
      return {
        data: {
          totalCustomers,
          ordersThisMonth: filteredOrders,
          totalPrescriptions,
          totalRevenue: formattedRevenue,
          totalPayments: formattedPayments,
          totalOrderAmount: Math.round(orderAmountsTotal),
          customerGrowth,
          orderGrowth,
          prescriptionGrowth,
          revenueGrowth,
          paymentMethodBreakdown,
          revenueAnalytics: {
            deposits: Math.round(depositsTotal),
            payments: formattedPayments,
            outstanding: Math.max(0, Math.round(orderAmountsTotal) - formattedPayments),
            collectionRate: orderAmountsTotal > 0 ? Math.round((formattedPayments / orderAmountsTotal) * 100) : 0,
          },
          lastUpdated: new Date().toISOString(),
          filter,
          currency: 'DA',
        },
      }
    } catch (err: any) {
      if (isNetworkError(err)) {
        return { data: localCache.getLocalDashboardStats(params.userId, params.filter) }
      }
      return { error: err.message }
    }
  })

  // ── Dashboard: Revenue Timeline (daily grouped) ─────────────────────────
  ipcMain.handle('dashboard:revenueTimeline', async (_e, params: any) => {
    try {
      requireDb()
      const { userId, filter = 'month', startDate: startParam, endDate: endParam } = params
      const now = new Date()

      let startDate: Date
      let endDate = new Date(now)

      switch (filter) {
        case 'today':
          startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate())
          break
        case 'week': {
          const day = now.getDay()
          startDate = new Date(now)
          startDate.setDate(now.getDate() - day)
          startDate.setHours(0, 0, 0, 0)
          break
        }
        case 'month':
          startDate = new Date(now.getFullYear(), now.getMonth(), 1)
          break
        case 'custom':
          startDate = startParam ? new Date(startParam) : new Date(now.getFullYear(), now.getMonth(), 1)
          if (endParam) {
            endDate = new Date(endParam)
            endDate.setHours(23, 59, 59, 999)
          }
          break
        default:
          startDate = new Date(now.getFullYear(), now.getMonth() - 2, 1)
          break
      }

      // In parallel — these used to run back to back (two full round trips).
      const [payments, expenses] = await syncManager.withTimeout(Promise.all([
        prisma.payment.findMany({
          where: {
            OR: [{ order: { userId } }, { userId }],
            paymentDate: { gte: startDate, lte: endDate },
          },
          select: { amount: true, paymentDate: true },
          orderBy: { paymentDate: 'asc' },
        }),
        prisma.expense.findMany({
          where: {
            userId,
            date: { gte: startDate, lte: endDate },
          },
          select: { amount: true, date: true },
          orderBy: { date: 'asc' },
        }),
      ]), REPORT_TIMEOUT_MS, 'dashboard:revenueTimeline')

      // Group by day
      const dayMap = new Map<string, { revenue: number; expenses: number }>()

      // Fill all days in range
      const cursor = new Date(startDate)
      while (cursor <= endDate) {
        const key = cursor.toISOString().slice(0, 10)
        dayMap.set(key, { revenue: 0, expenses: 0 })
        cursor.setDate(cursor.getDate() + 1)
      }

      for (const p of payments) {
        const key = new Date(p.paymentDate).toISOString().slice(0, 10)
        const entry = dayMap.get(key)
        if (entry) entry.revenue += p.amount
        else dayMap.set(key, { revenue: p.amount, expenses: 0 })
      }

      for (const e of expenses) {
        const key = new Date(e.date).toISOString().slice(0, 10)
        const entry = dayMap.get(key)
        if (entry) entry.expenses += e.amount
        else dayMap.set(key, { revenue: 0, expenses: e.amount })
      }

      const timeline = Array.from(dayMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, vals]) => ({
          date,
          revenue: Math.round(vals.revenue),
          expenses: Math.round(vals.expenses),
          net: Math.round(vals.revenue - vals.expenses),
        }))

      return { data: timeline }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        return { data: localCache.getLocalRevenueTimeline(params.userId, params.filter, params.startDate, params.endDate) }
      }
      return { error: err.message }
    }
  })

  // ── Dashboard: Recent Activity ───────────────────────────────────────────
  ipcMain.handle('dashboard:recentActivity', async (_e, params: any) => {
    try {
      requireDb()
      const { userId, limit = 10 } = params
      const [recentOrders, recentCustomers, recentPayments] = await syncManager.withTimeout(Promise.all([
        prisma.order.findMany({
          where: { userId },
          include: { customer: { select: { firstName: true, lastName: true } } },
          orderBy: [{ createdAt: 'desc' }, { orderNumber: 'desc' }],
          take: limit,
        }),
        prisma.customer.findMany({
          where: { userId },
          orderBy: { createdAt: 'desc' },
          take: limit,
        }),
        prisma.payment.findMany({
          where: { OR: [{ userId }, { order: { userId } }] },
          include: { order: { select: { orderNumber: true, customer: { select: { firstName: true, lastName: true } } } } },
          orderBy: { createdAt: 'desc' },
          take: limit,
        }),
      ]), READ_TIMEOUT_MS, 'dashboard:recentActivity')

      // Merge into a single activity feed sorted by date
      const activities: any[] = []
      recentOrders.forEach((o: any) => activities.push({
        type: 'order', date: o.createdAt, data: {
          orderNumber: o.orderNumber, status: o.status,
          customer: `${o.customer?.firstName || ''} ${o.customer?.lastName || ''}`.trim(),
          amount: o.totalPrice,
        },
      }))
      recentCustomers.forEach((c: any) => activities.push({
        type: 'customer', date: c.createdAt, data: {
          name: `${c.firstName || ''} ${c.lastName || ''}`.trim(),
          phone: c.phone,
        },
      }))
      recentPayments.forEach((p: any) => activities.push({
        type: 'payment', date: p.createdAt, data: {
          amount: p.amount, method: p.paymentMethod,
          orderNumber: p.order?.orderNumber,
          customer: `${p.order?.customer?.firstName || ''} ${p.order?.customer?.lastName || ''}`.trim(),
        },
      }))

      activities.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())

      return { data: activities.slice(0, limit) }
    } catch (err: any) {
      if (isNetworkError(err)) {
        if (!err._offlineFastPath) markDbUnreachable()
        return { data: localCache.getLocalRecentActivity(params.userId, params.limit) }
      }
      return { error: err.message }
    }
  })
}

// ── AI: Scan Ordonnance (Google Gemini direct API) ──────────────────────
function registerAiHandlers() {
  const GEMINI_API_KEY = process.env.GEMINI_API_KEY || ''
  const GEMINI_MODELS = [
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash',
  ]

  const systemPrompt = `You are an expert Algerian ophthalmology assistant specializing in reading optical prescriptions (ordonnances).

Your task: Analyze the provided prescription image and extract ALL optical correction values.

IMPORTANT RULES:
- Algerian prescriptions use French terminology: OD = Oeil Droit (Right Eye), OG/OS = Oeil Gauche (Left Eye)
- VL = Vision de Loin (Distance Vision), VP = Vision de Près (Near Vision)
- SPH = Sphère, CYL = Cylindre, AXE = Axe, ADD = Addition
- EP/PD = Écart Pupillaire (Pupillary Distance)
- Return numeric strings with sign (e.g. "+1.50", "-0.75", "0.00")
- Axis values are integers in degrees (e.g. "90", "180", "0")
- Addition values are always positive (e.g. "+1.50", "+2.00")
- If a value is not present or unreadable, return null
- If there is no VP section, set all VP fields to null
- If there is no VL section, set all VL fields to null
- The "Addition" field for VL is typically null unless explicitly stated
- Pupillary distance (EP) is usually a single number in mm (e.g. "63", "65")

You MUST respond with ONLY a valid JSON object, no markdown, no explanation, no extra text. Just the raw JSON:
{
  "vlRightEyeSphere": string | null,
  "vlRightEyeCylinder": string | null,
  "vlRightEyeAxis": string | null,
  "vlRightEyeAddition": string | null,
  "vlLeftEyeSphere": string | null,
  "vlLeftEyeCylinder": string | null,
  "vlLeftEyeAxis": string | null,
  "vlLeftEyeAddition": string | null,
  "vpRightEyeSphere": string | null,
  "vpRightEyeCylinder": string | null,
  "vpRightEyeAxis": string | null,
  "vpRightEyeAddition": string | null,
  "vpLeftEyeSphere": string | null,
  "vpLeftEyeCylinder": string | null,
  "vpLeftEyeAxis": string | null,
  "vpLeftEyeAddition": string | null,
  "pupillaryDistance": string | null
}`

  // Helper: Google Gemini API call
  async function callGemini(model: string, base64Data: string, mimeType: string): Promise<string> {
    const https = await import('node:https')
    const payload = {
      contents: [{
        parts: [
          { text: systemPrompt },
          { inline_data: { mime_type: mimeType, data: base64Data } }
        ]
      }],
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 1024,
      }
    }
    return new Promise((resolve, reject) => {
      const body = JSON.stringify(payload)
      const req = https.request({
        hostname: 'generativelanguage.googleapis.com',
        path: `/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: 90000,
      }, (res) => {
        let data = ''
        res.on('data', (chunk: string) => { data += chunk })
        res.on('end', () => {
          if (res.statusCode === 429) {
            reject(new Error('RATE_LIMITED'))
          } else if (res.statusCode && res.statusCode >= 400) {
            reject(new Error(`Gemini error ${res.statusCode}: ${data.slice(0, 300)}`))
          } else {
            resolve(data)
          }
        })
      })
      req.on('timeout', () => { req.destroy(); reject(new Error('AI request timed out (90s)')) })
      req.on('error', (e: Error) => reject(e))
      req.write(body)
      req.end()
    })
  }

  ipcMain.handle('ai:scanOrdonnance', async (_e, imageBase64: string) => {
    if (!GEMINI_API_KEY) {
      return { error: 'Clé API Gemini non configurée. Ajoutez GEMINI_API_KEY dans le fichier .env' }
    }
    try {
      // Detect mime type and strip data URI prefix
      let mimeType = 'image/jpeg'
      if (imageBase64.startsWith('data:')) {
        const match = imageBase64.match(/^data:(image\/\w+|application\/pdf);base64,/)
        if (match) mimeType = match[1]
      }
      const base64Data = imageBase64.replace(/^data:[^;]+;base64,/, '')

      // Try each Gemini model with retry on 429
      let lastError = ''
      for (const model of GEMINI_MODELS) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            if (attempt > 0) {
              console.log(`AI scan: retry for ${model} (waiting 2s)...`)
              await new Promise(r => setTimeout(r, 2000))
            }
            console.log(`AI scan: trying ${model}...`)
            const responseText = await callGemini(model, base64Data, mimeType)
            const response = JSON.parse(responseText)
            const textContent = response?.candidates?.[0]?.content?.parts?.[0]?.text
            if (!textContent) { lastError = 'Empty AI response'; continue }

            let jsonStr = textContent.trim()
            const jsonMatch = jsonStr.match(/```(?:json)?\s*([\s\S]*?)```/)
            if (jsonMatch) jsonStr = jsonMatch[1].trim()

            const parsed = JSON.parse(jsonStr)
            console.log(`AI scan: success with ${model}`)
            return { data: parsed }
          } catch (err: any) {
            lastError = err.message || 'Unknown error'
            if (err.message === 'RATE_LIMITED') {
              console.log(`AI scan: 429 on ${model}, attempt ${attempt + 1}`)
              continue
            }
            console.log(`AI scan: ${model} failed: ${lastError}`)
            break // try next model
          }
        }
      }

      return { error: `AI indisponible. Réessayez dans quelques instants. Détail: ${lastError}` }
    } catch (err: any) {
      console.error('AI scan error:', err)
      return { error: err.message || 'Failed to scan prescription image' }
    }
  })
}

// Disconnect Prisma on quit
app.on('before-quit', async () => {
  logInfo('App shutting down')
  closeMonitoring()
  await prisma.$disconnect()
})
