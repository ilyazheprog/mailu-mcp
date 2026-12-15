import { Resolver } from "node:dns/promises";
import type { MxRecord, SrvRecord } from "node:dns";
import { domainToASCII } from "node:url";
import { isIP } from "node:net";
import { AppError, assert } from "./errors.js";

export interface DiscoveryDNS {
  resolveSrv(name: string): Promise<SrvRecord[]>;
  resolveMx(name: string): Promise<MxRecord[]>;
}
export interface MailEndpoint {
  host: string;
  port: number;
  security: "implicit_tls" | "starttls";
  source: "dns_srv" | "hostname_guess" | "mx_candidate";
  dns_name?: string;
  priority?: number;
  weight?: number;
}
export interface MailDiscovery {
  domain: string;
  imap: MailEndpoint | null;
  smtp: MailEndpoint | null;
  alternatives: { imap: MailEndpoint[]; smtp: MailEndpoint[] };
  candidates: { imap: MailEndpoint[]; smtp: MailEndpoint[] };
  warnings: string[];
  authentication_tested: false;
  tls_tested: false;
}

function dnsHostname(value: string): string {
  assert(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in mail metadata.
    !/[\s\x00-\x1f\x7f/:\\@]/.test(value),
    "INVALID_DOMAIN",
    "DNS host contains invalid characters.",
  );
  const name = domainToASCII(value.replace(/\.$/, "")).toLowerCase();
  assert(
    name.length > 0 &&
      name.length <= 253 &&
      !isIP(name) &&
      name.includes(".") &&
      name
        .split(".")
        .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
    "INVALID_DOMAIN",
    "Provide a valid mail domain or a bare email address, without URLs, ports or control characters.",
  );
  return name;
}

export function mailDomain(value: string): string {
  assert(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control bytes in mail metadata.
    value.length <= 320 && !/[\s\x00-\x1f\x7f/:\\]/.test(value),
    "INVALID_DOMAIN",
    "Provide a domain or a bare email address.",
  );
  const parts = value.split("@");
  assert(
    parts.length <= 2 && parts.every(Boolean),
    "INVALID_DOMAIN",
    "Invalid email address or domain.",
  );
  return dnsHostname(parts.at(-1)!);
}

