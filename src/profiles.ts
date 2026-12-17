import { deleteMode, type DeleteMode } from "./permissions.js";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assert } from "./errors.js";
import { EncryptedVault, vaultPaths } from "./vault.js";

/** A local connection profile. The normal CLI stores it in the encrypted vault. */
export interface MailboxProfile {
  name: string;
  smtp_host: string;
  smtp_port: number;
  smtp_username: string;
  smtp_security: "implicit_tls" | "starttls";
  imap_host: string;
  imap_port: number;
  imap_username: string;
  mail_from_address: string;
  mail_from_name: string;
  allowed_from_addresses: string[];
  ca_file?: string;
}
interface VaultProfileRecord {
  delete_mode?: DeleteMode;
  profile: MailboxProfile;
  smtp_password: string;
  imap_password: string;
}

const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function profileRoot(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.MAILBOX_PROFILES_DIR ?? "data/mailboxes");
}

export function assertProfileName(name: string): void {
  assert(
    namePattern.test(name),
    "CONFIG_ERROR",
    "Mailbox profile name must contain 1-64 letters, digits, underscore or hyphen.",
  );
}

function checkedRoot(root: string): string {
  const absolute = resolve(root);
  try {
    const item = lstatSync(absolute);
    assert(
      !item.isSymbolicLink(),
      "UNSAFE_PATH",
      "Mailbox profile directory must not be a symlink.",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return absolute;
}

function checkedProfileDir(root: string, name: string): string {
  assertProfileName(name);
  const directory = join(checkedRoot(root), name);
  try {
    const item = lstatSync(directory);
    assert(
      !item.isSymbolicLink(),
      "UNSAFE_PATH",
      "Mailbox profile must not be a symlink.",
    );
    assert(
      item.isDirectory(),
      "CONFIG_ERROR",
      "Mailbox profile is not a directory.",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return directory;
}

function readSecret(path: string): string {
  let item: ReturnType<typeof lstatSync>;
  try {
    item = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      assert(false, "CONFIG_ERROR", "Mailbox profile secret file is missing.");
    throw error;
  }
  assert(
    item.isFile() && !item.isSymbolicLink(),
    "UNSAFE_PATH",
    "Mailbox secret must be a regular file.",
  );
  assert(
    (item.mode & 0o077) === 0,
    "UNSAFE_SECRET",
    "Mailbox secret file must be private (0600).",
  );
  const value = readFileSync(path, "utf8").replace(/\r?\n$/, "");
  assert(
    value.length > 0 && !/[\r\n\0]/.test(value),
    "CONFIG_ERROR",
    "Mailbox secret must be a non-empty single line.",
  );
  return value;
}

function operatorSecret(env: NodeJS.ProcessEnv, filename: string): string {
  assert(
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(filename),
    "UNSAFE_PATH",
    "Secret file must be a simple filename in the operator secret directory.",
  );
  const root = resolve(env.MAILBOX_SECRET_DIR ?? "secrets/mailbox-secrets");
  try {
    const item = lstatSync(root);
    assert(
      !item.isSymbolicLink() && item.isDirectory(),
      "UNSAFE_PATH",
      "Mailbox secret directory must be a real directory.",
    );
    assert(
      (item.mode & 0o077) === 0,
      "UNSAFE_SECRET",
      "Mailbox secret directory must be private (0700).",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "Mailbox secret directory is missing; create it on the operator terminal.",
      );
    throw error;
  }
  return readSecret(join(root, filename));
}

function readProfile(root: string, name: string): MailboxProfile {
  const directory = checkedProfileDir(root, name);
  const metadataPath = join(directory, "profile.json");
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(metadataPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      assert(false, "CONFIG_ERROR", "Mailbox profile does not exist.");
    throw error;
  }
  assert(
    metadata.isFile() && !metadata.isSymbolicLink(),
    "UNSAFE_PATH",
    "Mailbox profile metadata must be a regular file.",
  );
  const profile = JSON.parse(
    readFileSync(metadataPath, "utf8"),
  ) as Partial<MailboxProfile>;
  assert(
    profile.name === name,
    "CONFIG_ERROR",
    "Mailbox profile name does not match its directory.",
  );
  assert(
    typeof profile.smtp_host === "string" && profile.smtp_host.length > 0,
    "CONFIG_ERROR",
    "Mailbox profile has no SMTP host.",
  );
  assert(
    typeof profile.imap_host === "string" && profile.imap_host.length > 0,
    "CONFIG_ERROR",
    "Mailbox profile has no IMAP host.",
  );
  assert(
    typeof profile.smtp_username === "string" &&
      profile.smtp_username.length > 0,
    "CONFIG_ERROR",
    "Mailbox profile has no SMTP username.",
  );
  assert(
    typeof profile.imap_username === "string" &&
      profile.imap_username.length > 0,
    "CONFIG_ERROR",
    "Mailbox profile has no IMAP username.",
  );
  assert(
    profile.smtp_security === "implicit_tls" ||
      profile.smtp_security === "starttls",
    "CONFIG_ERROR",
    "Mailbox profile has invalid SMTP security.",
  );
  assert(
    Number.isSafeInteger(profile.smtp_port) &&
      profile.smtp_port! > 0 &&
      profile.smtp_port! <= 65535,
    "CONFIG_ERROR",
    "Mailbox profile has invalid SMTP port.",
  );
  assert(
    Number.isSafeInteger(profile.imap_port) &&
      profile.imap_port! > 0 &&
      profile.imap_port! <= 65535,
    "CONFIG_ERROR",
    "Mailbox profile has invalid IMAP port.",
  );
  assert(
    typeof profile.mail_from_address === "string" &&
      profile.mail_from_address.length > 0,
    "CONFIG_ERROR",
    "Mailbox profile has no sender address.",
  );
  assert(
    typeof profile.mail_from_name === "string",
    "CONFIG_ERROR",
    "Mailbox profile has no sender name.",
  );
  assert(
    Array.isArray(profile.allowed_from_addresses) &&
      profile.allowed_from_addresses.every((item) => typeof item === "string"),
    "CONFIG_ERROR",
    "Mailbox profile has invalid aliases.",
  );
  if (profile.ca_file !== undefined)
    assert(
      typeof profile.ca_file === "string",
      "CONFIG_ERROR",
      "Mailbox profile has invalid CA path.",
    );
  // Verify both secret files before returning any profile-derived values.
  readSecret(join(directory, "smtp_password"));
  readSecret(join(directory, "imap_password"));
  return profile as MailboxProfile;
}

/** Values used by loadConfig. Secrets are read only into the current process. */
export function selectedProfileValues(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const name = selectedProfileName(env);
  if (!name) return {};
  const encrypted = readVaultProfile(env, name);
  if (encrypted) {
    return {
      MAILU_DELETE_MODE: deleteMode(encrypted.delete_mode ?? "deny"),
      SMTP_HOST: encrypted.profile.smtp_host,
      SMTP_PORT: String(encrypted.profile.smtp_port),
      SMTP_USERNAME: encrypted.profile.smtp_username,
      SMTP_PASSWORD: encrypted.smtp_password,
      SMTP_SECURITY: encrypted.profile.smtp_security,
      IMAP_HOST: encrypted.profile.imap_host,
      IMAP_PORT: String(encrypted.profile.imap_port),
      IMAP_USERNAME: encrypted.profile.imap_username,
      IMAP_PASSWORD: encrypted.imap_password,
      IMAP_SECURITY: "implicit_tls",
      MAIL_FROM_ADDRESS: encrypted.profile.mail_from_address,
      MAIL_FROM_NAME: encrypted.profile.mail_from_name,
      ALLOWED_FROM_ADDRESSES:
        encrypted.profile.allowed_from_addresses.join(","),
      TLS_CA_FILE: encrypted.profile.ca_file ?? "",
    };
  }
  const root = profileRoot(env);
  const profile = readProfile(root, name);
  const directory = checkedProfileDir(root, name);
  return {
    MAILU_DELETE_MODE: deleteMode(
      ("delete_mode" in profile ? profile.delete_mode : undefined) ?? "deny",
    ),
    SMTP_HOST: profile.smtp_host,
    SMTP_PORT: String(profile.smtp_port),
    SMTP_USERNAME: profile.smtp_username,
    SMTP_PASSWORD: readSecret(join(directory, "smtp_password")),
    SMTP_SECURITY: profile.smtp_security,
    IMAP_HOST: profile.imap_host,
    IMAP_PORT: String(profile.imap_port),
    IMAP_USERNAME: profile.imap_username,
    IMAP_PASSWORD: readSecret(join(directory, "imap_password")),
    IMAP_SECURITY: "implicit_tls",
    MAIL_FROM_ADDRESS: profile.mail_from_address,
    MAIL_FROM_NAME: profile.mail_from_name,
    ALLOWED_FROM_ADDRESSES: profile.allowed_from_addresses.join(","),
    TLS_CA_FILE: profile.ca_file ?? "",
  };
}

export function selectedProfileName(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return env.MAILBOX_PROFILE?.trim() || activeVaultProfile(env);
}

function vaultFor(env: NodeJS.ProcessEnv): EncryptedVault | undefined {
  const paths = vaultPaths(env);
  try {
    return new EncryptedVault(paths.file, paths.keyFile);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" ||
      (error instanceof Error &&
        "code" in error &&
        (error as { code?: string }).code === "VAULT_NOT_INITIALIZED")
    )
      return undefined;
    throw error;
  }
}

function activeVaultProfile(env: NodeJS.ProcessEnv): string | undefined {
  const vault = vaultFor(env);
  if (!vault) return undefined;
  try {
    const document = vault.read();
    if (document.active_profile && document.profiles[document.active_profile])
      return document.active_profile;
    return Object.keys(document.profiles).sort()[0];
  } finally {
    vault.close();
  }
}

function readVaultProfile(
  env: NodeJS.ProcessEnv,
  name: string,
): VaultProfileRecord | undefined {
  const vault = vaultFor(env);
  if (!vault) return undefined;
  try {
    const value = vault.read().profiles[name] as VaultProfileRecord | undefined;
    if (!value) return undefined;
    const profile = value.profile;
    assert(
      profile?.name === name,
      "CONFIG_ERROR",
      "Encrypted mailbox profile name does not match its key.",
    );
    assert(
      typeof value.smtp_password === "string" &&
        value.smtp_password.length > 0 &&
        !/[\r\n\0]/.test(value.smtp_password),
      "CONFIG_ERROR",
      "Encrypted SMTP password is invalid.",
    );
    assert(
      typeof value.imap_password === "string" &&
        value.imap_password.length > 0 &&
        !/[\r\n\0]/.test(value.imap_password),
      "CONFIG_ERROR",
      "Encrypted IMAP password is invalid.",
    );
    return value;
  } finally {
    vault.close();
  }
}

export function writeVaultProfile(
  env: NodeJS.ProcessEnv,
  profile: MailboxProfile,
  smtpPassword: string,
  imapPassword: string,
): void {
  assertProfileName(profile.name);
  assert(
    smtpPassword.length > 0 && !/[\r\n\0]/.test(smtpPassword),
    "CONFIG_ERROR",
    "SMTP password must be a non-empty single line.",
  );
  assert(
    imapPassword.length > 0 && !/[\r\n\0]/.test(imapPassword),
    "CONFIG_ERROR",
    "IMAP password must be a non-empty single line.",
  );
  const paths = vaultPaths(env),
    vault = (() => {
      try {
        return new EncryptedVault(paths.file, paths.keyFile);
      } catch (error) {
        if (
          ["ENOENT", "VAULT_NOT_INITIALIZED"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          return EncryptedVault.initialize(paths.file, paths.keyFile);
        throw error;
      }
    })();
  try {
    vault.update((document) => {
      document.profiles[profile.name] = {
        profile,
        smtp_password: smtpPassword,
        imap_password: imapPassword,
      } satisfies VaultProfileRecord;
      document.active_profile = profile.name;
    });
  } finally {
    vault.close();
  }
}

/** Replace credentials for an existing profile without changing its endpoints. */
export function updateVaultProfilePasswords(
  env: NodeJS.ProcessEnv,
  name: string,
  smtpPassword: string,
  imapPassword: string,
): void {
  assertProfileName(name);
  assert(
    smtpPassword.length > 0 && !/[\r\n\0]/.test(smtpPassword),
    "CONFIG_ERROR",
    "SMTP password must be a non-empty single line.",
  );
  assert(
    imapPassword.length > 0 && !/[\r\n\0]/.test(imapPassword),
    "CONFIG_ERROR",
    "IMAP password must be a non-empty single line.",
  );
  const vault = vaultFor(env);
  if (!vault) throw new Error("Encrypted mailbox vault is not initialized.");
  try {
    vault.update((document) => {
      const value = document.profiles[name] as VaultProfileRecord | undefined;
      assert(value, "CONFIG_ERROR", "Mailbox profile does not exist.");
      value.smtp_password = smtpPassword;
      value.imap_password = imapPassword;
    });
  } finally {
    vault.close();
  }
}

export function updateVaultProfilePasswordsFromSecretFiles(
  env: NodeJS.ProcessEnv,
  name: string,
  smtpPasswordFile: string,
  imapPasswordFile: string,
): void {
  updateVaultProfilePasswords(
    env,
    name,
    operatorSecret(env, smtpPasswordFile),
    operatorSecret(env, imapPasswordFile),
  );
}

export function listVaultProfiles(
  env: NodeJS.ProcessEnv = process.env,
): ProfileSummary[] {
  const vault = vaultFor(env);
  if (!vault) return [];
  try {
    return Object.values(vault.read().profiles)
      .map((value) => {
        const record = value as VaultProfileRecord;
        return {
          ...record.profile,
          delete_mode: deleteMode(record.delete_mode ?? "deny"),
        };
      })
      .filter((profile) => Boolean(profile?.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((profile) => ({ ...profile, directory: vault.path }));
  } finally {
    vault.close();
  }
}

export function setDeleteMode(
  env: NodeJS.ProcessEnv,
  name: string,
  mode: string,
) {
  assertProfileName(name);
  const policy = deleteMode(mode);
  const vault = vaultFor(env);
  assert(vault, "CONFIG_ERROR", "No encrypted mailbox vault.");
  try {
    vault.update((document) => {
      const record = document.profiles[name] as VaultProfileRecord | undefined;
      assert(
        record?.profile?.name === name,
        "CONFIG_ERROR",
        "Unknown mailbox profile.",
      );
      record.delete_mode = policy;
    });
  } finally {
    vault.close();
  }
}

export function removeVaultProfile(env: NodeJS.ProcessEnv, name: string): void {
  assertProfileName(name);
  const vault = vaultFor(env);
  if (!vault) throw new Error("Encrypted mailbox vault is not initialized.");
  try {
    vault.update((document) => {
      assert(
        document.profiles[name],
        "CONFIG_ERROR",
        "Mailbox profile does not exist.",
      );
      delete document.profiles[name];
      if (document.active_profile === name)
        document.active_profile = Object.keys(document.profiles).sort()[0];
    });
  } finally {
    vault.close();
  }
}

export function setActiveVaultProfile(
  env: NodeJS.ProcessEnv,
  name: string,
): void {
  assertProfileName(name);
  const vault = vaultFor(env);
  if (!vault) throw new Error("Encrypted mailbox vault is not initialized.");
  try {
    vault.update((document) => {
      assert(
        document.profiles[name],
        "CONFIG_ERROR",
        "Mailbox profile does not exist.",
      );
      document.active_profile = name;
    });
  } finally {
    vault.close();
  }
}

export function writeVaultProfileFromSecretFiles(
  env: NodeJS.ProcessEnv,
  profile: MailboxProfile,
  smtpPasswordFile: string,
  imapPasswordFile: string,
): void {
  writeVaultProfile(
    env,
    profile,
    operatorSecret(env, smtpPasswordFile),
    operatorSecret(env, imapPasswordFile),
  );
}

export interface ProfileSummary extends MailboxProfile {
  directory: string;
  delete_mode?: DeleteMode;
}

export async function listProfiles(root: string): Promise<ProfileSummary[]> {
  const absolute = checkedRoot(root);
  try {
    const entries = await readdir(absolute, { withFileTypes: true });
    const results: ProfileSummary[] = [];
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !namePattern.test(entry.name)
      )
        continue;
      try {
        const profile = readProfile(absolute, entry.name);
        results.push({ ...profile, directory: join(absolute, entry.name) });
      } catch {
        // Do not expose malformed profile contents. The operator can inspect
        // the private directory and remove or repair the profile explicitly.
      }
    }
    return results.sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function removeProfile(root: string, name: string): Promise<void> {
  const directory = checkedProfileDir(root, name);
  await stat(directory);
  await rm(directory, { recursive: true, force: false });
}

export async function writeProfile(
  root: string,
  profile: MailboxProfile,
  smtpPassword: string,
  imapPassword: string,
): Promise<void> {
  assertProfileName(profile.name);
  assert(
    !/[\r\n\0]/.test(smtpPassword) && smtpPassword.length > 0,
    "CONFIG_ERROR",
    "SMTP password must be a non-empty single line.",
  );
  assert(
    !/[\r\n\0]/.test(imapPassword) && imapPassword.length > 0,
    "CONFIG_ERROR",
    "IMAP password must be a non-empty single line.",
  );
  const absolute = checkedRoot(root);
  mkdirSync(absolute, { recursive: true, mode: 0o700 });
  chmodSync(absolute, 0o700);
  const directory = join(absolute, profile.name);
  mkdirSync(directory, { recursive: false, mode: 0o700 });
  try {
    writeFileSync(
      join(directory, "profile.json"),
      JSON.stringify(profile, null, 2) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    writeFileSync(join(directory, "smtp_password"), smtpPassword + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    writeFileSync(join(directory, "imap_password"), imapPassword + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

export function profileMetadata(
  profile: ProfileSummary,
): Omit<ProfileSummary, "directory"> {
  const { directory: _directory, ...metadata } = profile;
  void _directory;
  return metadata;
}
