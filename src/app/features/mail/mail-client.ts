import { DatePipe, isPlatformBrowser } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  OnDestroy,
  OnInit,
  PLATFORM_ID,
  computed,
  inject,
  signal,
} from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { Router, RouterLink } from '@angular/router';
import { MatIconModule } from '@angular/material/icon';
import {
  MailAddressDto,
  MailAttachmentMetaDto,
  MailComposerDraft,
  MailDetailDto,
  MailFolderDto,
  MailFolderSpecialUse,
  MailMoveTarget,
  MailSummaryDto,
  SendMailRequestDto,
} from '../../core/models/mail.model';
import { QuoteAssignee } from '../../core/models/quote.model';
import { AccessControlService } from '../../core/services/access-control.service';
import { MailService } from '../../core/services/mail.service';
import { ProspectService } from '../../core/services/prospect.service';
import { QuoteService } from '../../core/services/quote.service';
import { MailComposerComponent } from './mail-composer/mail-composer';

const AUTO_SYNC_INTERVAL_MS = 30_000;
const FOCUS_SYNC_COOLDOWN_MS = 5_000;

export type AttachmentVisualKind =
  | 'word'
  | 'pdf'
  | 'excel'
  | 'powerpoint'
  | 'image'
  | 'archive'
  | 'file';

export interface AttachmentVisualMeta {
  kind: AttachmentVisualKind;
  badge: string;
  label: string;
}

const DANGEROUS_ATTACHMENT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.svg',
  '.svgz',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.ps1',
  '.sh',
  '.vbs',
  '.msi',
  '.scr',
  '.com',
  '.pif',
  '.hta',
  '.jar',
  '.php',
]);

@Component({
  selector: 'app-mail-client',
  imports: [DatePipe, RouterLink, MatIconModule, MailComposerComponent],
  templateUrl: './mail-client.html',
  styleUrl: './mail-client.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:visibilitychange)': 'onVisibilityOrFocusSync()',
    '(window:focus)': 'onVisibilityOrFocusSync()',
  },
})
export class MailClientComponent implements OnInit, OnDestroy {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly router = inject(Router);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly quoteService = inject(QuoteService, { optional: true });
  private readonly prospectService = inject(ProspectService, { optional: true });
  public readonly mailService = inject(MailService);
  public readonly accessControl = inject(AccessControlService);

  private autoSyncTimer: ReturnType<typeof setInterval> | null = null;
  private isAutoSyncRunning = false;
  private lastAutoSyncAtMs = 0;

  public readonly remoteImagesAllowed = signal<boolean>(false);
  public readonly showPlainText = signal<boolean>(false);
  public readonly isMobileFoldersOpen = signal<boolean>(false);
  public readonly activeComposerDraft = signal<MailComposerDraft | null>(null);
  public readonly composerError = signal<string | null>(null);
  public readonly sendFeedback = signal<string | null>(null);
  public readonly searchDraft = signal<string>('');
  public readonly actionError = signal<string | null>(null);
  public readonly downloadingAttachmentId = signal<string | null>(null);
  public readonly pendingDeleteConfirmRef = signal<string | null>(null);

  // Modale « Transférer à un commercial (avec suivi) »
  public readonly forwardAssignTarget = signal<MailDetailDto | null>(null);
  public readonly forwardAssignRepId = signal<string>('');
  public readonly forwardAssignClientEmail = signal<string>('');
  public readonly forwardAssignClientName = signal<string>('');
  public readonly forwardAssignNote = signal<string>('');
  public readonly forwardAssignError = signal<string | null>(null);
  public readonly isLoadingAssignees = signal<boolean>(false);

  // Modale de décision explicite « Contact introuvable — Créer le contact ? »
  public readonly missingContactTarget = signal<MailDetailDto | null>(null);
  public readonly missingContactEmail = signal<string>('');
  public readonly missingContactCompany = signal<string>('');
  public readonly missingContactName = signal<string>('');
  public readonly missingContactPhone = signal<string>('');
  public readonly missingContactError = signal<string | null>(null);
  public readonly isCreatingMissingContact = signal<boolean>(false);

