export interface ParsedPrescriptionData {
  vlRightEyeSphere: string | null
  vlRightEyeCylinder: string | null
  vlRightEyeAxis: string | null
  vlRightEyeAddition: string | null
  vlLeftEyeSphere: string | null
  vlLeftEyeCylinder: string | null
  vlLeftEyeAxis: string | null
  vlLeftEyeAddition: string | null
  vpRightEyeSphere: string | null
  vpRightEyeCylinder: string | null
  vpRightEyeAxis: string | null
  vpRightEyeAddition: string | null
  vpLeftEyeSphere: string | null
  vpLeftEyeCylinder: string | null
  vpLeftEyeAxis: string | null
  vpLeftEyeAddition: string | null
  pupillaryDistance: string | null
}

export interface ElectronAPI {
  // Auth
  login: (email: string, password: string) => Promise<{ data?: any; error?: string }>
  logout: () => Promise<{ success?: boolean; error?: string }>
  getSession: () => Promise<{ data?: any; error?: string }>
  onLoggedOut: (callback: () => void) => () => void
  onUserUpdated: (callback: (user: any) => void) => () => void

  // Customers
  getCustomers: (params: { userId: string; query?: string; limit?: number }) => Promise<{ data?: any[]; error?: string }>
  getCustomer: (id: string) => Promise<{ data?: any; error?: string }>
  createCustomer: (customer: any) => Promise<{ data?: any; error?: string }>
  updateCustomer: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteCustomer: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Orders
  getOrders: (params: any) => Promise<{ data?: any; error?: string }>
  getOrder: (id: string) => Promise<{ data?: any; error?: string }>
  createOrder: (order: any) => Promise<{ data?: any; error?: string }>
  updateOrder: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteOrder: (id: string) => Promise<{ success?: boolean; error?: string }>
  getLatestOrderNumber: (userId: string) => Promise<{ data?: string | null }>
  findOrderByNumber: (params: { userId: string; orderNumber: string }) => Promise<{ data?: { id: string; orderNumber: string } | null; error?: string }>

  // Prescriptions
  getPrescriptions: (params: any) => Promise<{ data?: any; error?: string }>
  getPrescription: (id: string) => Promise<{ data?: any; error?: string }>
  createPrescription: (prescription: any) => Promise<{ data?: any; error?: string }>
  updatePrescription: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deletePrescription: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Frames
  getFrames: (params: { userId: string; query?: string }) => Promise<{ data?: any[]; error?: string }>
  createFrame: (frame: any) => Promise<{ data?: any; error?: string }>
  updateFrame: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteFrame: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Lens Types
  getLensTypes: (params: { userId: string; search?: string; limit?: number }) => Promise<{ data?: any; error?: string }>
  createLensType: (lensType: any) => Promise<{ data?: any; error?: string }>
  updateLensType: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteLensType: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Contact Lenses
  getContactLenses: (params: { userId: string; search?: string }) => Promise<{ data?: any[]; error?: string }>
  createContactLens: (contactLens: any) => Promise<{ data?: any; error?: string }>
  updateContactLens: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteContactLens: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Payments
  getLensPrices: (params: { userId: string; search?: string }) => Promise<{ data?: any[]; error?: string }>
  createLensPrice: (lensPrice: any) => Promise<{ data?: any; error?: string }>
  updateLensPrice: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteLensPrice: (id: string) => Promise<{ success?: boolean; error?: string }>
  renameLensPriceGroup: (params: { userId: string; from: string; to: string }) => Promise<{ success?: boolean; error?: string }>
  getPayments: (params: any) => Promise<{ data?: any; error?: string }>
  createPayment: (payment: any) => Promise<{ data?: any; error?: string }>
  deletePayment: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Expenses
  getExpenses: (params: any) => Promise<{ data?: any; error?: string }>
  createExpense: (expense: any) => Promise<{ data?: any; error?: string }>
  updateExpense: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteExpense: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Settings
  getSettings: (userId: string) => Promise<{ data?: any; error?: string }>
  updateSettings: (userId: string, updates: any) => Promise<{ data?: any; error?: string }>

