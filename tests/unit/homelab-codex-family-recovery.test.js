import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProviderConnections: vi.fn(),
  updateProviderConnection: vi.fn(),
  getSettings: vi.fn(),
  resolveConnectionProxyConfig: vi.fn(),
  refreshAndUpdateCredentials: vi.fn(),
  getCodexUsage: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.getProviderConnections,
  updateProviderConnection: mocks.updateProviderConnection,
  getSettings: mocks.getSettings,
  getProxyPools: vi.fn(),
  validateApiKey: vi.fn(),
}));
vi.mock("@/lib/network/connectionProxy", () => ({
  resolveConnectionProxyConfig: mocks.resolveConnectionProxyConfig,
  pickProxyPoolId: vi.fn(),
}));
vi.mock("@/shared/constants/providers.js", () => ({
  FREE_PROVIDERS: {},
  resolveProviderId: (provider) => provider,
}));
vi.mock("@/sse/services/antigravityQuota.js", () => ({
  getAntigravityQuotaCache: () => new Map(),
  getAntigravityModelQuota: () => null,
}));
vi.mock("@/sse/utils/logger.js", () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }));
vi.mock("@/app/api/usage/[connectionId]/route.js", () => ({
  refreshAndUpdateCredentials: mocks.refreshAndUpdateCredentials,
}));
vi.mock("open-sse/services/usage/codex.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
}));
vi.mock("open-sse/services/usage/claude.js", () => ({ getClaudeUsage: vi.fn() }));
vi.mock("open-sse/services/usage.js", () => ({
  getCodexUsage: mocks.getCodexUsage,
  getCodexRateLimitResetCredits: vi.fn(),
  consumeCodexRateLimitResetCredit: vi.fn(),
  consumeClaudeResetGrant: vi.fn(),
  getUsageForProvider: vi.fn(),
}));

// homelab: a confirmed Codex exhaustion also locks the shared quota family. A
// sibling model can be blocked by that family lock alone, so the upstream
// out-of-band reset probe must also consider it.
const MODEL = "gpt-6-astra";
const LOCK_UNTIL = "2099-01-01T00:00:00.000Z";

async function familyLockedConnection() {
  const { codexQuotaLockModel } = await import("@/sse/services/subscriptionQuota.js");
  const familyKey = `modelLock_${codexQuotaLockModel(MODEL)}`;
  return {
    connection: {
      id: "codex-1",
      provider: "codex",
      authType: "oauth",
      accessToken: "token",
      isActive: true,
      testStatus: "unavailable",
      errorCode: 429,
      lastError: "[429]: The usage limit has been reached",
      providerSpecificData: {},
      // The model that hit the limit was a sibling; only the family lock applies to MODEL.
      "modelLock_gpt-6-sol": LOCK_UNTIL,
      [familyKey]: LOCK_UNTIL,
    },
    familyKey,
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.resolveConnectionProxyConfig.mockResolvedValue({});
  mocks.getSettings.mockResolvedValue({ providerStrategies: {} });
  mocks.refreshAndUpdateCredentials.mockImplementation(async (connection) => ({ connection, refreshed: false }));
});

describe("homelab Codex family-lock recovery", () => {
  it("probes and clears a connection blocked only by the shared quota family lock", async () => {
    const { connection, familyKey } = await familyLockedConnection();
    mocks.getProviderConnections.mockResolvedValue([connection]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: false });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(true);
    expect(mocks.updateProviderConnection).toHaveBeenCalledWith("codex-1", expect.objectContaining({
      testStatus: "active",
      [familyKey]: null,
    }));
  });

  it("keeps the family lock while upstream still reports the limit", async () => {
    const { connection } = await familyLockedConnection();
    mocks.getProviderConnections.mockResolvedValue([connection]);
    mocks.getCodexUsage.mockResolvedValue({ limitReached: true });

    const { recoverCodexRateLimitLocks } = await import("@/sse/services/codexQuotaRecovery.js");

    await expect(recoverCodexRateLimitLocks("codex", MODEL)).resolves.toBe(false);
    expect(mocks.updateProviderConnection).not.toHaveBeenCalled();
  });
});
