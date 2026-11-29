import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { vi } from 'vitest';
import {
  MailDetailDto,
  MailErrorCode,
  MailFolderDto,
  MailSummaryDto,
} from '../../core/models/mail.model';
import { AccessControlService } from '../../core/services/access-control.service';
import { MailService } from '../../core/services/mail.service';
import { MailClientComponent } from './mail-client';

function createMockMailService() {
  const mailboxEmail = signal<string | null>('erwinalberic@transimex-cm.com');
  const folders = signal<MailFolderDto[]>([
    {
      path: 'INBOX',
      name: 'INBOX',
      specialUse: 'inbox',
      totalMessages: 2,
      unreadMessages: 1,
      selectable: true,
    },
  ]);
  const selectedFolder = signal<string>('INBOX');
  const searchQuery = signal<string>('');
  const messages = signal<MailSummaryDto[]>([]);
  const page = signal<number>(1);
  const limit = signal<number>(25);
  const totalMessages = signal<number>(0);
  const hasNextPage = signal<boolean>(false);
  const selectedMessage = signal<MailDetailDto | null>(null);
  const selectedMessageRef = signal<string | null>(null);
  const unreadCount = signal<number>(1);
  const isMailboxConnected = signal<boolean>(true);
  const isLoadingFolders = signal<boolean>(false);
  const isLoadingMessages = signal<boolean>(false);
  const isLoadingDetail = signal<boolean>(false);
  const isSending = signal<boolean>(false);
  const isMutating = signal<boolean>(false);
  const errorCode = signal<MailErrorCode | null>(null);
  const errorMessage = signal<string | null>(null);

  return {
    mailboxEmail,
    folders,
    selectedFolder,
    searchQuery,
    messages,
    page,
    limit,
    totalMessages,
    hasNextPage,
    selectedMessage,
    selectedMessageRef,
    unreadCount,
    isMailboxConnected,
    isLoadingFolders,
    isLoadingMessages,
    isLoadingDetail,
    isSending,
    isMutating,
    errorCode,
    errorMessage,
    loadFolders: vi.fn().mockResolvedValue({
      success: true,
      data: { mailboxEmail: 'erwinalberic@transimex-cm.com', folders: folders() },
    }),
    loadMessages: vi.fn().mockResolvedValue({
      success: true,
      data: {
        folder: 'INBOX',
        uidValidity: 12,
        page: 1,
        limit: 25,
        total: 0,
        hasNextPage: false,
        messages: [],
      },
    }),
    loadMessageDetail: vi.fn().mockResolvedValue({ success: true }),
    updateFlags: vi.fn().mockResolvedValue({ success: true, data: { updated: true } }),
    moveMessage: vi.fn().mockResolvedValue({ success: true, data: { moved: true } }),
    deleteMessage: vi.fn().mockResolvedValue({ success: true, data: { deleted: true } }),
    downloadAttachment: vi.fn().mockResolvedValue({ success: true, data: { downloaded: true } }),
    createQuoteFromMessage: vi.fn().mockResolvedValue({
      success: true,
      data: { created: true, quoteId: 'quote-123' },
    }),
    sendMessage: vi.fn().mockResolvedValue({
      success: true,
      data: { sent: true, messageId: '<sent@transimex-cm.com>', acceptedCount: 1, rejectedCount: 0, sentFolderAppended: true },
    }),
    clearSelectedMessage: vi.fn(() => {
      selectedMessageRef.set(null);
      selectedMessage.set(null);
    }),
  };
}

