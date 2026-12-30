import { createHmac, randomBytes } from "node:crypto";
import { CredentialConfigurationError, externalCredential } from "./credential-settings";
import { getDatabaseCacheScope } from "./database-identity";
import { registerRuntimeSecret } from "./logger";
import { createProcessSingleton } from "./process-singleton";
import { writesEnabled } from "./write-gate";

const TOKEN_SIGNING_KEY_CONFIG = "internal.tokenSigningKey.v1";
const KEY_DERIVATION_DOMAIN = "pingufunk-release-token-hmac-v2";
const HEX_KEY_RE = /^[a-f0-9]{64}$/;

export interface ReleaseSigningKeyStore {
  readHexKey(): Promise<string | null>;
  persistHexKeyIfMissing(candidateHex: string): Promise<string>;
}

interface SigningKeyState {
  databaseScope: string;
  cachedDbKey: Buffer | null;
  ephemeralKey: Buffer | null;
  testStore: ReleaseSigningKeyStore | null;
}

function getSigningKeyState(): SigningKeyState {
  const currentScope = getDatabaseCacheScope();
  const state = createProcessSingleton<SigningKeyState>("protocol.releaseSigningKey", () => ({
    databaseScope: currentScope,
    cachedDbKey: null,
    ephemeralKey: null,
    testStore: null,
  }));
  if (state.databaseScope !== currentScope) {
    state.databaseScope = currentScope;
    state.cachedDbKey = null;
  }
  return state;
}

function deriveSigningKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(KEY_DERIVATION_DOMAIN).digest();
}

const prismaSigningKeyStore: ReleaseSigningKeyStore = {
  async readHexKey(): Promise<string | null> {
    const { prisma } = await import("@/lib/db");
    const row = await prisma.config.findUnique({
      where: { key: TOKEN_SIGNING_KEY_CONFIG },
      select: { value: true },
    });
    const trimmed = row?.value?.trim().toLowerCase();
    return trimmed && HEX_KEY_RE.test(trimmed) ? trimmed : null;
  },
  async persistHexKeyIfMissing(candidateHex: string): Promise<string> {
    const { writeTransaction } = await import("@/lib/db");
    return writeTransaction(async (tx) => {
      const existing = await tx.config.findUnique({
        where: { key: TOKEN_SIGNING_KEY_CONFIG },
        select: { value: true },
      });
      const existingHex = existing?.value?.trim().toLowerCase();
      if (existingHex && HEX_KEY_RE.test(existingHex)) {
        return existingHex;
      }
      await tx.config.upsert({
        where: { key: TOKEN_SIGNING_KEY_CONFIG },
        create: { key: TOKEN_SIGNING_KEY_CONFIG, value: candidateHex },
        update: { value: candidateHex },
      });
      return candidateHex;
    });
  },
};

/**
 * Resolve the HMAC-SHA256 key used to sign and verify stateless Newznab release tokens (`v2`):
 * 1. `PINGUFUNK_TOKEN_SECRET(_FILE)` when explicitly configured (fail-closed on misconfiguration),
 * 2. `PINGUFUNK_API_KEY(_FILE)` when explicitly configured (fail-closed on misconfiguration),
 * 3. Persistent 256-bit CSPRNG key in `Config["internal.tokenSigningKey.v1"]` (created once in write mode),
 * 4. Process-ephemeral 256-bit CSPRNG key (`randomBytes(32)`) on read-only cold start without env/DB key
 *    — never derived from default constants such as `DATABASE_URL`.
 */
export async function getReleaseSigningKey(): Promise<Buffer> {
  const tokenSecret = await externalCredential("PINGUFUNK_TOKEN_SECRET");
  if (tokenSecret.configured && tokenSecret.value) {
    return deriveSigningKey(tokenSecret.value);
  }

  const apiKey = await externalCredential("PINGUFUNK_API_KEY");
  if (apiKey.configured && apiKey.value) {
    return deriveSigningKey(apiKey.value);
  }

  const state = getSigningKeyState();
  if (state.cachedDbKey) {
    return state.cachedDbKey;
  }
  if (!writesEnabled() && state.ephemeralKey) {
    return state.ephemeralKey;
  }

  const store = state.testStore ?? prismaSigningKeyStore;
  const storedHex = await store.readHexKey();
  if (storedHex) {
    registerRuntimeSecret(storedHex);
    state.cachedDbKey = Buffer.from(storedHex, "hex");
    return state.cachedDbKey;
  }

  if (writesEnabled()) {
    const generatedHex = randomBytes(32).toString("hex");
    const persistedHex = await store.persistHexKeyIfMissing(generatedHex);
    registerRuntimeSecret(persistedHex);
    state.cachedDbKey = Buffer.from(persistedHex, "hex");
    return state.cachedDbKey;
  }

  // Read-only cold start without env or persisted DB key: generate a process-ephemeral CSPRNG key (0 DB writes).
  if (!state.ephemeralKey) {
    const ephemeral = randomBytes(32);
    registerRuntimeSecret(ephemeral.toString("hex"));
    state.ephemeralKey = ephemeral;
  }
  return state.ephemeralKey;
}

/** Report optional `PINGUFUNK_TOKEN_SECRET(_FILE)` status for `/api/settings` without leaking values. */
export async function getReleaseTokenSecretStatus(): Promise<"present" | "missing" | "invalid"> {
  try {
    const cred = await externalCredential("PINGUFUNK_TOKEN_SECRET");
    return cred.configured && cred.value ? "present" : "missing";
  } catch (error) {
    if (error instanceof CredentialConfigurationError) {
      return "invalid";
    }
    throw error;
  }
}

export function clearReleaseSigningKeyCache(): void {
  const state = getSigningKeyState();
  state.cachedDbKey = null;
  state.ephemeralKey = null;
}

export function createInMemoryReleaseSigningKeyStore(
  initialHex: string | null = null
): ReleaseSigningKeyStore {
  let storedHex = initialHex;
  return {
    async readHexKey() {
      return storedHex;
    },
    async persistHexKeyIfMissing(candidateHex: string) {
      storedHex ??= candidateHex;
      return storedHex;
    },
  };
}

export function setReleaseSigningKeyStoreForTests(store: ReleaseSigningKeyStore | null): void {
  const state = getSigningKeyState();
  state.testStore = store;
  state.cachedDbKey = null;
  state.ephemeralKey = null;
}
