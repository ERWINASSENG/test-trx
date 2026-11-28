import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import {
  buildForwardedAssignTextBody,
  findExistingClientByEmail,
  isInternalCompanyEmail,
  markMailAssignmentOpenedByMessageId,
  validateForwardAssignPayload,
} from './mail-assignments.handlers';
import { alertManagersOnMissingContacts } from './mail-sync';

const VALID_COMMERCIAL_ID = '11111111-2222-4333-8444-555555555555';

describe('mail-assignments.handlers', () => {
  it('valide un payload de transfert suivi valide et normalise clientEmail', () => {
    const res = validateForwardAssignPayload({
      assignedTo: VALID_COMMERCIAL_ID,
      clientEmail: '  Client@Exemple.CM ',
      clientName: '  Société Exemple  ',
      note: 'Merci de traiter avant 16h.',
    });

    expect(res.valid).toBe(true);
    if (res.valid) {
      expect(res.data.assignedTo).toBe(VALID_COMMERCIAL_ID);
      expect(res.data.clientEmail).toBe('client@exemple.cm');
      expect(res.data.clientName).toBe('Société Exemple');
      expect(res.data.note).toBe('Merci de traiter avant 16h.');
    }
  });

  it('rejette un assignedTo non UUID, un clientEmail avec CRLF et une note trop longue', () => {
    expect(validateForwardAssignPayload({ assignedTo: 'not-a-uuid' }).valid).toBe(false);
    expect(
      validateForwardAssignPayload({
        assignedTo: VALID_COMMERCIAL_ID,
        clientEmail: 'client@exemple.cm\r\nBcc: evil@attacker.com',
      }).valid
    ).toBe(false);
    expect(
      validateForwardAssignPayload({
        assignedTo: VALID_COMMERCIAL_ID,
        note: 'x'.repeat(1001),
      }).valid
    ).toBe(false);
    expect(
      validateForwardAssignPayload({
        assignedTo: VALID_COMMERCIAL_ID,
        note: 'Texte\0injecté',
      }).valid
    ).toBe(false);
  });

  it('construit un corps transféré en texte simple avec consigne et client d’origine', () => {
    const body = buildForwardedAssignTextBody({
      note: 'Prioritaire pour Douala',
      clientEmail: 'achats@client.cm',
      clientName: 'Client SA',
      originalDate: '2026-11-28T09:15:00.000Z',
      originalSubject: 'Demande de cotation 2x40HC',
      originalTextBody: 'Bonjour, merci de nous transmettre votre tarif.',
    });

    expect(body).toContain('Prioritaire pour Douala');
    expect(body).toContain('Client : Client SA <achats@client.cm>');
    expect(body).toContain('Objet : Demande de cotation 2x40HC');
    expect(body).toContain('Bonjour, merci de nous transmettre votre tarif.');
  });

  it('marque ouvert un transfert uniquement pour le commercial assigné (anti-falsification)', async () => {
    const maybeSingle = vi.fn().mockResolvedValue({ data: { id: 'assign-1' }, error: null });
    const select = vi.fn().mockReturnValue({ maybeSingle });
    const eqStatus = vi.fn().mockReturnValue({ select });
    const isOpenedNull = vi.fn().mockReturnValue({ eq: eqStatus });
    const eqMsgId = vi.fn().mockReturnValue({ is: isOpenedNull });
    const eqAssignedTo = vi.fn().mockReturnValue({ eq: eqMsgId });
    const update = vi.fn().mockReturnValue({ eq: eqAssignedTo });
    const from = vi.fn().mockReturnValue({ update });
    const mockClient = { from } as unknown as SupabaseClient;

    const result = await markMailAssignmentOpenedByMessageId(mockClient, {
      assignedTo: VALID_COMMERCIAL_ID,
      messageId: '<fwd-123@transimex-cm.com>',
      channel: 'webmail',
      imapUid: 42,
    });

    expect(result).toEqual({ updated: true, assignmentId: 'assign-1' });
    expect(from).toHaveBeenCalledWith('mail_assignments');
    expect(eqAssignedTo).toHaveBeenCalledWith('assigned_to', VALID_COMMERCIAL_ID);
    expect(eqMsgId).toHaveBeenCalledWith('forwarded_message_id', '<fwd-123@transimex-cm.com>');
    expect(isOpenedNull).toHaveBeenCalledWith('opened_at', null);

    // Refuse sans interroger la DB si UUID invalide
    const invalidResult = await markMailAssignmentOpenedByMessageId(mockClient, {
      assignedTo: 'invalid-id',
      messageId: '<fwd-123@transimex-cm.com>',
      channel: 'webmail',
    });
    expect(invalidResult).toEqual({ updated: false });
  });

  it('identifie correctement une adresse interne active et neutralise % et _', async () => {
    const profileLimit = vi.fn().mockResolvedValue({
      data: [{ email: 'manager@transimex-cm.com' }],
      error: null,
    });
    const profileIlike = vi.fn().mockReturnValue({ limit: profileLimit });
    const profileEq = vi.fn().mockReturnValue({ ilike: profileIlike });
    const profileSelect = vi.fn().mockReturnValue({ eq: profileEq });

    const mailboxLimit = vi.fn().mockResolvedValue({ data: [], error: null });
    const mailboxIlike = vi.fn().mockReturnValue({ limit: mailboxLimit });
    const mailboxEq = vi.fn().mockReturnValue({ ilike: mailboxIlike });
    const mailboxSelect = vi.fn().mockReturnValue({ eq: mailboxEq });

    const from = vi.fn((table: string) =>
      table === 'profiles' ? { select: profileSelect } : { select: mailboxSelect }
    );
    const mockClient = { from } as unknown as SupabaseClient;

    expect(await isInternalCompanyEmail(mockClient, 'Manager@Transimex-cm.com')).toBe(true);
    expect(await isInternalCompanyEmail(mockClient, 'client@externe.com')).toBe(false);
  });

  it('rattache strictement par email exact (prospect_contacts / prospects) sans jamais créer de contact', async () => {
    const contactLimit = vi.fn().mockResolvedValue({
      data: [{ id: 'contact-1', prospect_id: 'prospect-1', email: 'Alice@Client.CM' }],
      error: null,
    });
    const contactOrder = vi.fn().mockReturnValue({ limit: contactLimit });
    const contactIlike = vi.fn().mockReturnValue({ order: contactOrder });
    const contactSelect = vi.fn().mockReturnValue({ ilike: contactIlike });

    const prospectLimit = vi.fn().mockResolvedValue({
      data: [{ id: 'prospect-2', email: 'achats@societe.cm' }],
      error: null,
    });
    const prospectOrder = vi.fn().mockReturnValue({ limit: prospectLimit });
    const prospectIlike = vi.fn().mockReturnValue({ order: prospectOrder });
    const prospectSelect = vi.fn().mockReturnValue({ ilike: prospectIlike });

    const from = vi.fn((table: string) =>
      table === 'prospect_contacts' ? { select: contactSelect } : { select: prospectSelect }
    );
    const mockClient = { from } as unknown as SupabaseClient;

    // 1. Correspondance exacte sur prospect_contacts
    expect(await findExistingClientByEmail(mockClient, 'alice@client.cm')).toEqual({
      prospectId: 'prospect-1',
      contactId: 'contact-1',
    });

    // 2. Correspondance exacte sur prospects (quand non trouvé dans prospect_contacts)
    expect(await findExistingClientByEmail(mockClient, 'ACHATS@SOCIETE.CM')).toEqual({
      prospectId: 'prospect-2',
      contactId: null,
    });

    // 3. Inconnu -> null (zéro création)
    expect(await findExistingClientByEmail(mockClient, 'inconnu@autre.cm')).toBeNull();
  });

  it('alerte le manager par notification dédupliquée si un mail ouvert depuis >2h n’a toujours pas de contact créé', async () => {
    const assignLimit = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'assign-99',
          manager_user_id: 'mgr-1',
          assigned_to: VALID_COMMERCIAL_ID,
          client_email: 'nouveau@client.cm',
          client_name: 'Nouveau Client',
          subject: 'Demande urgente Douala',
          opened_at: '2026-11-28T08:00:00.000Z',
        },
      ],
      error: null,
    });
    const assignOrder = vi.fn().mockReturnValue({ limit: assignLimit });
    const assignIs = vi.fn().mockReturnValue({ order: assignOrder });
    const assignLte = vi.fn().mockReturnValue({ is: assignIs });
    const assignNot = vi.fn().mockReturnValue({ lte: assignLte });
    const assignSelect = vi.fn().mockReturnValue({ not: assignNot });

    const profilesIn = vi.fn().mockResolvedValue({
      data: [{ id: VALID_COMMERCIAL_ID, first_name: 'Jean', last_name: 'Dupont', email: 'jean@trx.cm' }],
      error: null,
    });
    const profilesSelect = vi.fn().mockReturnValue({ in: profilesIn });

    const emptyLimit = vi.fn().mockResolvedValue({ data: [], error: null });
    const emptyIlike = vi.fn().mockReturnValue({ limit: emptyLimit });
    const emptySelect = vi.fn().mockReturnValue({ ilike: emptyIlike });

    const notifUpsert = vi.fn().mockResolvedValue({ error: null });

    const from = vi.fn((table: string) => {
      if (table === 'mail_assignments') return { select: assignSelect };
      if (table === 'profiles') return { select: profilesSelect };
      if (table === 'prospects' || table === 'prospect_contacts') return { select: emptySelect };
      if (table === 'app_notifications') return { upsert: notifUpsert };
      return { select: emptySelect };
    });
    const mockClient = { from } as unknown as SupabaseClient;

    const alerted = await alertManagersOnMissingContacts(mockClient);
    expect(alerted).toBe(1);
    expect(notifUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient_id: 'mgr-1',
        actor_id: VALID_COMMERCIAL_ID,
        notification_type: 'reminder',
        dedupe_key: 'mail-assignment-missing-contact:assign-99',
        href: '/dashboard/crm',
      }),
      { onConflict: 'recipient_id,dedupe_key', ignoreDuplicates: true }
    );
  });
});
