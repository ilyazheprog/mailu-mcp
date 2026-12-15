import {
  constants,
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  fsyncSync,
  renameSync,
  unlinkSync,
  mkdirSync,
  lstatSync,
  fstatSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { AppError, assert } from "./errors.js";

export interface VaultDocument {
  version: 1;
  active_profile?: string;
  settings: Record<string, string>;
  profiles: Record<string, unknown>;
  mailboxes: Record<string, unknown>;
}
const magic = Buffer.from("MAILUVAULT\x01");
const maxVaultBytes = 256 * 1024 * 1024;
const empty = (): VaultDocument => ({
  version: 1,
  settings: {},
  profiles: {},
  mailboxes: {},
});

export function vaultPaths(env: NodeJS.ProcessEnv = process.env) {
  return {
    file: resolve(env.MAILU_VAULT_FILE ?? "data/mailu.vault"),
    keyFile: resolve(env.MAILU_VAULT_KEY_FILE ?? "secrets/mailu-vault.key"),
  };
}

function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  assert(
    realpathSync(path) === resolve(path),
    "UNSAFE_PATH",
    "Vault directories must not contain symlinks.",
  );
}

function privateFile(path: string, maxBytes: number): Buffer {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new AppError("UNSAFE_PATH", "Vault and key must not be symlinks.");
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new AppError(
        "VAULT_NOT_INITIALIZED",
        "Run mailbox add NAME in your local terminal to configure the encrypted vault.",
      );
    throw error;
  }
  try {
    const item = fstatSync(fd);
    assert(
      item.isFile() && (item.mode & 0o077) === 0,
      "UNSAFE_SECRET",
      "Vault and key must be regular private files (0600).",
    );
    assert(
      item.size <= maxBytes,
      "VAULT_TOO_LARGE",
      "Encrypted file exceeds its size limit.",
    );
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Authenticated encryption only; no plaintext temporary files or adjacent secret keys. */
export class EncryptedVault {
  private key: Buffer;
  private closed = false;
  readonly path: string;
  constructor(
    path: string,
    readonly keyFile: string,
  ) {
    this.path = resolve(path);
    assert(
      realpathSync(dirname(this.path)) === dirname(this.path),
      "UNSAFE_PATH",
      "Vault directory must not contain symlinks.",
    );
    assert(
      realpathSync(dirname(resolve(keyFile))) === dirname(resolve(keyFile)),
      "UNSAFE_PATH",
      "Key directory must not contain symlinks.",
    );
    this.key = privateFile(keyFile, 32);
    assert(
      this.key.length === 32,
      "INVALID_VAULT_KEY",
      "Vault key must contain exactly 32 bytes.",
    );
    this.read(); // Fail closed for wrong keys, tampering or unsupported formats.
  }

  static initialize(path: string, keyFile: string): EncryptedVault {
    privateDirectory(dirname(resolve(path)));
    privateDirectory(dirname(resolve(keyFile)));
    assert(
      resolve(path) !== resolve(keyFile),
      "CONFIG_ERROR",
      "Vault and key must use different paths.",
    );
    let exists = false;
    try {
      lstatSync(path);
      exists = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (exists) return new EncryptedVault(path, keyFile);
    let keyExists = false;
    try {
      lstatSync(keyFile);
      keyExists = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (!keyExists) {
      const key = randomBytes(32);
      const fd = openSync(
        keyFile,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, key);
        fsyncSync(fd);
      } finally {
        key.fill(0);
        closeSync(fd);
      }
      const parent = openSync(
        dirname(resolve(keyFile)),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
    }
    // The key is deliberately never returned or printed.
    const key = privateFile(keyFile, 32);
    assert(
      key.length === 32,
      "INVALID_VAULT_KEY",
      "Vault key must contain exactly 32 bytes.",
    );
    const plaintext = Buffer.from(JSON.stringify(empty()));
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.concat([magic, Buffer.from("state")]));
    const encrypted = Buffer.concat([
      magic,
      nonce,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const fd = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(fd, encrypted);
      fsyncSync(fd);
    } finally {
      plaintext.fill(0);
      key.fill(0);
      closeSync(fd);
    }
    const parent = openSync(
      dirname(resolve(path)),
      constants.O_RDONLY | constants.O_DIRECTORY,
    );
    try {
      fsyncSync(parent);
    } finally {
      closeSync(parent);
    }
    return new EncryptedVault(path, keyFile);
  }

  seal(plaintext: Buffer, purpose: string): Buffer {
    assert(!this.closed, "VAULT_CLOSED", "Vault is closed.");
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.concat([magic, Buffer.from(purpose)]));
    return Buffer.concat([
      magic,
      nonce,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
  }
  open(encrypted: Buffer, purpose: string): Buffer {
    assert(!this.closed, "VAULT_CLOSED", "Vault is closed.");
    assert(
      encrypted.length >= magic.length + 28 &&
        encrypted.subarray(0, magic.length).equals(magic),
      "VAULT_FORMAT",
      "Unsupported encrypted file format.",
    );
    try {
      const start = magic.length,
        decipher = createDecipheriv(
          "aes-256-gcm",
          this.key,
          encrypted.subarray(start, start + 12),
        );
      decipher.setAAD(Buffer.concat([magic, Buffer.from(purpose)]));
      decipher.setAuthTag(encrypted.subarray(-16));
      return Buffer.concat([
        decipher.update(encrypted.subarray(start + 12, -16)),
        decipher.final(),
      ]);
    } catch {
      throw new AppError(
        "VAULT_AUTH_FAILED",
        "Encrypted file cannot be authenticated. Check the key or restore an intact backup; it will not be overwritten.",
      );
    }
  }
  read(): VaultDocument {
    const bytes = this.open(privateFile(this.path, maxVaultBytes), "state");
    try {
      const value = JSON.parse(bytes.toString("utf8")) as VaultDocument;
      assert(
        value.version === 1 &&
          value.settings &&
          value.profiles &&
          value.mailboxes &&
          [value.settings, value.profiles, value.mailboxes].every(
            (v) => typeof v === "object" && !Array.isArray(v),
          ),
        "VAULT_FORMAT",
        "Unsupported encrypted vault schema.",
      );
      return value;
    } finally {
      bytes.fill(0);
    }
  }

  private lock(): () => void {
    const lockPath = `${this.path}.lock`;
    let fd: number;
    try {
      fd = openSync(
        lockPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Only recover locks left by a dead process; a live writer fails closed.
      const stat = lstatSync(lockPath);
      assert(
        stat.isFile() && !stat.isSymbolicLink(),
        "UNSAFE_PATH",
        "Invalid vault lock.",
      );
      const owner = JSON.parse(
        privateFile(lockPath, 1024).toString("utf8"),
      ) as { pid: number };
      assert(
        Number.isSafeInteger(owner.pid) && owner.pid > 0,
        "VAULT_BUSY",
        "Invalid vault lock; operator review required.",
      );
      try {
        process.kill(owner.pid, 0);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ESRCH") {
          const current = lstatSync(lockPath);
          if (current.ino === stat.ino && current.dev === stat.dev)
            unlinkSync(lockPath);
          // Do not race to delete a replacement lock.
          return this.lock();
        }
      }
      throw new AppError(
        "VAULT_BUSY",
        "Another process is updating the vault. Retry this operation after it completes.",
        true,
      );
    }
    const identity = fstatSync(fd);
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, id: randomUUID() }));
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      unlinkSync(lockPath);
      throw error;
    }
    return () => {
      closeSync(fd);
      try {
        const current = lstatSync(lockPath);
        if (current.ino === identity.ino && current.dev === identity.dev)
          unlinkSync(lockPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    };
  }

  update<T>(operation: (document: VaultDocument) => T): T {
    const unlock = this.lock();
    let temporary: string | undefined;
    try {
      const document = this.read(),
        result = operation(document);
      assert(
        !(result instanceof Promise),
        "ASYNC_TRANSACTION",
        "Vault transactions must be synchronous.",
      );
      const plaintext = Buffer.from(JSON.stringify(document));
      let encrypted: Buffer;
      try {
        encrypted = this.seal(plaintext, "state");
      } finally {
        plaintext.fill(0);
      }
      assert(
        encrypted.length <= maxVaultBytes,
        "VAULT_TOO_LARGE",
        "Vault size limit reached; no changes were saved.",
      );
      temporary = `${this.path}.${randomUUID()}.tmp`;
      const fd = openSync(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        writeFileSync(fd, encrypted);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.path);
      temporary = undefined;
      const parent = openSync(
        dirname(this.path),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      return result;
    } finally {
      if (temporary) {
        try {
          unlinkSync(temporary);
        } catch {
          /* ciphertext only */
        }
      }
      unlock();
    }
  }
  close() {
    this.key.fill(0);
    this.closed = true;
  }
}