/** DNS only: no passwords, authentication, HTTP autoconfig or remote content. */
export async function discoverMailServers(
  value: string,
  signal?: AbortSignal,
  dns?: DiscoveryDNS,
): Promise<MailDiscovery> {
  const domain = mailDomain(value);
  signal?.throwIfAborted();
  const resolver = dns ? undefined : new Resolver({ timeout: 1500, tries: 2 });
  const lookup = dns ?? resolver!;
  const abort = () => resolver?.cancel();
  signal?.addEventListener("abort", abort, { once: true });
  const warnings: string[] = [];
  async function query<T>(
    name: string,
    operation: () => Promise<T[]>,
  ): Promise<T[]> {
    try {
      return await operation();
    } catch (error) {
      signal?.throwIfAborted();
      const code = (error as NodeJS.ErrnoException).code;
      if (!["ENODATA", "ENOTFOUND"].includes(code ?? ""))
        warnings.push(
          `DNS lookup failed for ${name}; no settings were inferred from that lookup.`,
        );
      return [];
    }
  }
  try {
    const imapsName = `_imaps._tcp.${domain}`,
      submissionsName = `_submissions._tcp.${domain}`,
      submissionName = `_submission._tcp.${domain}`;
    const [imaps, submissions, submission, mx] = await Promise.all([
      query(imapsName, () => lookup.resolveSrv(imapsName)),
      query(submissionsName, () => lookup.resolveSrv(submissionsName)),
      query(submissionName, () => lookup.resolveSrv(submissionName)),
      query(domain, () => lookup.resolveMx(domain)),
    ]);
    signal?.throwIfAborted();
    function endpoints(
      records: SrvRecord[],
      name: string,
      security: MailEndpoint["security"],
    ): MailEndpoint[] {
      // A root target explicitly declares the service unavailable; never guess over it.
      if (records.some((record) => record.name === "." || record.name === ""))
        return [];
      return records
        .flatMap((record) => {
          try {
            if (
              !Number.isSafeInteger(record.port) ||
              record.port < 1 ||
              record.port > 65535
            )
              throw new Error("Invalid port");
            return [
              {
                host: dnsHostname(record.name),
                port: record.port,
                security,
                source: "dns_srv" as const,
                dns_name: name,
                priority: record.priority,
                weight: record.weight,
              },
            ];
          } catch {
            warnings.push(`Invalid SRV target ignored for ${name}.`);
            return [];
          }
        })
        .sort(
          (a, b) =>
            a.priority - b.priority ||
            b.weight - a.weight ||
            a.host.localeCompare(b.host),
        );
    }
    const imap = endpoints(imaps, imapsName, "implicit_tls");
    // Prefer implicit TLS submission when advertised, then mandatory STARTTLS.
    const smtp = [
      ...endpoints(submissions, submissionsName, "implicit_tls"),
      ...endpoints(submission, submissionName, "starttls"),
    ];
    const nullMX = mx.some(
      (record) => record.exchange === "." || record.exchange === "",
    );
    function candidates(
      kind: "imap" | "smtp",
      disabled: boolean,
    ): MailEndpoint[] {
      if (disabled || nullMX) return [];
      const port = kind === "imap" ? 993 : 465;
      const hosts: MailEndpoint[] = [kind, "mail"].map((prefix) => ({
        host: `${prefix}.${domain}`,
        port,
        security: "implicit_tls",
        source: "hostname_guess",
      }));
      for (const record of mx
        .sort((a, b) => a.priority - b.priority)
        .slice(0, 5)) {
        try {
          const host = dnsHostname(record.exchange);
          if (!hosts.some((endpoint) => endpoint.host === host))
            hosts.push({
              host,
              port,
              security: "implicit_tls",
              source: "mx_candidate",
            });
        } catch {
          /* Ignore malformed MX; never use it for authentication. */
        }
      }
      return hosts;
    }
    if (!imap.length)
      warnings.push(
        "No usable secure IMAP SRV record. Candidates are unverified; specify the IMAP host explicitly before authentication.",
      );
    if (!smtp.length)
      warnings.push(
        "No usable secure SMTP submission SRV record. MX describes incoming delivery, not necessarily authenticated submission; specify the SMTP host explicitly.",
      );
    if (nullMX)
      warnings.push(
        "The domain publishes Null MX (does not accept mail); no hostname candidates were generated.",
      );
    return {
      domain,
      imap: imap[0] ?? null,
      smtp: smtp[0] ?? null,
      alternatives: { imap: imap.slice(1), smtp: smtp.slice(1) },
      candidates: {
        imap: imap.length ? [] : candidates("imap", imaps.length > 0),
        smtp: smtp.length
          ? []
          : candidates("smtp", submissions.length > 0 || submission.length > 0),
      },
      warnings: warnings.sort(),
      authentication_tested: false,
      tls_tested: false,
    };
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export interface MailServerOptions {
  email_address?: string;
  smtp_username?: string;
  smtp_host?: string;
  smtp_port?: number;
  smtp_security?: MailEndpoint["security"];
  imap_host?: string;
  imap_port?: number;
}

export async function resolveMailServerOptions(
  options: MailServerOptions,
  signal?: AbortSignal,
  dns?: DiscoveryDNS,
) {
  const identity = options.email_address ?? options.smtp_username;
  let discovery: MailDiscovery | undefined;
  if (!options.smtp_host || !options.imap_host) {
    assert(
      identity,
      "CONFIG_ERROR",
      "Provide email_address for automatic mail-server discovery, or specify both hosts.",
    );
    discovery = await discoverMailServers(identity, signal, dns);
  }
  const smtpHost = options.smtp_host ?? discovery?.smtp?.host,
    imapHost = options.imap_host ?? discovery?.imap?.host;
  if (!smtpHost || !imapHost)
    throw new AppError(
      "SERVER_DISCOVERY_INCOMPLETE",
      "The domain does not publish usable secure IMAP and SMTP SRV records. Use discover_mail_servers to review candidates, then specify the missing hosts explicitly. Credentials were not used.",
    );
  const smtpSecurity =
    options.smtp_security ??
    (options.smtp_host ? "implicit_tls" : discovery!.smtp!.security);
  return {
    smtp_host: smtpHost,
    smtp_port:
      options.smtp_port ??
      (options.smtp_host
        ? smtpSecurity === "starttls"
          ? 587
          : 465
        : discovery!.smtp!.port),
    smtp_security: smtpSecurity,
    imap_host: imapHost,
    imap_port:
      options.imap_port ?? (options.imap_host ? 993 : discovery!.imap!.port),
    discovery: discovery ?? null,
  };
}
