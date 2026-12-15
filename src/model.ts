export interface Attachment {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  sha256?: string;
}
export interface Email {
  folder: string;
  uid: number;
  uid_validity: string;
  subject: string;
  from: string[];
  to: string[];
  cc: string[];
  bcc?: string[];
  reply_to: string[];
  date: string | null;
  unread: boolean;
  flagged: boolean;
  message_id: string;
  in_reply_to: string;
  references: string[];
  text_body?: string;
  html_body?: string;
  preview?: string;
  attachments?: Attachment[];
  has_attachments?: boolean;
  raw_sha256?: string;
  defects?: number;
  is_draft?: boolean;
  opt_out_detected?: boolean;
  locations?: { folder: string; uid: number; uid_validity: string }[];
}
export interface Mailbox {
  name: string;
  total_messages: number;
  unread_messages: number;
  flags: string[];
}
export interface Query {
  folder?: string;
  from?: string;
  to?: string;
  subject?: string;
  text?: string;
  since?: string;
  before?: string;
  unread_only?: boolean;
  limit?: number;
  offset?: number;
  message_id?: string;
}
export interface SearchResult {
  messages: Email[];
  complete: boolean;
  next_offset: number | null;
  scanned: number;
  skipped: number;
}
export interface DraftContent {
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text_body: string;
  html_body: string;
  attachments: string[];
  in_reply_to: string;
  references: string[];
  company: string;
  recipient_uncertainty: string;
}
export interface Draft {
  id: string;
  revision: number;
  state: string;
  content: DraftContent;
  remote?: { folder: string; uid: number; uid_validity: string };
}
export interface History {
  company: string;
  recipient: string;
  initial_contact: string | null;
  last_message: string | null;
  reply_status: "replied" | "awaiting_reply";
  subject: string;
  conversation_id: string;
  message_ids: string[];
}
export interface Safety {
  complete: boolean;
  warnings: string[];
  history: History[];
  identical_local_draft: boolean;
  blocked: string[];
}
