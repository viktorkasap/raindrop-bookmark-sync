// Shared message types for communication between background, popup, and options

export interface MessageRequest {
  action: string;
  data?: unknown;
}

export interface MessageResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  /** `verifyApiToken` only: Raindrop rejected the token, as opposed to a check that did not get an answer about it. */
  invalidToken?: boolean;
}

export interface SyncStatus {
  isAuthenticated: boolean;
  isEnabled: boolean;
  isSyncing: boolean;
  mappingsCount: number;
  linksCount: number;
  lastSyncTime: number;
  lastSyncStatus: string;
  userName?: string;
}
