import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { CommonModule, DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  MailAssignmentItemDto,
  MailAssignmentStatus,
  MailAssignmentSummaryDto,
} from '../../../../core/models/mail.model';
import {
  QuoteEventItem,
  QuoteEventType,
  QuoteTimingFilter,
  QuoteTimingItem,
  QuoteTimingKpis,
  QuoteTimingPeriod,
  SalesRepPerformance,
} from '../../../../core/models/quote.model';
import { MailService } from '../../../../core/services/mail.service';
import { QuoteService } from '../../../../core/services/quote.service';
import { AccessControlService } from '../../../../core/services/access-control.service';

export interface CalendarDayCell {
  dayNumber: number;
  dateStr: string; // 'YYYY-MM-DD'
  isCurrentMonth: boolean;
  isToday: boolean;
  hasQuotes: boolean;
  hasOverdue: boolean;
  quotesCount: number;
}

@Component({
  selector: 'app-crm-timing',
  imports: [CommonModule, FormsModule, DatePipe],
  templateUrl: './crm-timing.html',
  styleUrl: './crm-timing.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:click)': 'onDocumentClick($event)',
    '(document:keydown.escape)': 'onEscape()',
    '(window:focus)': 'onWindowFocus()',
  },
})
export class CrmTimingComponent implements OnInit, OnDestroy {
  private readonly quoteService = inject(QuoteService);
  private readonly mailService = inject(MailService, { optional: true });
  private readonly accessControl = inject(AccessControlService);
  private readonly elementRef = inject(ElementRef);

  // État de chargement et données 100% dynamiques de l'API Supabase
  public readonly analytics = this.quoteService.timingAnalytics;
  public readonly isLoading = this.quoteService.isTimingLoading;
  public readonly error = this.quoteService.timingError;

  // Filtres temporels
  public readonly currentPeriod = signal<QuoteTimingPeriod>('month');
  public readonly selectedDate = signal<string | null>(null);
  public readonly selectedDateLabel = signal<string>('7 jours');
  public readonly isCalendarOpen = signal<boolean>(false);

  // Sous-onglets de vue
  public readonly currentSubTab = signal<'quotes' | 'forwarded' | 'reps' | 'analytics'>('quotes');

  // Filtres dans la vue des cotations & mails transférés
  public readonly searchQuery = signal<string>('');
  public readonly selectedRepFilter = signal<string>('all');
  public readonly selectedSlaFilter = signal<string>('all');
  public readonly selectedForwardedStatusFilter = signal<MailAssignmentStatus | 'all'>('all');

  // Suivi des mails transférés Manager -> Commercial (sans cotation auto-créée)
  public readonly forwardedAssignments = computed<MailAssignmentItemDto[]>(
    () => this.mailService?.assignments()?.assignments ?? []
  );
  public readonly forwardedSummary = computed<MailAssignmentSummaryDto>(() => {
    const summary = this.mailService?.assignments()?.summary;
    return (
      summary ?? {
        totalCount: 0,
        unopenedCount: 0,
        openedCount: 0,
        quoteCreatedCount: 0,
      }
    );
  });
  public readonly isForwardedLoading = computed<boolean>(
    () => this.mailService?.isLoadingAssignments() ?? false
  );
  public readonly forwardedError = computed<string | null>(
    () => this.mailService?.assignmentsError() ?? null
  );

  // Modale chronologique de détails
  public readonly activeTimelineQuote = signal<QuoteTimingItem | null>(null);
  public readonly timelineEvents = signal<QuoteEventItem[]>([]);
  public readonly isTimelineEventsLoading = signal<boolean>(false);
  public readonly isRealtimeActive = signal<boolean>(false);

  // Date de référence pour le calendrier (mois courant par défaut)
  public readonly calendarMonth = signal<Date>(new Date());

  // KPIs dynamiques
  public readonly kpis = computed<QuoteTimingKpis>(() => {
    const data = this.analytics();
    if (data?.kpis) return data.kpis;
    return {
      avgDelayFormatted: '—',
      avgDelayMinutes: 0,
      slaComplianceRateFormatted: '0%',
      slaCompliancePercent: 0,
      inProgressCount: 0,
      overdueCount: 0,
      unopenedCount: 0,
      blockedCount: 0,
      totalAmount: 0,
      totalAmountFormatted: '0 XAF',
      conversionRateFormatted: '0%',
      conversionPercent: 0,
    };
  });