  public readonly canReadMail = computed(() =>
    this.accessControl.hasPermission('mail.read')
  );
  public readonly canSendMail = computed(() =>
    this.accessControl.hasPermission('mail.send')
  );
  public readonly canConnectMail = computed(() =>
    this.accessControl.hasPermission('mail.self.connect')
  );
  public readonly canCreateQuote = computed(() =>
    this.accessControl.hasPermission('quotes.create')
  );
  public readonly canCreateProspect = computed(() =>
    this.accessControl.hasPermission('prospects.create')
  );
  public readonly canForwardAssign = computed(
    () => this.canSendMail() && this.accessControl.hasPermission('quotes.assign')
  );
  public readonly commercialAssignees = computed<QuoteAssignee[]>(
    () => this.quoteService?.assignees() ?? []
  );
  public readonly isCurrentFolderTrash = computed(
    () => this.activeFolderMeta()?.specialUse === 'trash'
  );

  public readonly isMailboxMissing = computed(() => {
    const code = this.mailService.errorCode();
    return code === 'MAILBOX_NOT_CONNECTED' || code === 'MAIL_SERVER_NOT_CONFIGURED';
  });

  public readonly isAuthExpired = computed(
    () => this.mailService.errorCode() === 'MAILBOX_AUTH_FAILED'
  );

  public readonly activeFolderMeta = computed<MailFolderDto | null>(() => {
    const selected = this.mailService.selectedFolder();
    return this.mailService.folders().find((f) => f.path === selected) ?? null;
  });

  public readonly totalPages = computed(() => {
    const total = this.mailService.totalMessages();
    const limit = this.mailService.limit();
    if (total <= 0 || limit <= 0) return 1;
    return Math.max(1, Math.ceil(total / limit));
  });

  /**
   * Document HTML5 complet généré à partir du HTML déjà assaini côté serveur
   * (`sanitize-html` avec liste blanche stricte : balises, attributs, schémas d'URL et CSS sûrs).
   * Exposé en chaîne pure pour les tests unitaires et injecté exclusivement dans
   * `<iframe id="mail-detail-iframe" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" [srcdoc]>`.
   */
  public readonly sandboxedEmailHtmlDocument = computed<string>(() => {
    const detail = this.mailService.selectedMessage();
    if (!detail) return '';
    return [
      '<!doctype html>',
      '<html lang="fr">',
      '<head>',
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      '<style>',
      '*, *::before, *::after { box-sizing: border-box; }',
      'html, body { margin: 0; padding: 0; max-width: 100%; background: #ffffff; color: #0f172a; }',
      "body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; font-size: 14px; line-height: 1.6; padding: 14px; overflow-wrap: anywhere; word-break: break-word; }",
      'img { max-width: 100% !important; height: auto !important; }',
      'table { max-width: 100% !important; border-collapse: collapse; }',
      'pre, code { white-space: pre-wrap; word-break: break-word; max-width: 100%; }',
      'blockquote { margin: 0.75rem 0; padding-left: 0.875rem; border-left: 3px solid #cbd5e1; color: #475569; }',
      'hr { border: 0; border-top: 1px solid #e2e8f0; margin: 14px 0; }',
      'a { color: #0b5ed7; word-break: break-word; }',
      '.mail-body-root { max-width: 100%; overflow-x: auto; }',
      '</style>',
      '</head>',
      `<body><div class="mail-body-root">${detail.sanitizedHtml}</div></body>`,
      '</html>',
    ].join('\n');
  });