describe('MailClientComponent', () => {
  let mockMailService: ReturnType<typeof createMockMailService>;
  let grantedPermissions: Set<string>;

  beforeEach(() => {
    mockMailService = createMockMailService();
    grantedPermissions = new Set(['module.mail.view', 'mail.read', 'mail.self.connect']);

    TestBed.configureTestingModule({
      imports: [MailClientComponent],
      providers: [
        provideRouter([]),
        { provide: MailService, useValue: mockMailService },
        {
          provide: AccessControlService,
          useValue: {
            hasPermission: (key: string) => grantedPermissions.has(key),
            loadMyPermissions: vi.fn().mockResolvedValue(undefined),
          },
        },
      ],
    });
  });

  it('affiche un état de refus lorsque mail.read est absent', async () => {
    grantedPermissions.delete('mail.read');
    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#mail-no-permission-state')).not.toBeNull();
    expect(mockMailService.loadFolders).not.toHaveBeenCalled();
  });

  it('affiche l’écran de connexion vers /profile lorsque la boîte n’est pas connectée', async () => {
    mockMailService.isMailboxConnected.set(false);
    mockMailService.errorCode.set('MAILBOX_NOT_CONNECTED');
    mockMailService.errorMessage.set('Votre boîte mail professionnelle n’est pas encore connectée.');

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#mail-not-connected-state')).not.toBeNull();
    expect(el.querySelector('#mail-go-connect-btn')).not.toBeNull();
  });

  it('rend le corps HTML assaini dans une iframe sandboxée sans allow-scripts ni allow-same-origin', async () => {
    const detail: MailDetailDto = {
      ref: 'SU5CT1g:12:42',
      folder: 'INBOX',
      uid: 42,
      uidValidity: 12,
      messageId: '<msg-42@transimex-cm.com>',
      subject: 'Demande de cotation Douala',
      from: { name: 'Client Test', address: 'client@example.com' },
      to: [{ name: 'Erwin', address: 'erwinalberic@transimex-cm.com' }],
      cc: [],
      replyTo: [],
      date: '2026-11-27T10:00:00.000Z',
      snippet: 'Bonjour, merci pour votre offre.',
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      sizeBytes: 1200,
      inReplyTo: null,
      references: [],
      textBody: 'Bonjour,\nmerci pour votre offre.',
      sanitizedHtml: '<p style="color:#1e293b">Bonjour,<br>merci pour votre offre.</p>',
      hasBlockedRemoteImages: true,
      blockedRemoteImagesCount: 2,
      attachments: [],
    };
    mockMailService.selectedMessageRef.set(detail.ref);
    mockMailService.selectedMessage.set(detail);

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const headerTopRow = el.querySelector('.mail-detail-header > div');
    expect(headerTopRow?.className).toContain('flex-wrap');

    const iframe = el.querySelector('#mail-detail-iframe') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();

    const sandboxAttr = iframe?.getAttribute('sandbox') ?? '';
    expect(sandboxAttr).not.toContain('allow-scripts');
    expect(sandboxAttr).not.toContain('allow-same-origin');
    expect(sandboxAttr).not.toContain('allow-forms');
    expect(iframe?.getAttribute('referrerpolicy')).toBe('no-referrer');

    const wrappedHtml = fixture.componentInstance.sandboxedEmailHtmlDocument();
    expect(wrappedHtml).toContain('<!doctype html>');
    expect(wrappedHtml).toContain('box-sizing: border-box');
    expect(wrappedHtml).toContain('max-width: 100%');
    expect(wrappedHtml).toContain('overflow-x: auto');
    expect(wrappedHtml).toContain('overflow-wrap: anywhere');
    expect(wrappedHtml).toContain('<p style="color:#1e293b">Bonjour,<br>merci pour votre offre.</p>');

    const renderedSrcdoc = iframe?.srcdoc ?? '';
    expect(renderedSrcdoc).toContain('<style>');
    expect(renderedSrcdoc).toContain('style="color:#1e293b"');
    expect(renderedSrcdoc).toContain('<br>');

    const allowImagesBtn = el.querySelector('#mail-allow-remote-images-btn') as HTMLButtonElement | null;
    expect(allowImagesBtn).not.toBeNull();
    allowImagesBtn?.click();
    expect(mockMailService.loadMessageDetail).toHaveBeenCalledWith('SU5CT1g:12:42', true);
  });

  it('n’affiche plus le bouton Texte brut et rend directement la vue HTML isolée', async () => {
    const detail: MailDetailDto = {
      ref: 'SU5CT1g:12:99',
      folder: 'INBOX',
      uid: 99,
      uidValidity: 12,
      messageId: null,
      subject: 'Suivi dossier',
      from: { name: 'Partenaire', address: 'partenaire@example.com' },
      to: [{ name: 'Erwin', address: 'erwinalberic@transimex-cm.com' }],
      cc: [],
      replyTo: [],
      date: '2026-11-27T11:30:00.000Z',
      snippet: 'Texte brut de suivi',
      isRead: true,
      isFlagged: false,
      hasAttachments: false,
      sizeBytes: 512,
      inReplyTo: null,
      references: [],
      textBody: 'Texte brut de suivi',
      sanitizedHtml: '<p>Texte brut de suivi</p>',
      hasBlockedRemoteImages: false,
      blockedRemoteImagesCount: 0,
      attachments: [],
    };
    mockMailService.selectedMessageRef.set(detail.ref);
    mockMailService.selectedMessage.set(detail);

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('#mail-toggle-plain-text-btn')).toBeNull();
    expect(el.querySelector('#mail-detail-iframe')).not.toBeNull();
    expect(el.querySelector('#mail-detail-plain-text')).toBeNull();
  });

  it('déclenche la recherche serveur IMAP et les actions de flags / cotation selon les permissions', async () => {
    const detail: MailDetailDto = {
      ref: 'SU5CT1g:12:77',
      folder: 'INBOX',
      uid: 77,
      uidValidity: 12,
      messageId: '<msg-77@example.com>',
      subject: 'Cotation Douala',
      from: { name: 'Client', address: 'client@example.com' },
      to: [{ name: 'Erwin', address: 'erwinalberic@transimex-cm.com' }],
      cc: [],
      replyTo: [],
      date: '2026-11-28T09:00:00.000Z',
      snippet: 'Demande de tarif',
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      sizeBytes: 900,
      inReplyTo: null,
      references: [],
      textBody: 'Demande de tarif',
      sanitizedHtml: '<p>Demande de tarif</p>',
      hasBlockedRemoteImages: false,
      blockedRemoteImagesCount: 0,
      attachments: [],
      linkedQuoteId: null,
    };
    mockMailService.selectedMessageRef.set(detail.ref);
    mockMailService.selectedMessage.set(detail);

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;

    // Sans quotes.create, le bouton Créer cotation est masqué
    expect(el.querySelector('#mail-create-quote-btn')).toBeNull();

    // Recherche serveur
    fixture.componentInstance.searchDraft.set('  douala  ');
    await fixture.componentInstance.onSearchSubmit();
    expect(mockMailService.loadMessages).toHaveBeenCalledWith('INBOX', 1, 25, 'douala');

    // Action Lu / Non lu
    const readBtn = el.querySelector('#mail-toggle-read-btn') as HTMLButtonElement | null;
    expect(readBtn).not.toBeNull();
    readBtn?.click();
    expect(mockMailService.updateFlags).toHaveBeenCalledWith('SU5CT1g:12:77', { isRead: true });
  });

  it('marque automatiquement un mail non lu comme lu à l’ouverture (et ne ré-appelle pas si déjà lu)', async () => {
    const unreadDetail: MailDetailDto = {
      ref: 'SU5CT1g:12:88',
      folder: 'INBOX',
      uid: 88,
      uidValidity: 12,
      messageId: '<msg-88@example.com>',
      subject: 'Nouvelle demande client',
      from: { name: 'Client', address: 'client@example.com' },
      to: [{ name: 'Erwin', address: 'erwinalberic@transimex-cm.com' }],
      cc: [],
      replyTo: [],
      date: '2026-11-28T10:00:00.000Z',
      snippet: 'Bonjour',
      isRead: false,
      isFlagged: false,
      hasAttachments: false,
      sizeBytes: 512,
      inReplyTo: null,
      references: [],
      textBody: 'Bonjour',
      sanitizedHtml: '<p>Bonjour</p>',
      hasBlockedRemoteImages: false,
      blockedRemoteImagesCount: 0,
      attachments: [],
      linkedQuoteId: null,
    };

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    mockMailService.loadMessageDetail.mockResolvedValueOnce({
      success: true,
      data: unreadDetail,
    });
    await fixture.componentInstance.onSelectMessage(unreadDetail);
    expect(mockMailService.updateFlags).toHaveBeenCalledWith('SU5CT1g:12:88', { isRead: true });

    mockMailService.updateFlags.mockClear();
    const readDetail: MailDetailDto = { ...unreadDetail, ref: 'SU5CT1g:12:89', uid: 89, isRead: true };
    mockMailService.loadMessageDetail.mockResolvedValueOnce({
      success: true,
      data: readDetail,
    });
    await fixture.componentInstance.onSelectMessage(readDetail);
    expect(mockMailService.updateFlags).not.toHaveBeenCalled();
  });

  it('n’affiche plus le bouton Actualiser et synchronise silencieusement toutes les 30s (avec pause onglet masqué et arrêt au destroy)', async () => {
    vi.useFakeTimers();
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let currentVisibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => currentVisibility,
    });

    try {
      const fixture = TestBed.createComponent(MailClientComponent);
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(0);
      fixture.detectChanges();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('#mail-refresh-btn')).toBeNull();

      mockMailService.loadFolders.mockClear();
      mockMailService.loadMessages.mockClear();

      // Après 30 secondes (onglet visible) : rafraîchissement silencieux dossiers + messages
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockMailService.loadFolders).toHaveBeenCalledTimes(1);
      expect(mockMailService.loadFolders).toHaveBeenCalledWith({ silent: true });
      expect(mockMailService.loadMessages).toHaveBeenCalledWith('INBOX', 1, 25, '', { silent: true });

      // Onglet masqué : aucun appel au cycle suivant
      mockMailService.loadFolders.mockClear();
      mockMailService.loadMessages.mockClear();
      currentVisibility = 'hidden';
      await vi.advanceTimersByTimeAsync(30_000);
      expect(mockMailService.loadFolders).not.toHaveBeenCalled();
      expect(mockMailService.loadMessages).not.toHaveBeenCalled();

      // Après destruction du composant : timer nettoyé même si onglet redevient visible
      currentVisibility = 'visible';
      fixture.destroy();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockMailService.loadFolders).not.toHaveBeenCalled();
      expect(mockMailService.loadMessages).not.toHaveBeenCalled();
    } finally {
      if (visibilityDescriptor) {
        Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
      } else {
        delete (document as unknown as Record<string, unknown>)['visibilityState'];
      }
      vi.useRealTimers();
    }
  });

  it('déclenche un rafraîchissement silencieux immédiat après l’envoi d’un email', async () => {
    grantedPermissions.add('mail.send');
    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();

    mockMailService.loadFolders.mockClear();
    mockMailService.loadMessages.mockClear();

    await fixture.componentInstance.onSendMail({
      to: ['erwinalberic@transimex-cm.com'],
      cc: [],
      bcc: [],
      subject: 'Test réception directe',
      textBody: 'Bonjour',
      inReplyTo: null,
      references: [],
    });
    await fixture.whenStable();

    expect(mockMailService.sendMessage).toHaveBeenCalledTimes(1);
    expect(mockMailService.loadFolders).toHaveBeenCalledWith({ silent: true });
    expect(mockMailService.loadMessages).toHaveBeenCalledWith('INBOX', 1, 25, '', { silent: true });
    fixture.destroy();
  });

  it('affiche les pièces jointes Word, PDF, Excel, PowerPoint en cartes colorées avec anti-spoofing et téléchargement au clic', async () => {
    const detailWithAttachments: MailDetailDto = {
      ref: 'SU5CT1g:12:91',
      folder: 'INBOX',
      uid: 91,
      uidValidity: 12,
      messageId: '<msg-91@example.com>',
      subject: 'Fwd: Cameroon Urgent RFQ',
      from: { name: 'Cyrile Saba', address: 'sabacyrile@gmail.com' },
      to: [{ name: 'Erwin', address: 'erwinalberic@transimex-cm.com' }],
      cc: [],
      replyTo: [],
      date: '2026-11-28T10:06:00.000Z',
      snippet: 'Documents RFQ',
      isRead: true,
      isFlagged: false,
      hasAttachments: true,
      sizeBytes: 620_000,
      inReplyTo: null,
      references: [],
      textBody: 'Ci-joint les documents.',
      sanitizedHtml: '<p>Ci-joint les documents.</p>',
      hasBlockedRemoteImages: false,
      blockedRemoteImagesCount: 0,
      attachments: [
        {
          id: '91-p2',
          filename: 'REMANT AFRICA LOGISTICS - DLA-45332.0.doc',
          contentType: 'application/msword',
          sizeBytes: 266 * 1024,
          contentId: null,
          isInline: false,
        },
        {
          id: '91-p3',
          filename: 'REMANT AFRICA LOGISTICS - DLA-45332.0.pdf',
          contentType: 'application/pdf',
          sizeBytes: 263 * 1024,
          contentId: null,
          isInline: false,
        },
        {
          id: '91-p4',
          filename: 'Synthèse DLA-45332.0.xlsx',
          contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeBytes: 58 * 1024,
          contentId: null,
          isInline: false,
        },
        {
          id: '91-p5',
          filename: 'Offre.pptx',
          contentType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
          sizeBytes: 1_500_000,
          contentId: null,
          isInline: false,
        },
        {
          id: '91-p6',
          filename: 'piege.pdf.exe',
          contentType: 'application/pdf',
          sizeBytes: 4096,
          contentId: null,
          isInline: false,
        },
      ],
      linkedQuoteId: null,
    };

    mockMailService.selectedMessageRef.set(detailWithAttachments.ref);
    mockMailService.selectedMessage.set(detailWithAttachments);

    const fixture = TestBed.createComponent(MailClientComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const cards = Array.from(el.querySelectorAll('.mail-attachment-card')) as HTMLButtonElement[];
    expect(cards).toHaveLength(5);

    expect(cards[0].getAttribute('data-kind')).toBe('word');
    expect(cards[0].querySelector('.mail-doc-badge')?.textContent?.trim()).toBe('W');
    expect(cards[0].querySelector('.mail-attachment-size')?.textContent?.trim()).toBe('266 Ko');

    expect(cards[1].getAttribute('data-kind')).toBe('pdf');
    expect(cards[1].querySelector('.mail-doc-badge')?.textContent?.trim()).toBe('PDF');
    expect(cards[1].querySelector('.mail-attachment-size')?.textContent?.trim()).toBe('263 Ko');

    expect(cards[2].getAttribute('data-kind')).toBe('excel');
    expect(cards[2].querySelector('.mail-doc-badge')?.textContent?.trim()).toBe('X');
    expect(cards[2].querySelector('.mail-attachment-size')?.textContent?.trim()).toBe('58 Ko');

    expect(cards[3].getAttribute('data-kind')).toBe('powerpoint');
    expect(cards[3].querySelector('.mail-doc-badge')?.textContent?.trim()).toBe('P');

    // Anti-spoofing : .pdf.exe reste en type générique 'file' (jamais 'pdf')
    expect(cards[4].getAttribute('data-kind')).toBe('file');
    expect(cards[4].querySelector('.mail-doc-badge')?.textContent?.trim()).toBe('DOC');

    cards[1].click();
    expect(mockMailService.downloadAttachment).toHaveBeenCalledWith(
      'SU5CT1g:12:91',
      '91-p3',
      'REMANT AFRICA LOGISTICS - DLA-45332.0.pdf'
    );
  });
});