  // Liste complète des cotations chargées
  public readonly allQuotes = computed<QuoteTimingItem[]>(() => {
    return this.analytics()?.quotes || [];
  });

  // Liste complète des commerciaux avec stats
  public readonly salesReps = computed<SalesRepPerformance[]>(() => {
    return this.analytics()?.reps || [];
  });

  // Grille dynamique des jours pour le Popover Calendrier
  public readonly calendarDays = computed<CalendarDayCell[]>(() => {
    const monthDate = this.calendarMonth();
    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();

    const firstDayOfMonth = new Date(year, month, 1);
    const lastDayOfMonth = new Date(year, month + 1, 0);

    // Jour de la semaine du premier jour (0 = Dimanche, transformé en 0 = Lundi)
    let startDayOfWeek = firstDayOfMonth.getDay() - 1;
    if (startDayOfWeek < 0) startDayOfWeek = 6;

    const cells: CalendarDayCell[] = [];
    const todayStr = this.formatLocalDateKey(new Date());

    // Map des cotations par date pour les indicateurs (pastilles)
    const quotes = this.allQuotes();
    const quotesByDate = new Map<string, { count: number; hasOverdue: boolean }>();
    for (const q of quotes) {
      const localQuoteDate = q.createdAt ? this.formatLocalDateKey(new Date(q.createdAt)) : q.date;
      const existing = quotesByDate.get(localQuoteDate) || { count: 0, hasOverdue: false };
      existing.count++;
      if (q.isOverdue || q.isSlaBreach) existing.hasOverdue = true;
      quotesByDate.set(localQuoteDate, existing);
    }

    // Jours du mois précédent pour combler la première semaine
    const prevMonthLastDay = new Date(year, month, 0).getDate();
    for (let i = startDayOfWeek - 1; i >= 0; i--) {
      const dayNum = prevMonthLastDay - i;
      const prevDate = new Date(year, month - 1, dayNum);
      const dateStr = this.formatLocalDateKey(prevDate);
      cells.push({
        dayNumber: dayNum,
        dateStr,
        isCurrentMonth: false,
        isToday: dateStr === todayStr,
        hasQuotes: false,
        hasOverdue: false,
        quotesCount: 0,
      });
    }

    // Jours du mois courant
    for (let day = 1; day <= lastDayOfMonth.getDate(); day++) {
      const curDate = new Date(year, month, day);
      const dateStr = this.formatLocalDateKey(curDate);
      const stats = quotesByDate.get(dateStr);
      cells.push({
        dayNumber: day,
        dateStr,
        isCurrentMonth: true,
        isToday: dateStr === todayStr,
        hasQuotes: (stats?.count || 0) > 0,
        hasOverdue: Boolean(stats?.hasOverdue),
        quotesCount: stats?.count || 0,
      });
    }

    // Jours du mois suivant pour compléter à 35 ou 42 cellules
    const remaining = 35 - cells.length;
    if (remaining > 0) {
      for (let day = 1; day <= remaining; day++) {
        const nextDate = new Date(year, month + 1, day);
        const dateStr = this.formatLocalDateKey(nextDate);
        cells.push({
          dayNumber: day,
          dateStr,
          isCurrentMonth: false,
          isToday: dateStr === todayStr,
          hasQuotes: false,
          hasOverdue: false,
          quotesCount: 0,
        });
      }
    }

    return cells;
  });

  // Cotations filtrées dynamiquement en direct
  public readonly filteredQuotes = computed<QuoteTimingItem[]>(() => {
    const quotes = this.allQuotes();
    const search = this.searchQuery().toLowerCase().trim();
    const rep = this.selectedRepFilter();
    const sla = this.selectedSlaFilter();

    return quotes.filter((q) => {
      const matchesSearch =
        !search ||
        q.quoteNumber.toLowerCase().includes(search) ||
        q.clientName.toLowerCase().includes(search) ||
        q.repName.toLowerCase().includes(search);

      const matchesRep = rep === 'all' || q.repId === rep;

      let matchesSla = true;
      if (sla === 'overdue') {
        matchesSla = q.isOverdue || q.isSlaBreach;
      } else if (sla === 'compliant') {
        matchesSla = !q.isSlaBreach;
      } else if (sla === 'unopened') {
        matchesSla = Boolean(q.isUnopened);
      } else if (sla === 'blocked') {
        matchesSla = Boolean(q.isBlocked);
      }

      return matchesSearch && matchesRep && matchesSla;
    });
  });

