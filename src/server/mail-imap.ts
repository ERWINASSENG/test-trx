import { ImapFlow, type ListResponse, type MessageStructureObject } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { resolveSafePublicMailHost } from './mail-crypto';
import {
  encodeMailMessageRef,
  type MailAddress,
  type MailAttachmentDownload,
  type MailAttachmentMeta,
  type MailConnectionContext,
  type MailDetail,
  type MailFolder,
  type MailFolderSpecialUse,
  type MailMoveTarget,
  type MailPageResult,
  type MailProvider,
  type MailSummary,
  type MailUnreadSummary,
} from './mail-provider';
import {
  plainTextToSafeHtml,
  sanitizeEmailHtml,
  type InlineCidResource,
} from './mail-sanitize';
import { withMailboxLock } from './mail-sync';

const MAX_PAGE_LIMIT = 50;
const MAX_SEARCH_RESULTS = 50;
const MAX_DETAIL_SOURCE_BYTES = 5 * 1024 * 1024; // 5 Mo max pour le corps HTML/texte
const MAX_ATTACHMENT_SOURCE_BYTES = 10 * 1024 * 1024; // 10 Mo max pour le fallback legacy par index
const MAX_ATTACHMENT_DOWNLOAD_BYTES = 4 * 1024 * 1024; // 4 Mo max en réponse directe Vercel
const MAX_STRUCTURE_DEPTH = 16;
const MAX_ATTACHMENTS_PER_MESSAGE = 50;

export const MAIL_ATTACHMENT_ID_PATTERN =
  /^(\d{1,12})-(?:p(\d{1,3}(?:\.\d{1,3}){0,6})|(\d{1,4}))$/;

const INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
]);

const NON_ATTACHMENT_BODY_MIMES = new Set([
  'text/plain',
  'text/html',
  'text/enriched',
  'text/rfc822-headers',
]);

const MIME_DEFAULT_EXTENSIONS: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/zip': '.zip',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};

export type ParsedMailAttachmentId =
  | { kind: 'part'; part: string }
  | { kind: 'index'; index: number };

export function parseMailAttachmentId(
  rawAttachmentId: string,
  expectedUid?: number
): ParsedMailAttachmentId | null {
  const match = MAIL_ATTACHMENT_ID_PATTERN.exec(rawAttachmentId.trim());
  if (!match) return null;

  const uidPart = Number(match[1]);
  if (expectedUid !== undefined && uidPart !== expectedUid) {
    return null;
  }

  if (match[2]) {
    return { kind: 'part', part: match[2] };
  }

  const index = Number(match[3]) - 1;
  if (!Number.isInteger(index) || index < 0) return null;
  return { kind: 'index', index };
}

