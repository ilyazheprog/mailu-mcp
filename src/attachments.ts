import { constants } from "node:fs";
import { mkdir, lstat, open, realpath, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { assert } from "./errors.js";
import type { Attachment } from "./model.js";
import type { Config } from "./config.js";
import type { StorageLike } from "./storage.js";
export class Attachments {
  constructor(
    private storage: StorageLike,
    private config: Config,
  ) {}
  async initialize() {
    await mkdir(this.config.attachmentsDir, { recursive: true, mode: 0o700 });
    assert(
      !(await lstat(this.config.attachmentsDir)).isSymbolicLink(),
      "UNSAFE_PATH",
      "Attachment directory must not be a symlink.",
    );
    assert(
      (await realpath(this.config.attachmentsDir)) ===
        this.config.attachmentsDir,
      "UNSAFE_PATH",
      "Attachment directory must resolve to its configured path without symlinks.",
    );
  }
  async register(
    data: Buffer,
    filename: string,
    contentType: string,
  ): Promise<Attachment> {
    assert(
      data.length <= this.config.maxAttachmentBytes,
      "ATTACHMENT_TOO_LARGE",
      "Attachment exceeds the configured limit.",
    );
    filename =
      basename(filename.replace(/\\/g, "/"))
        // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in mail metadata.
        .replace(/[\x00-\x1f\x7f]/g, "")
        .slice(0, 200) || "attachment";
    const id = randomUUID(),
      path = join(this.config.attachmentsDir, id);
    const file = await open(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    const value = {
      id,
      filename,
      content_type: contentType.toLowerCase(),
      size: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
    };
    try {
      this.storage.registerAttachment(value);
    } catch (error) {
      await unlink(path);
      throw error;
    }
    return value;
  }
  async importFile(path: string, contentType: string): Promise<Attachment> {
    // This is exclusively an operator CLI function. MCP accepts attachment IDs, never paths.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await file.stat();
      assert(
        stat.isFile() && stat.size <= this.config.maxAttachmentBytes,
        "ATTACHMENT_TOO_LARGE",
        "Import must be a regular file within the configured size limit.",
      );
      const bytes = await this.readBounded(file);
      return this.register(bytes, basename(path), contentType);
    } finally {
      await file.close();
    }
  }
  private async readBounded(
    file: Awaited<ReturnType<typeof open>>,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let size = 0;
    while (true) {
      const chunk = Buffer.alloc(
        Math.min(65536, this.config.maxAttachmentBytes + 1 - size),
      );
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      size += bytesRead;
      assert(
        size <= this.config.maxAttachmentBytes,
        "ATTACHMENT_TOO_LARGE",
        "Attachment exceeds the configured limit.",
      );
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks);
  }
  async read(
    id: string,
    forSending = false,
  ): Promise<{ metadata: Attachment & { sha256: string }; data: Buffer }> {
    assert(
      /^[0-9a-f-]{36}$/.test(id),
      "INVALID_ATTACHMENT_ID",
      "Use a registered attachment ID, never a filesystem path.",
    );
    const metadata = this.storage.attachment(id);
    const file = await open(
      join(this.config.attachmentsDir, id),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let data: Buffer;
    try {
      const stat = await file.stat();
      assert(
        stat.isFile(),
        "UNSAFE_PATH",
        "Attachment must be a regular file.",
      );
      data = await this.readBounded(file);
    } finally {
      await file.close();
    }
    assert(
      data.length === metadata.size &&
        createHash("sha256").update(data).digest("hex") === metadata.sha256,
      "ATTACHMENT_CHANGED",
      "Stored attachment changed; re-import and review it.",
    );
    if (forSending) {
      assert(
        this.config.attachmentTypes.includes(metadata.content_type),
        "UNAPPROVED_FILE_TYPE",
        "Attachment MIME type needs explicit operator approval through ALLOWED_ATTACHMENT_TYPES.",
      );
      const magicValid =
        metadata.content_type === "application/pdf"
          ? data.subarray(0, 5).toString() === "%PDF-"
          : metadata.content_type === "image/png"
            ? data
                .subarray(0, 8)
                .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
            : metadata.content_type === "image/jpeg"
              ? data[0] === 255 && data[1] === 216 && data[2] === 255
              : true;
      assert(
        magicValid,
        "INVALID_FILE_TYPE",
        "Attachment bytes do not match its declared MIME type.",
      );
    }
    return { metadata, data };
  }
}
