-- ============================================================================
-- Migration : Horodatages exacts & immuables du suivi des cotations + Négociation
-- 1. Nouvelle table public.mail_read_receipts (horodatages techniques uniquement,
--    zéro contenu mail, RLS service_role uniquement) pour mémoriser la 1re
--    ouverture et la réception des mails directs dans la boîte du commercial.
-- 2. Colonne public.sales_quotes.negotiation_started_at (horodatage fixe du
--    début des négociations dans le CRM).
-- 3. Trigger set_sales_quote_assigned_at() corrigé : conserve NEW.assigned_at
--    fourni à l'INSERT (borné <= now()) au lieu de l'écraser par now().
-- 4. Trigger sync_opportunity_stage_to_sales_quote() enrichi : renseigne
--    negotiation_started_at et journalise 'negotiation_started' lors du passage
--    en étape 'negotiation'.
-- 5. Rattrapage relationnel générique (aucun ID codé en dur).
-- ============================================================================

-- 1. Table mail_read_receipts (horodatages de réception & 1re ouverture par boîte)
CREATE TABLE IF NOT EXISTS public.mail_read_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.mail_inbox_accounts(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  internet_message_id text,
  folder text NOT NULL DEFAULT 'INBOX',
  imap_uid bigint NOT NULL,
  received_at timestamptz,
  first_opened_at timestamptz NOT NULL DEFAULT now(),
  opened_channel text NOT NULL DEFAULT 'webmail'
    CHECK (opened_channel IN ('webmail', 'imap_seen')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT mail_read_receipts_account_folder_uid_key UNIQUE (account_id, folder, imap_uid)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_read_receipts_account_msgid
  ON public.mail_read_receipts (account_id, internet_message_id)
  WHERE internet_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_mail_read_receipts_user_opened
  ON public.mail_read_receipts (user_id, first_opened_at DESC);

ALTER TABLE public.mail_read_receipts ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE public.mail_read_receipts FROM PUBLIC, anon, authenticated;
GRANT ALL PRIVILEGES ON TABLE public.mail_read_receipts TO service_role;

DROP POLICY IF EXISTS mail_read_receipts_service_role_all ON public.mail_read_receipts;
CREATE POLICY mail_read_receipts_service_role_all
  ON public.mail_read_receipts
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- 2. Colonne negotiation_started_at sur sales_quotes
ALTER TABLE public.sales_quotes
  ADD COLUMN IF NOT EXISTS negotiation_started_at timestamptz;

-- 3. Extension du CHECK event_type sur sales_quote_events pour inclure 'negotiation_started'
DO $$
DECLARE
  v_conname text;
BEGIN
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = 'sales_quote_events'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%event_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.sales_quote_events DROP CONSTRAINT %I', v_conname);
  END LOOP;
END;
$$;

ALTER TABLE public.sales_quote_events
  ADD CONSTRAINT sales_quote_events_event_type_check CHECK (
    event_type IN (
      'created',
      'email_received',
      'assigned',
      'email_seen_in_outlook',
      'opened_by_rep',
      'status_changed',
      'blocked',
      'unblocked',
      'sent_to_client',
      'negotiation_started',
      'client_replied'
    )
  );

-- 4. Trigger assigned_at : conserve une date d'attribution explicite à l'INSERT (bornée <= now())
--    et la garde strictement fixe tant que assigned_to ne change pas.
CREATE OR REPLACE FUNCTION public.set_sales_quote_assigned_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.assigned_to IS NOT NULL THEN
      NEW.assigned_at := COALESCE(LEAST(NEW.assigned_at, now()), now());
    ELSE
      NEW.assigned_at := NULL;
    END IF;
  ELSIF NEW.assigned_to IS DISTINCT FROM OLD.assigned_to THEN
    IF NEW.assigned_to IS NOT NULL THEN
      NEW.assigned_at := COALESCE(LEAST(NEW.assigned_at, now()), now());
    ELSE
      NEW.assigned_at := NULL;
    END IF;
  ELSIF OLD.assigned_at IS NULL AND NEW.assigned_to IS NOT NULL THEN
    NEW.assigned_at := COALESCE(LEAST(NEW.assigned_at, now()), now());
  ELSE
    NEW.assigned_at := OLD.assigned_at;
  END IF;
  RETURN NEW;
END;
$function$;

-- 5. Trigger CRM -> sales_quotes : horodate le début des négociations (fixe dès la 1re entrée)
CREATE OR REPLACE FUNCTION public.sync_opportunity_stage_to_sales_quote()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path = ''
AS $function$
DECLARE
  v_quote_id uuid;
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.stage IS NOT DISTINCT FROM NEW.stage THEN
    RETURN NEW;
  END IF;

  -- 1. Étape Préparation cotation : statut draft (autorise la rétrogradation depuis sent)
  IF NEW.stage = 'quote_preparation' THEN
    UPDATE public.sales_quotes
    SET status = 'draft'
    WHERE opportunity_id = NEW.id
      AND status IN ('draft', 'sent');

  -- 2. Étape Cotation envoyée : statut sent + horodatage d'envoi
  ELSIF NEW.stage = 'quote_sent' THEN
    UPDATE public.sales_quotes
    SET status = 'sent',
        sent_at = COALESCE(sent_at, now())
    WHERE opportunity_id = NEW.id
      AND status NOT IN ('sent', 'accepted');

  -- 3. Étape Négociation : passe en sent si brouillon + fige negotiation_started_at
  ELSIF NEW.stage = 'negotiation' THEN
    FOR v_quote_id IN
      UPDATE public.sales_quotes
      SET status = CASE WHEN status = 'draft' THEN 'sent' ELSE status END,
          sent_at = COALESCE(sent_at, now()),
          negotiation_started_at = COALESCE(negotiation_started_at, now())
      WHERE opportunity_id = NEW.id
        AND status IN ('draft', 'sent')
        AND negotiation_started_at IS NULL
      RETURNING id
    LOOP
      INSERT INTO public.sales_quote_events (quote_id, event_type, actor_user_id, metadata)
      VALUES (
        v_quote_id,
        'negotiation_started',
        NEW.assigned_to,
        jsonb_build_object('source', 'crm_stage_negotiation', 'opportunityId', NEW.id)
      );
    END LOOP;

  -- 4. Étape Gagné : statut accepted + horodatage de réponse client
  ELSIF NEW.stage = 'won' THEN
    UPDATE public.sales_quotes
    SET status = 'accepted',
        responded_at = COALESCE(responded_at, now())
    WHERE opportunity_id = NEW.id
      AND status <> 'accepted';

  -- 5. Étape Perdu : statut rejected + horodatage de réponse
  ELSIF NEW.stage = 'lost' THEN
    UPDATE public.sales_quotes
    SET status = 'rejected',
        responded_at = COALESCE(responded_at, now())
    WHERE opportunity_id = NEW.id
      AND status NOT IN ('accepted', 'rejected');
  END IF;

  RETURN NEW;
END;
$function$;

-- 6. Rattrapage relationnel générique (zéro ID en dur) :
--    Recale assigned_at sur la vraie date d'attribution manager (mail_assignments.forwarded_at)
--    et outlook_read_at sur la vraie 1re ouverture (mail_assignments.opened_at).
ALTER TABLE public.sales_quotes DISABLE TRIGGER trg_sales_quotes_set_assigned_at;

UPDATE public.sales_quotes q
SET assigned_at = ma.forwarded_at,
    outlook_read_at = CASE
      WHEN ma.opened_at IS NOT NULL AND (q.outlook_read_at IS NULL OR ma.opened_at < q.outlook_read_at)
        THEN ma.opened_at
      ELSE q.outlook_read_at
    END
FROM public.mail_assignments ma
WHERE ma.quote_id = q.id
  AND ma.forwarded_at IS NOT NULL
  AND (
    q.assigned_at IS NULL
    OR ma.forwarded_at < q.assigned_at
    OR (ma.opened_at IS NOT NULL AND (q.outlook_read_at IS NULL OR ma.opened_at < q.outlook_read_at))
  );

ALTER TABLE public.sales_quotes ENABLE TRIGGER trg_sales_quotes_set_assigned_at;

UPDATE public.sales_quotes q
SET negotiation_started_at = o.updated_at
FROM public.sales_opportunities o
WHERE q.opportunity_id = o.id
  AND o.stage = 'negotiation'
  AND q.negotiation_started_at IS NULL;