function getCaseInsensitiveParam(
  params: Record<string, string> | undefined,
  targetKey: string
): string {
  if (!params || typeof params !== 'object') return '';
  const lowerTarget = targetKey.toLowerCase();
  for (const [key, value] of Object.entries(params)) {
    if (key.toLowerCase() === lowerTarget && typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isCidReferencedInHtml(rawHtml: string | null | undefined, cid: string): boolean {
  if (!rawHtml || !cid) return false;
  const escaped = escapeRegExp(cid);
  const pattern = new RegExp(`cid:${escaped}(?=["'\\s>)]|$)`, 'i');
  return pattern.test(rawHtml);
}

/**
 * Une pièce jointe n'est considérée comme "image inline embarquée" (et donc masquée
 * de la barre des pièces jointes) QUE s'il s'agit d'une image supportée dans le HTML
 * effectivement référencée via cid:, ou d'une image inline sans nom de fichier.
 * Les documents (PDF, Word, Excel, PowerPoint, CSV, ZIP, etc.) ne sont JAMAIS masqués,
 * même envoyés en Content-Disposition: inline (Apple Mail) ou avec un Content-ID (Outlook).
 */
export function isEmbeddedInlineImageAttachment(params: {
  contentType: string;
  contentDisposition?: string | null;
  cid?: string | null;
  filename?: string | null;
  rawHtml?: string | null;
}): boolean {
  const normalizedMime = (params.contentType || '').toLowerCase().split(';')[0].trim();
  if (!INLINE_IMAGE_MIMES.has(normalizedMime)) {
    return false;
  }

  const cleanCid = (params.cid || '').trim().replace(/^<|>$/g, '');
  const disposition = (params.contentDisposition || '').toLowerCase().trim();
  const hasFilename = Boolean(params.filename && params.filename.trim().length > 0);

  if (cleanCid && isCidReferencedInHtml(params.rawHtml, cleanCid)) {
    return true;
  }

  if (disposition === 'inline' && !hasFilename) {
    return true;
  }

  // En mode aperçu liste (rawHtml === undefined), une image inline portant un cid
  // est typiquement un logo de signature plutôt qu'une pièce jointe documentaire.
  if (params.rawHtml === undefined && cleanCid && disposition !== 'attachment') {
    return true;
  }

  return false;
}

function estimateDecodedNodeSize(node: MessageStructureObject): number {
  const rawSize = Number(node.size ?? 0);
  if (!Number.isFinite(rawSize) || rawSize <= 0) return 0;
  const encoding = (node.encoding || '').toLowerCase().trim();
  if (encoding === 'base64') {
    return Math.floor(rawSize * 0.75);
  }
  return Math.floor(rawSize);
}

function buildFallbackFilename(contentType: string, index: number): string {
  const ext = MIME_DEFAULT_EXTENSIONS[contentType] || '';
  return `piece-jointe-${index}${ext}`;
}

export function extractStructureAttachments(
  root: MessageStructureObject | undefined,
  options: { uid: number; rawHtml?: string | null }
): MailAttachmentMeta[] {
  if (!root) return [];

  const results: MailAttachmentMeta[] = [];

  const walk = (node: MessageStructureObject, depth: number): void => {
    if (depth > MAX_STRUCTURE_DEPTH || results.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
      return;
    }

    const type = (node.type || '').toLowerCase().split(';')[0].trim();
    if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
      for (const child of node.childNodes) {
        walk(child, depth + 1);
      }
      return;
    }

    if (!type || type.startsWith('multipart/')) {
      return;
    }

    const disposition = (node.disposition || '').toLowerCase().trim();
    const filename =
      getCaseInsensitiveParam(node.dispositionParameters, 'filename') ||
      getCaseInsensitiveParam(node.parameters, 'name');
    const cid = (node.id || '').trim().replace(/^<|>$/g, '');

    // Ignore le corps texte/HTML principal du mail (sauf s'il est explicitement attaché)
    if (NON_ATTACHMENT_BODY_MIMES.has(type) && disposition !== 'attachment' && !filename) {
      return;
    }

    // Ignore les invitations calendrier inline sans fichier attaché
    if (type === 'text/calendar' && disposition !== 'attachment' && !filename) {
      return;
    }

    const isInline = isEmbeddedInlineImageAttachment({
      contentType: type,
      contentDisposition: disposition,
      cid,
      filename,
      rawHtml: options.rawHtml,
    });

    const nextIdx = results.length + 1;
    const partId =
      typeof node.part === 'string' && /^\d{1,3}(?:\.\d{1,3}){0,6}$/.test(node.part)
        ? `${options.uid}-p${node.part}`
        : `${options.uid}-${nextIdx}`;

    results.push({
      id: partId,
      filename: (filename || buildFallbackFilename(type, nextIdx)).slice(0, 200),
      contentType: type || 'application/octet-stream',
      sizeBytes: estimateDecodedNodeSize(node),
      contentId: cid || null,
      isInline,
    });
  };

  walk(root, 0);
  return results;
}

export function findStructureNodeByPart(
  root: MessageStructureObject | undefined,
  targetPart: string,
  depth = 0
): MessageStructureObject | null {
  if (!root || depth > MAX_STRUCTURE_DEPTH) return null;

  const type = (root.type || '').toLowerCase().split(';')[0].trim();
  if (root.part === targetPart && !type.startsWith('multipart/')) {
    return root;
  }

  if (Array.isArray(root.childNodes)) {
    for (const child of root.childNodes) {
      const found = findStructureNodeByPart(child, targetPart, depth + 1);
      if (found) return found;
    }
  }

  return null;
}

async function readStreamWithByteLimit(
  stream: NodeJS.ReadableStream,
  maxBytes: number
): Promise<Buffer | 'TOO_LARGE'> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = () => {
      stream.removeAllListeners('data');
      stream.removeAllListeners('end');
      stream.removeAllListeners('error');
    };

    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        if ('destroy' in stream && typeof (stream as { destroy?: () => void }).destroy === 'function') {
          (stream as { destroy: () => void }).destroy();
        }
        resolve('TOO_LARGE');
        return;
      }
      chunks.push(buf);
    });

    stream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes));
    });

    stream.on('error', (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
  });
}