  // Users (Admin)
  getUsers: () => Promise<{ data?: any[]; error?: string }>
  createUser: (userData: any) => Promise<{ data?: any; error?: string }>
  updateUser: (id: string, updates: any) => Promise<{ data?: any; error?: string }>
  deleteUser: (id: string) => Promise<{ success?: boolean; error?: string }>

  // Print
  printSlip: () => Promise<{ success?: boolean; error?: string }>

  // Dashboard
  getDashboardStats: (params: any) => Promise<{ data?: any; error?: string }>
  getRevenueTimeline: (params: any) => Promise<{ data?: { date: string; revenue: number; expenses: number; net: number }[]; error?: string }>
  getRecentActivity: (params: any) => Promise<{ data?: any[]; error?: string }>
  getOrderProfitSummary: (params: { userId: string; filter?: string; startDate?: string; endDate?: string }) => Promise<{ data?: any; error?: string }>

  // AI
  scanOrdonnance: (imageBase64: string) => Promise<{ data?: ParsedPrescriptionData; error?: string }>

  // Connectivity
  checkConnectivity: () => Promise<boolean>
  onConnectivityStatus: (callback: (online: boolean) => void) => () => void

  // Sync
  getSyncStatus: () => Promise<SyncStatus>
  hydrateSyncCache: () => Promise<{ success: boolean; pendingItems: number; isOnline: boolean }>
  diagnoseSync: () => Promise<SyncDiagnosis>
  relinkSyncOrder: (params: { localOrderId: string; serverOrderId: string }) => Promise<{ success?: boolean; requeued?: number; error?: string }>
  discardSyncItem: (params: { id: string; action?: string }) => Promise<{ success?: boolean; removed?: number; error?: string }>
  retrySyncNow: () => Promise<{ success: boolean; requeued: number }>
  onSyncStatus: (callback: (status: SyncStatus) => void) => () => void

  // Mobile Scanner Bridge (Expo companion)
  getMobileScannerInfo: () => Promise<MobileScannerInfo>
  regenerateMobileScannerToken: () => Promise<MobileScannerInfo>
  onMobileScannerScan: (callback: (value: string) => void) => () => void
  onMobileScannerClientChange: (callback: (count: number) => void) => () => void
  onMobileScannerServerError: (callback: (message: string | null) => void) => () => void

  // Updater
  checkUpdate: () => Promise<{ success?: boolean; error?: string }>
  downloadUpdate: () => Promise<{ success?: boolean; error?: string }>
  installUpdate: () => Promise<void>
  onUpdaterStatus: (callback: (status: UpdaterStatus) => void) => () => void
}

export interface SyncStatus {
  isOnline: boolean
  pendingItems: number
  quarantinedItems?: number
  /** True while a sync run is actively processing the queue. */
  syncing?: boolean
  /** Items handled so far in the current run (only present during a run). */
  done?: number
  /** Total items in the current run (only present during a run). */
  total?: number
}

export interface SyncOrderCandidate {
  id: string
  orderNumber: string
  totalPrice: number | null
  createdAt: string
  customerName: string
}

export interface SyncUnresolvedPayment {
  queueId: string
  quarantined: boolean
  amount: number
  paymentMethod?: string
  paymentDate?: string
  localOrderId: string
  localOrder: { orderNumber: string; totalPrice: number | null; createdAt: string; customerName: string } | null
  candidates: SyncOrderCandidate[]
}

export interface SyncDiagnosis {
  pendingItems: number
  quarantinedItems: number
  isOnline: boolean
  items: Array<{ id: string; action: string; kind: string; quarantined: boolean; reason: string | null; retries: number; resolved: boolean; amount?: number; orderNumber?: string }>
  unresolvedPayments: SyncUnresolvedPayment[]
  error?: string
}

export interface MobileScannerInfo {
  url: string
  lanIp: string
  port: number
  token: string
  connectedDevices: number
  /** Set if the WebSocket server failed to bind (e.g. port already in use). */
  serverError: string | null
}

export interface UpdaterStatus {
  type: 'checking-for-update' | 'update-available' | 'update-not-available' | 'download-progress' | 'update-downloaded' | 'error'
  data?: {
    version?: string
    releaseDate?: string
    releaseNotes?: string
    percent?: number
    bytesPerSecond?: number
    transferred?: number
    total?: number
    message?: string
  }
}

declare global {
  interface Window {
    electronAPI: ElectronAPI
  }
}
