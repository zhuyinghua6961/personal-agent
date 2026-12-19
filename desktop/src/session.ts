export interface SecretVault {
  isAvailable(): boolean;
  encrypt(plain: string): string;
  decrypt(cipher: string): string;
}

export interface PersistedSession {
  encryptedRefreshToken?: string;
  refreshExpiresAt?: number;
}

export interface SessionTokens {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}

export class SessionStore {
  private accessToken?: string;
  private accessExpiresAt = 0;
  private refreshToken?: string;
  private refreshExpiresAt = 0;
  private refreshInFlight: Promise<boolean> | null = null;
  private sessionEpoch = 0;

  constructor(
    private readonly vault: SecretVault,
    private readonly onPersist: (state: PersistedSession) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

  isPersistenceAvailable(): boolean {
    return this.vault.isAvailable();
  }

  restore(persisted: PersistedSession): void {
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.refreshToken = undefined;
    this.refreshExpiresAt = 0;
    if (!persisted.encryptedRefreshToken || !this.vault.isAvailable()) {
      return;
    }
    if (persisted.refreshExpiresAt && persisted.refreshExpiresAt <= this.now()) {
      this.onPersist({});
      return;
    }
    try {
      const decrypted = this.vault.decrypt(persisted.encryptedRefreshToken);
      if (decrypted) {
        this.refreshToken = decrypted;
        this.refreshExpiresAt = persisted.refreshExpiresAt ?? 0;
      }
    } catch {
      // Clear unreadable ciphertext (e.g., OS keychain reset).
      this.onPersist({});
    }
  }

  getEpoch(): number {
    return this.sessionEpoch;
  }

  hasValidAccessToken(skewMs = 5_000): boolean {
    return Boolean(this.accessToken && (!this.accessExpiresAt || this.accessExpiresAt - skewMs > this.now()));
  }

  hasValidRefreshToken(skewMs = 5_000): boolean {
    return Boolean(this.refreshToken && (!this.refreshExpiresAt || this.refreshExpiresAt - skewMs > this.now()));
  }

  hasSession(): boolean {
    return this.hasValidAccessToken() || this.hasValidRefreshToken();
  }

  getAccessToken(): string | undefined {
    return this.hasValidAccessToken() ? this.accessToken : undefined;
  }

  getRefreshToken(): string | undefined {
    return this.hasValidRefreshToken() ? this.refreshToken : undefined;
  }

  shouldProactivelyRefresh(leadMs = 5 * 60_000): boolean {
    if (!this.hasValidRefreshToken()) return false;
    if (!this.accessToken) return true;
    return this.accessExpiresAt > 0 && this.accessExpiresAt - leadMs <= this.now();
  }

  setTokens(tokens: SessionTokens, expectedEpoch?: number): boolean {
    if (expectedEpoch !== undefined && expectedEpoch !== this.sessionEpoch) {
      return false;
    }
    this.accessToken = tokens.accessToken;
    this.accessExpiresAt = tokens.accessExpiresAt;
    this.refreshToken = tokens.refreshToken;
    this.refreshExpiresAt = tokens.refreshExpiresAt;
    if (this.vault.isAvailable()) {
      this.onPersist({
        encryptedRefreshToken: this.vault.encrypt(tokens.refreshToken),
        refreshExpiresAt: tokens.refreshExpiresAt || undefined,
      });
    } else {
      this.onPersist({});
    }
    return true;
  }

  clear(): void {
    this.sessionEpoch += 1;
    this.accessToken = undefined;
    this.accessExpiresAt = 0;
    this.refreshToken = undefined;
    this.refreshExpiresAt = 0;
    this.onPersist({});
  }

  runSingleFlightRefresh(task: (refreshToken: string, epoch: number) => Promise<boolean>): Promise<boolean> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }
    const refreshToken = this.getRefreshToken();
    if (!refreshToken) {
      this.clear();
      return Promise.resolve(false);
    }
    const epoch = this.sessionEpoch;
    const promise = task(refreshToken, epoch).finally(() => {
      if (this.refreshInFlight === promise) {
        this.refreshInFlight = null;
      }
    });
    this.refreshInFlight = promise;
    return promise;
  }
}

export function parseTokenExpiry(raw: unknown): number {
  if (typeof raw !== 'string') return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}