const FOLDER_SORT_ORDER: Record<MailFolderSpecialUse, number> = {
  inbox: 0,
  sent: 1,
  drafts: 2,
  archive: 3,
  junk: 4,
  trash: 5,
  custom: 6,
};

function mapSpecialUse(folder: ListResponse): MailFolderSpecialUse {
  const raw = (folder.specialUse || '').toLowerCase();
  const pathLower = folder.path.toLowerCase();
  const nameLower = folder.name.toLowerCase();

  if (raw === '\\inbox' || pathLower === 'inbox') return 'inbox';
  if (raw === '\\sent' || nameLower === 'sent' || nameLower === 'envoyés' || nameLower === 'éléments envoyés') {
    return 'sent';
  }
  if (raw === '\\drafts' || nameLower === 'drafts' || nameLower === 'brouillons') return 'drafts';
  if (raw === '\\trash' || nameLower === 'trash' || nameLower === 'corbeille' || nameLower === 'éléments supprimés') {
    return 'trash';
  }
  if (raw === '\\junk' || nameLower === 'junk' || nameLower === 'spam' || nameLower === 'indésirables') {
    return 'junk';
  }
  if (raw === '\\archive' || nameLower === 'archive' || nameLower === 'archives') return 'archive';
  return 'custom';
}

function mapEnvelopeAddresses(
  list: { name?: string; address?: string }[] | undefined
): MailAddress[] {
  if (!Array.isArray(list)) return [];
  const results: MailAddress[] = [];
  for (const item of list) {
    const address = typeof item?.address === 'string' ? item.address.trim() : '';
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    if (!address && !name) continue;
    results.push({ name: name || address, address });
  }
  return results;
}

function mapMailparserAddresses(
  field: AddressObject | AddressObject[] | undefined
): MailAddress[] {
  if (!field) return [];
  const objects = Array.isArray(field) ? field : [field];
  const results: MailAddress[] = [];
  for (const obj of objects) {
    for (const item of obj.value || []) {
      const address = typeof item?.address === 'string' ? item.address.trim() : '';
      const name = typeof item?.name === 'string' ? item.name.trim() : '';
      if (!address && !name) continue;
      results.push({ name: name || address, address });
    }
  }
  return results;
}

export function hasAttachmentInStructure(node: MessageStructureObject | undefined): boolean {
  return extractStructureAttachments(node, { uid: 0 }).some((att) => !att.isInline);
}

function toIsoDate(value: Date | string | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function buildSnippet(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 180);
}

async function withImapClient<T>(
  ctx: MailConnectionContext,
  task: (client: ImapFlow) => Promise<T>
): Promise<T> {
  return withMailboxLock(ctx.accountId, async () => {
    const resolved = await resolveSafePublicMailHost(ctx.imapHost);

    const client = new ImapFlow({
      host: resolved.resolvedIp,
      servername: resolved.host,
      port: ctx.imapPort,
      secure: ctx.imapTls,
      tls: {
        rejectUnauthorized: true,
        servername: resolved.host,
      },
      disableAutoIdle: true,
      auth: {
        user: ctx.emailAddress,
        pass: ctx.password,
      },
      logger: false,
      connectionTimeout: 10_000,
      greetingTimeout: 8_000,
      socketTimeout: 15_000,
    });

    client.on('error', () => {
      // Évite toute exception non interceptée sur socket IMAP
    });

    try {
      await client.connect();
      return await task(client);
    } finally {
      try {
        await client.logout();
      } catch {
        // Ignoré lors de la fermeture de session courte
      }
      client.close();
    }
  });
}

