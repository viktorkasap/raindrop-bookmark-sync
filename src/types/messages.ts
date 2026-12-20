// Shared message types for communication between background, popup, and options

export interface MessageRequest {
  action: string;
  data?: unknown;
}

export interface MessageResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  /** Why `saveApiToken` did not save: Raindrop rejected the token, or the check gave no answer about it. */
  tokenCheck?: "invalid" | "unverified";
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
