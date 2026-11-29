import type { MessageStructureObject } from 'imapflow';
import { describe, expect, it } from 'vitest';
import {
  extractStructureAttachments,
  findStructureNodeByPart,
  hasAttachmentInStructure,
  isEmbeddedInlineImageAttachment,
  parseMailAttachmentId,
} from './mail-imap';
import {
  MAX_SMTP_ATTACHMENTS,
  MAX_SMTP_ATTACHMENT_BYTES,
  sanitizeSmtpAttachments,
  validateSendMailPayload,
} from './mail-smtp';

describe('mail-imap — détection, extraction et validation des pièces jointes (PDF, Excel, Word, PowerPoint)', () => {
  it('conserve les PDF, Word, Excel et PowerPoint même en Content-Disposition: inline ou avec Content-ID', () => {
    const structure: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: [
        {
          part: '1',
          type: 'multipart/alternative',
          childNodes: [
            { part: '1.1', type: 'text/plain' },
            { part: '1.2', type: 'text/html' },
          ],
        },
        // Apple Mail : PDF envoyé en inline
        {
          part: '2',
          type: 'application/pdf',
          disposition: 'inline',
          dispositionParameters: { filename: 'facture-2026.pdf' },
          encoding: 'base64',
          size: 400_000,
        },
        // Outlook : Excel portant un Content-ID
        {
          part: '3',
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          id: '<excel-cid-1@outlook.com>',
          disposition: 'inline',
          parameters: { name: 'cotation-tarifs.xlsx' },
          encoding: 'base64',
          size: 200_000,
        },
        // Word avec nom uniquement dans Content-Type parameters.name (sans disposition)
        {
          part: '4',
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          parameters: { name: 'contrat-client.docx' },
          encoding: 'base64',
          size: 160_000,
        },
        // PowerPoint en attachment classique
        {
          part: '5',
          type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          disposition: 'attachment',
          dispositionParameters: { filename: 'presentation-transimex.pptx' },
          encoding: 'base64',
          size: 800_000,
        },
      ],
    };

    const rawHtml = '<p>Veuillez trouver ci-joint les 4 documents.</p>';
    const attachments = extractStructureAttachments(structure, { uid: 77, rawHtml });
    const visible = attachments.filter((a) => !a.isInline);

    expect(hasAttachmentInStructure(structure)).toBe(true);
    expect(visible).toHaveLength(4);
    expect(visible.map((a) => ({ id: a.id, filename: a.filename, isInline: a.isInline }))).toEqual([
      { id: '77-p2', filename: 'facture-2026.pdf', isInline: false },
      { id: '77-p3', filename: 'cotation-tarifs.xlsx', isInline: false },
      { id: '77-p4', filename: 'contrat-client.docx', isInline: false },
      { id: '77-p5', filename: 'presentation-transimex.pptx', isInline: false },
    ]);
    // Taille décodée estimée pour base64 (~75%)
    expect(visible[0].sizeBytes).toBe(300_000);
  });

  it('masque uniquement les vraies images cid: référencées dans le HTML tout en gardant les images jointes', () => {
    const htmlWithLogo = '<p>Bonjour</p><img src="cid:logo@transimex.cm" alt="Logo" />';

    expect(
      isEmbeddedInlineImageAttachment({
        contentType: 'image/png',
        contentDisposition: 'inline',
        cid: '<logo@transimex.cm>',
        filename: 'logo.png',
        rawHtml: htmlWithLogo,
      })
    ).toBe(true);

    expect(
      isEmbeddedInlineImageAttachment({
        contentType: 'image/jpeg',
        contentDisposition: 'attachment',
        cid: null,
        filename: 'bl-scan.jpg',
        rawHtml: htmlWithLogo,
      })
    ).toBe(false);

    // Un PDF référencé par un cid ne doit JAMAIS être masqué comme image inline
    expect(
      isEmbeddedInlineImageAttachment({
        contentType: 'application/pdf',
        contentDisposition: 'inline',
        cid: '<doc@transimex.cm>',
        filename: 'bl.pdf',
        rawHtml: '<a href="cid:doc@transimex.cm">doc</a>',
      })
    ).toBe(false);
  });

  it('valide strictement les identifiants de pièces jointes contre les injections et mauvais UID', () => {
    expect(parseMailAttachmentId('42-p2', 42)).toEqual({ kind: 'part', part: '2' });
    expect(parseMailAttachmentId('42-p1.2.3', 42)).toEqual({ kind: 'part', part: '1.2.3' });
    expect(parseMailAttachmentId('42-1', 42)).toEqual({ kind: 'index', index: 0 });

    // Refus stricts
    expect(parseMailAttachmentId('99-p2', 42)).toBeNull();
    expect(parseMailAttachmentId('42-pHEADER', 42)).toBeNull();
    expect(parseMailAttachmentId('42-p1..2', 42)).toBeNull();
    expect(parseMailAttachmentId('42-p2\r\nLOGOUT', 42)).toBeNull();
    expect(parseMailAttachmentId('42-p1.2.3.4.5.6.7.8', 42)).toBeNull();
    expect(parseMailAttachmentId('42-0', 42)).toBeNull();
  });

  it('retrouve uniquement les nœuds feuilles via findStructureNodeByPart (refuse multipart)', () => {
    const structure: MessageStructureObject = {
      part: '1',
      type: 'multipart/mixed',
      childNodes: [
        { part: '1.1', type: 'text/plain' },
        { part: '1.2', type: 'application/pdf', parameters: { name: 'devis.pdf' } },
      ],
    };

    expect(findStructureNodeByPart(structure, '1')).toBeNull();
    expect(findStructureNodeByPart(structure, '1.2')?.type).toBe('application/pdf');
    expect(findStructureNodeByPart(structure, '9.9')).toBeNull();
  });

  it('ignore tout champ attachments venant du body JSON client et assainit les pièces jointes serveur SMTP', () => {
    const validated = validateSendMailPayload({
      to: ['commercial@transimex-cm.com'],
      subject: 'Test',
      textBody: 'Bonjour',
      attachments: [{ filename: 'secret.txt', path: '/etc/passwd' }],
    });
    expect(validated.valid).toBe(true);
    if (validated.valid) {
      expect(validated.data.attachments).toBeUndefined();
    }

    const sanitized = sanitizeSmtpAttachments([
      {
        filename: '../../etc/facture;evil="1".pdf\r\nX-Inject: 1',
        contentType: 'application/pdf; charset=utf-8',
        content: Buffer.from('%PDF-1.7'),
      },
      {
        filename: 'trop-lourd.pptx',
        contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        content: Buffer.alloc(MAX_SMTP_ATTACHMENT_BYTES + 1),
      },
    ]);

    expect(sanitized).toHaveLength(1);
    expect(sanitized[0].filename).toBe('facture_evil=_1_.pdfX-Inject_ 1');
    expect(sanitized[0].contentType).toBe('application/pdf');
    expect(sanitized[0].contentDisposition).toBe('attachment');

    // Plafond max 10 pièces jointes
    const many = Array.from({ length: MAX_SMTP_ATTACHMENTS + 5 }, (_, idx) => ({
      filename: `doc-${idx + 1}.pdf`,
      contentType: 'application/pdf',
      content: Buffer.from('ok'),
    }));
    expect(sanitizeSmtpAttachments(many)).toHaveLength(MAX_SMTP_ATTACHMENTS);
  });
});