export class ImapSmtpProvider implements MailProvider {
  public async listFolders(ctx: MailConnectionContext): Promise<MailFolder[]> {
    return withImapClient(ctx, async (client) => {
      const listed = await client.list({
        statusQuery: {
          messages: true,
          unseen: true,
        },
      });

      const folders: MailFolder[] = listed
        .filter((entry) => !entry.flags?.has('\\Noselect'))
        .map((entry) => {
          const specialUse = mapSpecialUse(entry);
          return {
            path: entry.path,
            name: entry.name || entry.path,
            specialUse,
            totalMessages: Number(entry.status?.messages ?? 0),
            unreadMessages: Number(entry.status?.unseen ?? 0),
            selectable: !entry.flags?.has('\\Noselect'),
          };
        });

      folders.sort((a, b) => {
        const rankDiff = FOLDER_SORT_ORDER[a.specialUse] - FOLDER_SORT_ORDER[b.specialUse];
        if (rankDiff !== 0) return rankDiff;
        return a.name.localeCompare(b.name, 'fr');
      });

      return folders;
    });
  }

  public async listMessages(
    ctx: MailConnectionContext,
    options: { folder: string; page: number; limit: number; query?: string }
  ): Promise<MailPageResult> {
    const safePage = Math.max(1, Math.floor(options.page || 1));
    const safeLimit = Math.min(MAX_PAGE_LIMIT, Math.max(1, Math.floor(options.limit || 25)));
    const searchQuery = options.query?.trim() || '';

    return withImapClient(ctx, async (client) => {
      const lock = await client.getMailboxLock(options.folder, { readOnly: true });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const totalInFolder = Number(mailbox?.exists ?? 0);
        const uidValidity = Number(mailbox?.uidValidity ?? 0n);

        if (totalInFolder <= 0) {
          return {
            folder: options.folder,
            uidValidity,
            page: safePage,
            limit: safeLimit,
            total: 0,
            hasNextPage: false,
            messages: [],
          };
        }

        const fetchedRows: { sortKey: number; summary: MailSummary }[] = [];
        let effectiveTotal = totalInFolder;
        let hasNextPage = false;

        if (searchQuery) {
          let rawMatches: number[] | false | undefined;
          try {
            rawMatches = await client.search(
              { or: [{ subject: searchQuery }, { from: searchQuery }, { body: searchQuery }] },
              { uid: true }
            );
          } catch {
            rawMatches = await client.search({ text: searchQuery }, { uid: true });
          }

          const matchedUids = Array.isArray(rawMatches)
            ? [...rawMatches].sort((a, b) => b - a).slice(0, MAX_SEARCH_RESULTS)
            : [];

          effectiveTotal = matchedUids.length;
          const offset = (safePage - 1) * safeLimit;
          const sliceUids = matchedUids.slice(offset, offset + safeLimit);
          hasNextPage = offset + safeLimit < effectiveTotal;

          if (sliceUids.length > 0) {
            for await (const msg of client.fetch(
              sliceUids.join(','),
              {
                uid: true,
                flags: true,
                envelope: true,
                bodyStructure: true,
                size: true,
                internalDate: true,
              },
              { uid: true }
            )) {
              const fromList = mapEnvelopeAddresses(msg.envelope?.from);
              const toList = mapEnvelopeAddresses(msg.envelope?.to);
              const subject = (msg.envelope?.subject || '').trim() || '(Sans objet)';
              const dateIso = toIsoDate(msg.envelope?.date ?? msg.internalDate);

              fetchedRows.push({
                sortKey: msg.uid,
                summary: {
                  ref: encodeMailMessageRef(options.folder, uidValidity, msg.uid),
                  folder: options.folder,
                  uid: msg.uid,
                  uidValidity,
                  messageId: msg.envelope?.messageId ? String(msg.envelope.messageId).trim() : null,
                  subject,
                  from: fromList[0] ?? null,
                  to: toList,
                  date: dateIso,
                  snippet: '',
                  isRead: Boolean(msg.flags?.has('\\Seen')),
                  isFlagged: Boolean(msg.flags?.has('\\Flagged')),
                  hasAttachments: hasAttachmentInStructure(msg.bodyStructure),
                  sizeBytes: Number(msg.size ?? 0),
                },
              });
            }
          }
        } else {
          const endSeq = totalInFolder - (safePage - 1) * safeLimit;
          if (endSeq <= 0) {
            return {
              folder: options.folder,
              uidValidity,
              page: safePage,
              limit: safeLimit,
              total: totalInFolder,
              hasNextPage: false,
              messages: [],
            };
          }

          const startSeq = Math.max(1, endSeq - safeLimit + 1);
          hasNextPage = startSeq > 1;

          for await (const msg of client.fetch(`${startSeq}:${endSeq}`, {
            uid: true,
            flags: true,
            envelope: true,
            bodyStructure: true,
            size: true,
            internalDate: true,
          })) {
            const fromList = mapEnvelopeAddresses(msg.envelope?.from);
            const toList = mapEnvelopeAddresses(msg.envelope?.to);
            const subject = (msg.envelope?.subject || '').trim() || '(Sans objet)';
            const dateIso = toIsoDate(msg.envelope?.date ?? msg.internalDate);

            fetchedRows.push({
              sortKey: msg.seq,
              summary: {
                ref: encodeMailMessageRef(options.folder, uidValidity, msg.uid),
                folder: options.folder,
                uid: msg.uid,
                uidValidity,
                messageId: msg.envelope?.messageId ? String(msg.envelope.messageId).trim() : null,
                subject,
                from: fromList[0] ?? null,
                to: toList,
                date: dateIso,
                snippet: '',
                isRead: Boolean(msg.flags?.has('\\Seen')),
                isFlagged: Boolean(msg.flags?.has('\\Flagged')),
                hasAttachments: hasAttachmentInStructure(msg.bodyStructure),
                sizeBytes: Number(msg.size ?? 0),
              },
            });
          }
        }

        fetchedRows.sort((a, b) => b.sortKey - a.sortKey);

        return {
          folder: options.folder,
          uidValidity,
          page: safePage,
          limit: safeLimit,
          total: effectiveTotal,
          hasNextPage,
          messages: fetchedRows.map((row) => row.summary),
        };
      } finally {
        lock.release();
      }
    });
  }

  public async getMessage(
    ctx: MailConnectionContext,
    options: {
      folder: string;
      uidValidity: number;
      uid: number;
      allowRemoteImages: boolean;
    }
  ): Promise<MailDetail | null> {
    return withImapClient(ctx, async (client) => {
      const lock = await client.getMailboxLock(options.folder, { readOnly: true });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const currentUidValidity = Number(mailbox?.uidValidity ?? 0n);

        if (
          options.uidValidity > 0 &&
          currentUidValidity > 0 &&
          options.uidValidity !== currentUidValidity
        ) {
          return null;
        }

        let matchedMsg:
          | {
              uid: number;
              flags?: Set<string>;
              size?: number;
              internalDate?: Date | string;
              bodyStructure?: MessageStructureObject;
              source?: Buffer;
            }
          | null = null;

        for await (const msg of client.fetch(
          String(options.uid),
          {
            uid: true,
            flags: true,
            size: true,
            internalDate: true,
            bodyStructure: true,
            source: { maxLength: MAX_DETAIL_SOURCE_BYTES },
          },
          { uid: true }
        )) {
          if (msg.uid === options.uid) {
            matchedMsg = msg;
            break;
          }
        }

        if (!matchedMsg?.source) {
          return null;
        }

        const parsed = await simpleParser(matchedMsg.source);
        const textBody = typeof parsed.text === 'string' ? parsed.text : '';
        const rawHtml = typeof parsed.html === 'string' ? parsed.html : '';

        const inlineCidMap = new Map<string, InlineCidResource>();
        const parsedAttachments: MailAttachmentMeta[] = [];

        (parsed.attachments || []).forEach((att, idx) => {
          const cid = (att.cid || att.contentId || '').trim().replace(/^<|>$/g, '');
          const contentType = att.contentType || 'application/octet-stream';
          if (cid && Buffer.isBuffer(att.content)) {
            inlineCidMap.set(cid.toLowerCase(), {
              contentType,
              content: att.content,
            });
          }
          const isInline = isEmbeddedInlineImageAttachment({
            contentType,
            contentDisposition: att.contentDisposition,
            cid,
            filename: att.filename,
            rawHtml,
          });
          parsedAttachments.push({
            id: `${options.uid}-${idx + 1}`,
            filename: (att.filename || buildFallbackFilename(contentType.toLowerCase(), idx + 1)).slice(0, 200),
            contentType,
            sizeBytes: Number(att.size ?? att.content?.length ?? 0),
            contentId: cid || null,
            isInline,
          });
        });

        // Priorité à BODYSTRUCTURE (indépendant de la troncature 5 Mo et adressable par partie MIME)
        const structureAttachments = extractStructureAttachments(matchedMsg.bodyStructure, {
          uid: matchedMsg.uid,
          rawHtml,
        });

        const attachments =
          structureAttachments.length > 0 ? structureAttachments : parsedAttachments;
        const visibleAttachments = attachments.filter((a) => !a.isInline);

        let sanitizedHtml: string;
        let hasBlockedRemoteImages = false;
        let blockedRemoteImagesCount = 0;

        if (rawHtml.trim()) {
          const sanitized = sanitizeEmailHtml(rawHtml, {
            allowRemoteImages: options.allowRemoteImages,
            inlineCidMap,
          });
          sanitizedHtml = sanitized.html;
          hasBlockedRemoteImages = sanitized.hasBlockedRemoteImages;
          blockedRemoteImagesCount = sanitized.blockedRemoteImagesCount;
        } else {
          sanitizedHtml = plainTextToSafeHtml(textBody);
        }

        const fromList = mapMailparserAddresses(parsed.from);
        const toList = mapMailparserAddresses(parsed.to);
        const ccList = mapMailparserAddresses(parsed.cc);
        const replyToList = mapMailparserAddresses(parsed.replyTo);
        const references = Array.isArray(parsed.references)
          ? parsed.references.map((r) => String(r).trim()).filter(Boolean)
          : typeof parsed.references === 'string' && parsed.references.trim()
            ? [parsed.references.trim()]
            : [];

        const effectiveUidValidity = currentUidValidity || options.uidValidity;

        return {
          ref: encodeMailMessageRef(options.folder, effectiveUidValidity, matchedMsg.uid),
          folder: options.folder,
          uid: matchedMsg.uid,
          uidValidity: effectiveUidValidity,
          messageId: parsed.messageId ? String(parsed.messageId).trim() : null,
          subject: (parsed.subject || '').trim() || '(Sans objet)',
          from: fromList[0] ?? null,
          to: toList,
          cc: ccList,
          replyTo: replyToList,
          date: toIsoDate(parsed.date ?? matchedMsg.internalDate),
          internalDate: toIsoDate(matchedMsg.internalDate),
          snippet: buildSnippet(textBody),
          isRead: Boolean(matchedMsg.flags?.has('\\Seen')),
          isFlagged: Boolean(matchedMsg.flags?.has('\\Flagged')),
          hasAttachments: visibleAttachments.length > 0,
          sizeBytes: Number(matchedMsg.size ?? matchedMsg.source.length),
          inReplyTo: parsed.inReplyTo ? String(parsed.inReplyTo).trim() : null,
          references,
          textBody,
          sanitizedHtml,
          hasBlockedRemoteImages,
          blockedRemoteImagesCount,
          attachments: visibleAttachments,
        };
      } finally {
        lock.release();
      }
    });
  }

  public async getUnreadCount(
    ctx: MailConnectionContext,
    folder = 'INBOX'
  ): Promise<MailUnreadSummary> {
    return withImapClient(ctx, async (client) => {
      const status = await client.status(folder, {
        messages: true,
        unseen: true,
      });

      return {
        folder,
        unreadCount: status ? Number(status.unseen ?? 0) : 0,
        totalCount: status ? Number(status.messages ?? 0) : 0,
      };
    });
  }

  public async updateMessageFlags(
    ctx: MailConnectionContext,
    options: {
      folder: string;
      uidValidity: number;
      uid: number;
      isRead?: boolean;
      isFlagged?: boolean;
    }
  ): Promise<boolean> {
    return withImapClient(ctx, async (client) => {
      const lock = await client.getMailboxLock(options.folder, { readOnly: false });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const currentUidValidity = Number(mailbox?.uidValidity ?? 0n);
        if (
          options.uidValidity > 0 &&
          currentUidValidity > 0 &&
          options.uidValidity !== currentUidValidity
        ) {
          return false;
        }

        const range = String(options.uid);
        if (typeof options.isRead === 'boolean') {
          if (options.isRead) {
            await client.messageFlagsAdd(range, ['\\Seen'], { uid: true });
          } else {
            await client.messageFlagsRemove(range, ['\\Seen'], { uid: true });
          }
        }

        if (typeof options.isFlagged === 'boolean') {
          if (options.isFlagged) {
            await client.messageFlagsAdd(range, ['\\Flagged'], { uid: true });
          } else {
            await client.messageFlagsRemove(range, ['\\Flagged'], { uid: true });
          }
        }

        return true;
      } finally {
        lock.release();
      }
    });
  }

  public async moveMessage(
    ctx: MailConnectionContext,
    options: {
      folder: string;
      uidValidity: number;
      uid: number;
      target: MailMoveTarget;
      cachedTrashFolder?: string | null;
    }
  ): Promise<{ moved: boolean; destinationFolder: string | null }> {
    return withImapClient(ctx, async (client) => {
      let destinationFolder =
        options.target === 'trash' && options.cachedTrashFolder?.trim()
          ? options.cachedTrashFolder.trim()
          : null;

      if (!destinationFolder) {
        const folders = await client.list();
        const match = folders.find((entry) => mapSpecialUse(entry) === options.target);
        destinationFolder = match?.path ?? null;
      }

      if (!destinationFolder) {
        return { moved: false, destinationFolder: null };
      }

      if (destinationFolder === options.folder) {
        return { moved: true, destinationFolder };
      }

      const lock = await client.getMailboxLock(options.folder, { readOnly: false });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const currentUidValidity = Number(mailbox?.uidValidity ?? 0n);
        if (
          options.uidValidity > 0 &&
          currentUidValidity > 0 &&
          options.uidValidity !== currentUidValidity
        ) {
          return { moved: false, destinationFolder };
        }

        const moved = await client.messageMove(String(options.uid), destinationFolder, {
          uid: true,
        });
        return { moved: Boolean(moved), destinationFolder };
      } finally {
        lock.release();
      }
    });
  }

  public async deleteMessage(
    ctx: MailConnectionContext,
    options: {
      folder: string;
      uidValidity: number;
      uid: number;
    }
  ): Promise<boolean> {
    return withImapClient(ctx, async (client) => {
      const lock = await client.getMailboxLock(options.folder, { readOnly: false });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const currentUidValidity = Number(mailbox?.uidValidity ?? 0n);
        if (
          options.uidValidity > 0 &&
          currentUidValidity > 0 &&
          options.uidValidity !== currentUidValidity
        ) {
          return false;
        }

        return await client.messageDelete(String(options.uid), { uid: true });
      } finally {
        lock.release();
      }
    });
  }

  public async getAttachment(
    ctx: MailConnectionContext,
    options: {
      folder: string;
      uidValidity: number;
      uid: number;
      attachmentId: string;
    }
  ): Promise<MailAttachmentDownload | 'TOO_LARGE' | null> {
    const parsedId = parseMailAttachmentId(options.attachmentId, options.uid);
    if (!parsedId) {
      return null;
    }

    return withImapClient(ctx, async (client) => {
      const lock = await client.getMailboxLock(options.folder, { readOnly: true });
      try {
        const mailbox = client.mailbox && typeof client.mailbox === 'object' ? client.mailbox : null;
        const currentUidValidity = Number(mailbox?.uidValidity ?? 0n);
        if (
          options.uidValidity > 0 &&
          currentUidValidity > 0 &&
          options.uidValidity !== currentUidValidity
        ) {
          return null;
        }

        // Chemin principal : téléchargement direct de la partie MIME (sans charger tout l'email)
        if (parsedId.kind === 'part') {
          let bodyStructure: MessageStructureObject | undefined;
          for await (const msg of client.fetch(
            String(options.uid),
            {
              uid: true,
              bodyStructure: true,
            },
            { uid: true }
          )) {
            if (msg.uid === options.uid) {
              bodyStructure = msg.bodyStructure;
              break;
            }
          }

          const node = findStructureNodeByPart(bodyStructure, parsedId.part);
          if (!node) {
            return null;
          }

          const contentType =
            (node.type || '').toLowerCase().split(';')[0].trim() || 'application/octet-stream';
          const filenameFromStructure =
            getCaseInsensitiveParam(node.dispositionParameters, 'filename') ||
            getCaseInsensitiveParam(node.parameters, 'name');

          // Pré-vérification anti-OOM si la taille décodée estimée dépasse largement le plafond
          const estimatedSize = estimateDecodedNodeSize(node);
          if (estimatedSize > MAX_ATTACHMENT_DOWNLOAD_BYTES + 256 * 1024) {
            return 'TOO_LARGE';
          }

          // maxBytes dans imapflow borne les octets encodés FETCH (base64 ≈ +37 % avec CRLF)
          const maxEncodedBytes = Math.ceil((MAX_ATTACHMENT_DOWNLOAD_BYTES + 8192) * 1.45);
          const downloaded = await client.download(String(options.uid), parsedId.part, {
            uid: true,
            maxBytes: maxEncodedBytes,
            decodeText: false,
          });

          if (!downloaded || !downloaded.content) {
            return null;
          }

          const contentBuffer = await readStreamWithByteLimit(
            downloaded.content,
            MAX_ATTACHMENT_DOWNLOAD_BYTES
          );
          if (contentBuffer === 'TOO_LARGE') {
            return 'TOO_LARGE';
          }

          const resolvedType =
            (downloaded.meta?.contentType || contentType || 'application/octet-stream')
              .toLowerCase()
              .split(';')[0]
              .trim();
          const resolvedName = (
            filenameFromStructure ||
            downloaded.meta?.filename ||
            buildFallbackFilename(resolvedType, 1)
          ).slice(0, 180);

          return {
            filename: resolvedName,
            contentType: resolvedType,
            sizeBytes: contentBuffer.length,
            content: contentBuffer,
          };
        }

        // Chemin legacy rétrocompatible (<uid>-<index>)
        let sourceBuffer: Buffer | null = null;
        for await (const msg of client.fetch(
          String(options.uid),
          {
            uid: true,
            source: { maxLength: MAX_ATTACHMENT_SOURCE_BYTES },
          },
          { uid: true }
        )) {
          if (msg.uid === options.uid && msg.source) {
            sourceBuffer = msg.source;
            break;
          }
        }

        if (!sourceBuffer) return null;

        const parsed = await simpleParser(sourceBuffer);
        const attachment = (parsed.attachments || [])[parsedId.index];
        if (!attachment || !Buffer.isBuffer(attachment.content)) {
          return null;
        }

        if (attachment.content.length > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
          return 'TOO_LARGE';
        }

        return {
          filename: (attachment.filename || `piece-jointe-${parsedId.index + 1}`).slice(0, 180),
          contentType: attachment.contentType || 'application/octet-stream',
          sizeBytes: attachment.content.length,
          content: attachment.content,
        };
      } finally {
        lock.release();
      }
    });
  }
}

export const mailProvider: MailProvider = new ImapSmtpProvider();