  // Mails transférés filtrés dynamiquement
  public readonly filteredForwardedAssignments = computed<MailAssignmentItemDto[]>(() => {
    const items = this.forwardedAssignments();
    const search = this.searchQuery().toLowerCase().trim();
    const rep = this.selectedRepFilter();
    const status = this.selectedForwardedStatusFilter();

    return items.filter((item) => {
      const matchesSearch =
        !search ||
        item.subject.toLowerCase().includes(search) ||
        item.clientEmail.toLowerCase().includes(search) ||
        (item.clientName || '').toLowerCase().includes(search) ||
        item.repName.toLowerCase().includes(search) ||
        (item.quoteNumber || '').toLowerCase().includes(search);

      const matchesRep = rep === 'all' || item.assignedTo === rep;
      const matchesStatus = status === 'all' || item.status === status;
      return matchesSearch && matchesRep && matchesStatus;
    });
  });

  public ngOnInit(): void {
    void this.loadData();
    if (typeof this.quoteService.subscribeToTimingRealtime === 'function') {
      this.quoteService.subscribeToTimingRealtime(() => {
        void this.loadData();
        const active = this.activeTimelineQuote();
        if (active) {
          void this.loadQuoteTimelineEvents(active.id);
        }
      });
      this.isRealtimeActive.set(true);
    }
  }

  public ngOnDestroy(): void {
    if (typeof this.quoteService.unsubscribeFromTimingRealtime === 'function') {
      this.quoteService.unsubscribeFromTimingRealtime();
    }
    this.isRealtimeActive.set(false);
  }

  public async loadData(): Promise<void> {
    const repId = this.selectedRepFilter() !== 'all' ? this.selectedRepFilter() : undefined;
    const filter: Partial<QuoteTimingFilter> = {
      period: this.currentPeriod(),
      date: this.selectedDate(),
      repId,
    };
    await Promise.all([
      this.quoteService.loadTimingAnalytics(filter),
      this.loadForwardedAssignments(),
    ]);
  }

  public async loadForwardedAssignments(): Promise<void> {
    if (!this.mailService || typeof this.mailService.listMailAssignments !== 'function') {
      return;
    }
    const repId = this.selectedRepFilter() !== 'all' ? this.selectedRepFilter() : undefined;
    await this.mailService.listMailAssignments({
      period: this.currentPeriod(),
      date: this.selectedDate(),
      repId,
    });
  }

  // --- Gestion du sélecteur temporel et du calendrier ---

  public toggleCalendarPopover(event?: Event): void {
    if (event) event.stopPropagation();
    this.isCalendarOpen.update((open) => !open);
  }

  public closeCalendarPopover(): void {
    this.isCalendarOpen.set(false);
  }