  /**
   * Justification S5 (`bypassSecurityTrustHtml`) :
   * Utilisé EXCLUSIVEMENT pour le `[srcdoc]` de l'iframe `#mail-detail-iframe` afin de préserver
   * les styles sûrs (`<style>` responsive et `style="..."` filtrés côté serveur) sans que
   * `SecurityContext.HTML` d'Angular ne supprime la mise en page des emails Outlook/Gmail.
   * Double barrière de sécurité indépendante :
   * 1) Assainissement serveur strict via `sanitize-html` (`src/server/mail-sanitize.ts`, aucun `<script>`,
   *    `<iframe>`, `<svg>`, `on*`, `javascript:`, ni pixels distants sans consentement).
   * 2) Isolation navigateur `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer">`
   *    (origine opaque, SANS `allow-scripts`, SANS `allow-same-origin`, SANS `allow-forms`).
   */
  public readonly sandboxedEmailHtml = computed<SafeHtml>(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.sandboxedEmailHtmlDocument())
  );

  public ngOnInit(): void {
    void this.initializeMailbox();
  }

  public ngOnDestroy(): void {
    this.stopAutoSync();
  }

  public async initializeMailbox(): Promise<void> {
    await this.accessControl.loadMyPermissions();
    if (!this.canReadMail()) {
      this.stopAutoSync();
      return;
    }

    const folderRes = await this.mailService.loadFolders();
    if (!folderRes.success || !folderRes.data) {
      this.stopAutoSync();
      return;
    }

    const inbox =
      folderRes.data.folders.find((f) => f.specialUse === 'inbox') ??
      folderRes.data.folders[0];
    const targetFolder = inbox?.path || 'INBOX';
    await this.mailService.loadMessages(targetFolder, 1);
    this.lastAutoSyncAtMs = Date.now();
    this.startAutoSync();
  }

  private startAutoSync(): void {
    if (!isPlatformBrowser(this.platformId) || this.autoSyncTimer !== null || !this.canReadMail()) {
      return;
    }
    this.autoSyncTimer = setInterval(() => {
      void this.runSilentSync(false);
    }, AUTO_SYNC_INTERVAL_MS);
  }

  private stopAutoSync(): void {
    if (this.autoSyncTimer !== null) {
      clearInterval(this.autoSyncTimer);
      this.autoSyncTimer = null;
    }
  }

  public onVisibilityOrFocusSync(): void {
    if (!isPlatformBrowser(this.platformId)) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    if (Date.now() - this.lastAutoSyncAtMs < FOCUS_SYNC_COOLDOWN_MS) return;
    void this.runSilentSync(false);
  }

  public async runSilentSync(force = false): Promise<void> {
    if (!this.canReadMail() || this.isMailboxMissing() || this.isAuthExpired()) {
      this.stopAutoSync();
      return;
    }
    if (!this.mailService.isMailboxConnected()) {
      return;
    }
    if (!force && typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return;
    }
    if (
      this.isAutoSyncRunning ||
      this.mailService.isLoadingFolders() ||
      this.mailService.isLoadingMessages() ||
      this.mailService.isMutating() ||
      this.mailService.isSending()
    ) {
      return;
    }

    this.isAutoSyncRunning = true;
    try {
      const currentFolder = this.mailService.selectedFolder();
      const currentPage = this.mailService.page();
      const currentLimit = this.mailService.limit();
      const currentQuery = this.mailService.searchQuery();
      const foldersRes = await this.mailService.loadFolders({ silent: true });
      if (foldersRes.success) {
        await this.mailService.loadMessages(
          currentFolder,
          currentPage,
          currentLimit,
          currentQuery,
          { silent: true }
        );
      } else if (this.isMailboxMissing() || this.isAuthExpired()) {
        this.stopAutoSync();
      }
      this.lastAutoSyncAtMs = Date.now();
    } finally {
      this.isAutoSyncRunning = false;
    }
  }

  public async onSelectFolder(folder: MailFolderDto): Promise<void> {
    this.isMobileFoldersOpen.set(false);
    this.remoteImagesAllowed.set(false);
    this.showPlainText.set(false);
    this.searchDraft.set('');
    this.actionError.set(null);
    this.pendingDeleteConfirmRef.set(null);
    this.mailService.clearSelectedMessage();
    await this.mailService.loadMessages(folder.path, 1, this.mailService.limit(), '');
  }

  public onSearchInput(event: Event): void {
    const input = event.target as HTMLInputElement | null;
    this.searchDraft.set(input?.value ?? '');
  }

  public async onSearchSubmit(event?: Event): Promise<void> {
    event?.preventDefault();
    const cleaned = this.searchDraft().trim().slice(0, 100);
    this.searchDraft.set(cleaned);
    this.actionError.set(null);
    this.pendingDeleteConfirmRef.set(null);
    this.mailService.clearSelectedMessage();
    await this.mailService.loadMessages(
      this.mailService.selectedFolder(),
      1,
      this.mailService.limit(),
      cleaned
    );
  }

  public async onClearSearch(): Promise<void> {
    this.searchDraft.set('');
    this.actionError.set(null);
    this.mailService.clearSelectedMessage();
    await this.mailService.loadMessages(
      this.mailService.selectedFolder(),
      1,
      this.mailService.limit(),
      ''
    );
  }

  public async onRefresh(): Promise<void> {
    const currentFolder = this.mailService.selectedFolder();
    const currentPage = this.mailService.page();
    const currentQuery = this.mailService.searchQuery();
    const foldersRes = await this.mailService.loadFolders();
    if (foldersRes.success) {
      await this.mailService.loadMessages(
        currentFolder,
        currentPage,
        this.mailService.limit(),
        currentQuery
      );
      this.lastAutoSyncAtMs = Date.now();
      this.startAutoSync();
    }
  }

  public async onPreviousPage(): Promise<void> {
    const currentPage = this.mailService.page();
    if (currentPage <= 1 || this.mailService.isLoadingMessages()) return;
    this.mailService.clearSelectedMessage();
    await this.mailService.loadMessages(
      this.mailService.selectedFolder(),
      currentPage - 1,
      this.mailService.limit(),
      this.mailService.searchQuery()
    );
  }

  public async onNextPage(): Promise<void> {
    if (!this.mailService.hasNextPage() || this.mailService.isLoadingMessages()) return;
    this.mailService.clearSelectedMessage();
    await this.mailService.loadMessages(
      this.mailService.selectedFolder(),
      this.mailService.page() + 1,
      this.mailService.limit(),
      this.mailService.searchQuery()
    );
  }

  public async onSelectMessage(summary: MailSummaryDto): Promise<void> {
    this.remoteImagesAllowed.set(false);
    this.showPlainText.set(false);
    this.actionError.set(null);
    this.pendingDeleteConfirmRef.set(null);
    const res = await this.mailService.loadMessageDetail(summary.ref, false);
    if (res.success && res.data && !res.data.isRead) {
      void this.mailService.updateFlags(summary.ref, { isRead: true });
    }
  }

  public async onToggleRead(detail: MailDetailDto): Promise<void> {
    if (this.mailService.isMutating()) return;
    this.actionError.set(null);
    const res = await this.mailService.updateFlags(detail.ref, { isRead: !detail.isRead });
    if (!res.success) {
      this.actionError.set(res.error || 'Impossible de mettre à jour le statut de lecture.');
    }
  }

  public async onToggleFlagged(detail: MailDetailDto): Promise<void> {
    if (this.mailService.isMutating()) return;
    this.actionError.set(null);
    const res = await this.mailService.updateFlags(detail.ref, { isFlagged: !detail.isFlagged });
    if (!res.success) {
      this.actionError.set(res.error || 'Impossible de mettre à jour le suivi du message.');
    }
  }

  public async onMoveMessage(detail: MailDetailDto, target: MailMoveTarget): Promise<void> {
    if (this.mailService.isMutating()) return;
    this.actionError.set(null);
    this.pendingDeleteConfirmRef.set(null);
    const res = await this.mailService.moveMessage(detail.ref, target);
    if (!res.success) {
      this.actionError.set(res.error || 'Impossible de déplacer ce message.');
      return;
    }
    this.sendFeedback.set(
      target === 'trash' ? 'Message déplacé vers la corbeille.' : 'Message archivé.'
    );
  }

  public onRequestPermanentDelete(detail: MailDetailDto): void {
    this.actionError.set(null);
    this.pendingDeleteConfirmRef.set(detail.ref);
  }

  public onCancelPermanentDelete(): void {
    this.pendingDeleteConfirmRef.set(null);
  }

  public async onConfirmPermanentDelete(detail: MailDetailDto): Promise<void> {
    if (this.mailService.isMutating()) return;
    this.actionError.set(null);
    const res = await this.mailService.deleteMessage(detail.ref);
    this.pendingDeleteConfirmRef.set(null);
    if (!res.success) {
      this.actionError.set(res.error || 'Impossible de supprimer définitivement ce message.');
      return;
    }
    this.sendFeedback.set('Message supprimé définitivement.');
  }

  public async onDownloadAttachment(
    detail: MailDetailDto,
    att: MailAttachmentMetaDto
  ): Promise<void> {
    if (this.downloadingAttachmentId()) return;
    this.actionError.set(null);
    this.downloadingAttachmentId.set(att.id);
    try {
      const res = await this.mailService.downloadAttachment(detail.ref, att.id, att.filename);
      if (!res.success) {
        this.actionError.set(res.error || 'Impossible de télécharger cette pièce jointe.');
      }
    } finally {
      this.downloadingAttachmentId.set(null);
    }
  }

  public async onCreateOrOpenQuote(detail: MailDetailDto): Promise<void> {
    if (!this.canCreateQuote()) return;
    this.actionError.set(null);

    if (detail.linkedQuoteId) {
      await this.router.navigate(['/quotes'], {
        queryParams: { quoteId: detail.linkedQuoteId },
      });
      return;
    }

    if (this.mailService.isMutating()) return;
    const res = await this.mailService.createQuoteFromMessage(detail.ref);
    if (!res.success || !res.data?.quoteId) {
      if (res.code === 'MAIL_CONTACT_NOT_FOUND') {
        const email = (res.clientEmail || detail.from?.address || '').trim();
        const name = (res.clientName || (detail.from?.name !== email ? detail.from?.name : '') || '').trim();
        this.missingContactEmail.set(email);
        this.missingContactCompany.set(name);
        this.missingContactName.set(name);
        this.missingContactPhone.set('');
        this.missingContactError.set(null);
        this.missingContactTarget.set(detail);
        return;
      }
      this.actionError.set(res.error || 'Impossible de créer la cotation depuis cet email.');
      return;
    }

    await this.router.navigate(['/quotes'], {
      queryParams: { quoteId: res.data.quoteId },
    });
  }

  public onCloseMissingContactModal(): void {
    this.missingContactError.set(null);
    this.missingContactTarget.set(null);
  }

  public onMissingContactCompanyChange(event: Event): void {
    this.missingContactCompany.set((event.target as HTMLInputElement).value);
  }

  public onMissingContactNameChange(event: Event): void {
    this.missingContactName.set((event.target as HTMLInputElement).value);
  }

  public onMissingContactPhoneChange(event: Event): void {
    this.missingContactPhone.set((event.target as HTMLInputElement).value);
  }

  public async onConfirmCreateMissingContact(event: Event): Promise<void> {
    event.preventDefault();
    const detail = this.missingContactTarget();
    if (!detail || !this.canCreateProspect() || !this.prospectService) return;

    const companyName = this.missingContactCompany().trim();
    const contactName = this.missingContactName().trim();
    const email = this.missingContactEmail().trim().toLowerCase();
    const phone = this.missingContactPhone().trim();

    if (companyName.length < 2) {
      this.missingContactError.set('Renseignez le nom du client / de la société (2 caractères minimum).');
      return;
    }
    if (!email) {
      this.missingContactError.set('Adresse email client introuvable.');
      return;
    }

    this.isCreatingMissingContact.set(true);
    this.missingContactError.set(null);
    try {
      const created = await this.prospectService.createProspect({
        name: companyName,
        companyName,
        contactName: contactName || null,
        email,
        phone: phone || null,
        source: 'email',
      });

      if (!created.success || !created.data?.id) {
        this.missingContactError.set(created.error || 'Impossible de créer ce contact.');
        return;
      }

      this.missingContactTarget.set(null);
      this.sendFeedback.set(`Contact « ${companyName} » créé avec succès.`);

      if (this.canCreateQuote()) {
        const quoteRes = await this.mailService.createQuoteFromMessage(detail.ref);
        if (quoteRes.success && quoteRes.data?.quoteId) {
          await this.router.navigate(['/quotes'], {
            queryParams: { quoteId: quoteRes.data.quoteId },
          });
          return;
        }
        this.actionError.set(
          quoteRes.error || 'Le contact a été créé, mais la cotation n’a pas pu être initialisée.'
        );
      }
    } finally {
      this.isCreatingMissingContact.set(false);
    }
  }

  public async onAllowRemoteImages(): Promise<void> {
    const ref = this.mailService.selectedMessageRef();
    if (!ref || this.mailService.isLoadingDetail()) return;
    const res = await this.mailService.loadMessageDetail(ref, true);
    if (res.success) {
      this.remoteImagesAllowed.set(true);
    }
  }

  public onCloseMobileDetail(): void {
    this.mailService.clearSelectedMessage();
  }

  public togglePlainTextView(): void {
    this.showPlainText.update((v) => !v);
  }

  public toggleMobileFolders(): void {
    this.isMobileFoldersOpen.update((v) => !v);
  }

  public onOpenNewMessage(): void {
    if (!this.canSendMail()) return;
    this.composerError.set(null);
    this.sendFeedback.set(null);
    this.activeComposerDraft.set({
      mode: 'new',
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      textBody: '',
      inReplyTo: null,
      references: [],
    });
  }

  public onReply(detail: MailDetailDto, replyAll = false): void {
    if (!this.canSendMail()) return;
    this.composerError.set(null);
    this.sendFeedback.set(null);

    const ownEmailLower = (this.mailService.mailboxEmail() || '').trim().toLowerCase();
    const replyPrimary =
      detail.replyTo.map((a) => a.address).filter(Boolean)[0] ||
      detail.from?.address ||
      '';
    const toList = replyPrimary ? [replyPrimary] : [];
    const seen = new Set<string>(toList.map((e) => e.toLowerCase()));
    if (ownEmailLower) seen.add(ownEmailLower);

    const ccList: string[] = [];
    if (replyAll) {
      for (const addr of [...detail.to, ...detail.cc]) {
        const clean = (addr.address || '').trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        if (!seen.has(lower)) {
          seen.add(lower);
          ccList.push(clean);
        }
      }
    }

    const baseSubject = detail.subject.trim();
    const replySubject = /^re\s*:/i.test(baseSubject) ? baseSubject : `Re: ${baseSubject}`;
    const references = [...detail.references];
    if (detail.messageId && !references.includes(detail.messageId)) {
      references.push(detail.messageId);
    }

    this.activeComposerDraft.set({
      mode: replyAll ? 'reply_all' : 'reply',
      to: toList,
      cc: ccList,
      bcc: [],
      subject: replySubject.slice(0, 250),
      textBody: this.buildQuotedReplyBody(detail, false),
      inReplyTo: detail.messageId,
      references,
    });
  }

  public onForward(detail: MailDetailDto): void {
    if (!this.canSendMail()) return;
    this.composerError.set(null);
    this.sendFeedback.set(null);

    const baseSubject = detail.subject.trim();
    const fwdSubject = /^(?:tr|fwd)\s*:/i.test(baseSubject) ? baseSubject : `Tr: ${baseSubject}`;

    this.activeComposerDraft.set({
      mode: 'forward',
      to: [],
      cc: [],
      bcc: [],
      subject: fwdSubject.slice(0, 250),
      textBody: this.buildQuotedReplyBody(detail, true),
      inReplyTo: null,
      references: [],
    });
  }

  public async onOpenForwardAssign(detail: MailDetailDto): Promise<void> {
    if (!this.canForwardAssign()) return;
    this.forwardAssignError.set(null);
    this.sendFeedback.set(null);
    this.forwardAssignTarget.set(detail);
    this.forwardAssignRepId.set('');
    this.forwardAssignClientEmail.set((detail.from?.address || '').trim());
    this.forwardAssignClientName.set(
      detail.from?.name && detail.from.name !== detail.from.address
        ? detail.from.name.trim()
        : ''
    );
    this.forwardAssignNote.set('');

    if (this.quoteService && this.quoteService.assignees().length === 0) {
      this.isLoadingAssignees.set(true);
      try {
        await this.quoteService.loadAssignees();
      } finally {
        this.isLoadingAssignees.set(false);
      }
    }
  }

  public onCloseForwardAssign(): void {
    this.forwardAssignError.set(null);
    this.forwardAssignTarget.set(null);
  }

  public onForwardAssignRepChange(event: Event): void {
    this.forwardAssignRepId.set((event.target as HTMLSelectElement).value);
  }

  public onForwardAssignClientEmailChange(event: Event): void {
    this.forwardAssignClientEmail.set((event.target as HTMLInputElement).value);
  }

  public onForwardAssignClientNameChange(event: Event): void {
    this.forwardAssignClientName.set((event.target as HTMLInputElement).value);
  }

  public onForwardAssignNoteChange(event: Event): void {
    this.forwardAssignNote.set((event.target as HTMLTextAreaElement).value);
  }

  public formatAssigneeLabel(assignee: QuoteAssignee): string {
    const full = `${assignee.firstName || ''} ${assignee.lastName || ''}`.trim();
    return full ? `${full} (${assignee.email})` : assignee.email;
  }

  public async onSubmitForwardAssign(event: Event): Promise<void> {
    event.preventDefault();
    const detail = this.forwardAssignTarget();
    if (!detail || !this.canForwardAssign()) return;

    const assignedTo = this.forwardAssignRepId().trim();
    const clientEmail = this.forwardAssignClientEmail().trim();
    const clientName = this.forwardAssignClientName().trim();
    const note = this.forwardAssignNote().trim();

    if (!assignedTo) {
      this.forwardAssignError.set('Sélectionnez le commercial destinataire.');
      return;
    }
    if (!clientEmail) {
      this.forwardAssignError.set('Renseignez l’adresse email du client d’origine.');
      return;
    }

    this.forwardAssignError.set(null);
    const res = await this.mailService.forwardAssignMessage(detail.ref, {
      assignedTo,
      clientEmail,
      clientName: clientName || null,
      note: note || null,
    });

    if (!res.success || !res.data?.assignment) {
      this.forwardAssignError.set(
        res.error || 'Impossible de transférer cette demande au commercial.'
      );
      return;
    }

    this.forwardAssignTarget.set(null);
    this.sendFeedback.set(
      `Demande transférée à ${res.data.assignment.assignedToName} avec suivi d’ouverture (aucune cotation créée automatiquement).`
    );

    void this.runSilentSync(true);
  }

  public onCloseComposer(): void {
    this.composerError.set(null);
    this.activeComposerDraft.set(null);
  }

  public dismissSendFeedback(): void {
    this.sendFeedback.set(null);
  }

  public async onSendMail(payload: SendMailRequestDto): Promise<void> {
    this.composerError.set(null);
    const res = await this.mailService.sendMessage(payload);
    if (!res.success || !res.data?.sent) {
      this.composerError.set(res.error || 'Impossible d’envoyer votre message.');
      return;
    }

    this.activeComposerDraft.set(null);
    this.sendFeedback.set(
      res.data.sentFolderAppended
        ? 'Message envoyé et enregistré dans vos éléments envoyés.'
        : 'Message envoyé avec succès.'
    );

    void this.runSilentSync(true);
  }

  private buildQuotedReplyBody(detail: MailDetailDto, isForward: boolean): string {
    const senderLabel = detail.from
      ? this.formatAddressList([detail.from])
      : 'Expéditeur inconnu';
    const dateLabel = detail.date
      ? new Date(detail.date).toLocaleString('fr-FR')
      : '';
    const originalText = (detail.textBody || '').trim().slice(0, 20_000);

    if (isForward) {
      return [
        '',
        '',
        '---------- Message transféré ----------',
        `De : ${senderLabel}`,
        ...(dateLabel ? [`Date : ${dateLabel}`] : []),
        `Objet : ${detail.subject}`,
        `À : ${this.formatAddressList(detail.to)}`,
        '',
        originalText,
      ].join('\n');
    }

    const quotedLines = originalText
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');

    return [
      '',
      '',
      `Le ${dateLabel || 'récemment'}, ${senderLabel} a écrit :`,
      quotedLines,
    ].join('\n');
  }

  public folderIcon(specialUse: MailFolderSpecialUse): string {
    switch (specialUse) {
      case 'inbox':
        return 'inbox';
      case 'sent':
        return 'send';
      case 'drafts':
        return 'drafts';
      case 'trash':
        return 'delete';
      case 'junk':
        return 'report';
      case 'archive':
        return 'archive';
      default:
        return 'folder';
    }
  }

  public folderDisplayName(folder: MailFolderDto): string {
    switch (folder.specialUse) {
      case 'inbox':
        return 'Boîte de réception';
      case 'sent':
        return 'Envoyés';
      case 'drafts':
        return 'Brouillons';
      case 'trash':
        return 'Corbeille';
      case 'junk':
        return 'Indésirables';
      case 'archive':
        return 'Archives';
      default:
        return folder.name;
    }
  }

  public formatSender(summary: MailSummaryDto): string {
    if (!summary.from) return 'Expéditeur inconnu';
    return summary.from.name || summary.from.address || 'Expéditeur inconnu';
  }

  public formatAddressList(list: readonly MailAddressDto[]): string {
    if (!list || list.length === 0) return '—';
    return list
      .map((item) =>
        item.name && item.address && item.name !== item.address
          ? `${item.name} <${item.address}>`
          : item.address || item.name
      )
      .join(', ');
  }

  public getAttachmentVisual(att: MailAttachmentMetaDto): AttachmentVisualMeta {
    const filename = (att.filename || '').trim().toLowerCase();
    const dotIdx = filename.lastIndexOf('.');
    const ext = dotIdx !== -1 ? filename.slice(dotIdx) : '';
    const mime = (att.contentType || '').toLowerCase().split(';')[0].trim();

    // Anti-spoofing visuel (S9) : ne jamais déguiser une extension exécutable/HTML en document Office/PDF
    if (ext && DANGEROUS_ATTACHMENT_EXTENSIONS.has(ext)) {
      return { kind: 'file', badge: 'DOC', label: 'Fichier' };
    }

    if (ext === '.pdf' || mime === 'application/pdf') {
      return { kind: 'pdf', badge: 'PDF', label: 'Document PDF' };
    }

    if (
      ext === '.doc' ||
      ext === '.docx' ||
      ext === '.rtf' ||
      ext === '.odt' ||
      mime === 'application/msword' ||
      mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    ) {
      return { kind: 'word', badge: 'W', label: 'Document Word' };
    }

    if (
      ext === '.xls' ||
      ext === '.xlsx' ||
      ext === '.xlsm' ||
      ext === '.csv' ||
      ext === '.ods' ||
      mime === 'application/vnd.ms-excel' ||
      mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      mime === 'text/csv'
    ) {
      return { kind: 'excel', badge: 'X', label: 'Feuille Excel' };
    }

    if (
      ext === '.ppt' ||
      ext === '.pptx' ||
      ext === '.odp' ||
      mime === 'application/vnd.ms-powerpoint' ||
      mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    ) {
      return { kind: 'powerpoint', badge: 'P', label: 'Présentation PowerPoint' };
    }

    if (
      ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext) ||
      (mime.startsWith('image/') && mime !== 'image/svg+xml')
    ) {
      return { kind: 'image', badge: 'IMG', label: 'Image' };
    }

    if (['.zip', '.rar', '.7z', '.tar', '.gz'].includes(ext) || mime === 'application/zip') {
      return { kind: 'archive', badge: 'ZIP', label: 'Archive' };
    }

    return { kind: 'file', badge: 'DOC', label: 'Fichier' };
  }

  public formatFileSize(bytes: number): string {
    if (!bytes || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} o`;
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
    return `${(bytes / (1024 * 1024)).toFixed(1).replace('.', ',')} Mo`;
  }
}