  public selectDate(dateStr: string, label?: string): void {
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
    const localDate = parts
      ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))
      : new Date(dateStr);
    const computedLabel =
      label ||
      `${localDate.getDate()} ${localDate.toLocaleDateString('fr-FR', { month: 'short' })}`;
    this.selectedDate.set(dateStr);
    this.selectedDateLabel.set(computedLabel);
    this.currentPeriod.set('day');
    this.closeCalendarPopover();
    void this.loadData();
  }

  public formatLocalDateKey(date: Date): string {
    if (Number.isNaN(date.getTime())) return '';
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  /**
   * Formate un timestamp ISO UTC dans le fuseau horaire local du navigateur
   * (aucun fuseau codé en dur). Utilise `fallback` si l'ISO est absent.
   */
  public formatLocalDateTime(
    isoValue: string | null | undefined,
    fallback = '—'
  ): string {
    if (!isoValue) return fallback;
    const d = new Date(isoValue);
    if (Number.isNaN(d.getTime())) return fallback;
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} à ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * Retourne la date/heure réelle de la 1re ouverture par le commercial :
   * la plus ancienne entre l'ouverture du mail (outlookReadAt) et l'ouverture plateforme (firstOpenedAt).
   */
  public getEffectiveOpenedAt(quote: QuoteTimingItem): string | null {
    const candidates = [quote.outlookReadAt, quote.firstOpenedAt]
      .filter((v): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return candidates[0] ?? null;
  }

  public selectPeriod(period: QuoteTimingPeriod): void {
    this.selectedDate.set(null);
    this.currentPeriod.set(period);
    if (period !== '7d') {
      this.selectedDateLabel.set('7 jours');
    }
    this.closeCalendarPopover();
    void this.loadData();
  }

  public selectLast7Days(): void {
    this.selectedDate.set(null);
    this.selectedDateLabel.set('7 jours');
    this.currentPeriod.set('7d');
    this.closeCalendarPopover();
    void this.loadData();
  }

  public prevCalendarMonth(event?: Event): void {
    if (event) event.stopPropagation();
    const cur = this.calendarMonth();
    this.calendarMonth.set(new Date(cur.getFullYear(), cur.getMonth() - 1, 1));
  }

  public nextCalendarMonth(event?: Event): void {
    if (event) event.stopPropagation();
    const cur = this.calendarMonth();
    this.calendarMonth.set(new Date(cur.getFullYear(), cur.getMonth() + 1, 1));
  }

  // --- Gestion des sous-onglets et filtres ---

  public switchSubTab(tab: 'quotes' | 'forwarded' | 'reps' | 'analytics'): void {
    this.currentSubTab.set(tab);
    if (tab === 'forwarded') {
      void this.loadForwardedAssignments();
    }
  }

  public onWindowFocus(): void {
    if (this.currentSubTab() === 'forwarded' && !this.isForwardedLoading()) {
      void this.loadForwardedAssignments();
    }
  }

  public filterBySla(status: 'all' | 'overdue' | 'compliant' | 'unopened' | 'blocked'): void {
    this.selectedSlaFilter.set(status);
    this.currentSubTab.set('quotes');
  }

  public resetFilters(): void {
    this.searchQuery.set('');
    this.selectedRepFilter.set('all');
    this.selectedSlaFilter.set('all');
    this.selectedForwardedStatusFilter.set('all');
    this.selectedDate.set(null);
    this.selectedDateLabel.set('7 jours');
    this.currentPeriod.set('month');
    void this.loadData();
  }

  // --- Modale chronologique des étapes ---

  public openTimelineModal(quote: QuoteTimingItem): void {
    this.activeTimelineQuote.set(quote);
    void this.loadQuoteTimelineEvents(quote.id);
  }

  public closeTimelineModal(): void {
    this.activeTimelineQuote.set(null);
    this.timelineEvents.set([]);
  }

  private async loadQuoteTimelineEvents(quoteId: string): Promise<void> {
    if (typeof this.quoteService.loadQuoteEvents !== 'function') return;
    this.isTimelineEventsLoading.set(true);
    try {
      const result = await this.quoteService.loadQuoteEvents(quoteId);
      if (this.activeTimelineQuote()?.id !== quoteId) return;
      this.timelineEvents.set(result.success && result.data ? result.data : []);
    } finally {
      this.isTimelineEventsLoading.set(false);
    }
  }

  public eventLabel(eventType: QuoteEventType): string {
    const labels: Record<QuoteEventType, string> = {
      created: 'Cotation créée',
      email_received: 'Demande reçue par mail (Outlook)',
      assigned: 'Attribuée à un commercial',
      email_seen_in_outlook: 'Mail ouvert dans Outlook',
      opened_by_rep: 'Ouverte par le commercial (plateforme)',
      status_changed: 'Statut mis à jour',
      blocked: 'Blocage signalé',
      unblocked: 'Blocage levé',
      sent_to_client: 'Envoyée au client',
      negotiation_started: 'Entrée en négociation',
      client_replied: 'Réponse client enregistrée',
    };
    return labels[eventType] || eventType;
  }

  public eventMetadataSummary(event: QuoteEventItem): string {
    const meta = event.metadata || {};
    if (event.eventType === 'blocked') {
      const cat = typeof meta['categoryLabel'] === 'string' ? meta['categoryLabel'] : '';
      const reason = typeof meta['reason'] === 'string' ? meta['reason'] : '';
      return [cat, reason].filter(Boolean).join(' — ');
    }
    if (event.eventType === 'unblocked' && typeof meta['note'] === 'string') {
      return meta['note'];
    }
    if (event.eventType === 'status_changed' || event.eventType === 'client_replied') {
      const to = typeof meta['to'] === 'string' ? meta['to'] : '';
      return to ? `Nouveau statut : ${to}` : '';
    }
    return '';
  }

  // --- Gestion des clics extérieurs ---

  public onDocumentClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (this.isCalendarOpen() && !this.elementRef.nativeElement.querySelector('#calendar-popover')?.contains(target)) {
      if (!target.closest('#period-btn-7d')) {
        this.closeCalendarPopover();
      }
    }
  }

  public onEscape(): void {
    this.closeCalendarPopover();
    this.closeTimelineModal();
  }
}

