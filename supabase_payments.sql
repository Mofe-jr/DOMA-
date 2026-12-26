-- ============================================================================
-- DOMA.ng - Payments through the platform (bank transfer)
--
-- Run in the Supabase SQL Editor AFTER supabase_schema.sql. Safe to run again.
--
-- Every payment goes to DOMA's account (Ademola Joshua, Zenith Bank,
-- 2466950288; shown on payment.html, set in config.js), never to an agent:
--   - Inspection: a flat ₦5,000 fee to view a home.
--   - Rent: the agent's rent plus DOMA's 3% fee. DOMA holds the rent until the
--     renter confirms they have moved in, then pays the agent (or refunds).
--   - Agent verification (₦5,000) and a featured listing (₦10,000).
-- Amounts are always worked out here, from the listing, never by the browser.
-- An admin confirms each transfer against the bank account in admin.html.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. PRICES (one place to change them)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.doma_payment_price(p_kind TEXT, p_rent NUMERIC DEFAULT 0)
RETURNS TABLE (base_amount NUMERIC, platform_fee NUMERIC, total_amount NUMERIC)
LANGUAGE sql IMMUTABLE
AS $$
    SELECT
        CASE WHEN p_kind = 'rent' THEN round(p_rent) ELSE 0 END,
        CASE p_kind
            WHEN 'inspection' THEN 5000
            WHEN 'rent' THEN round(p_rent * 0.03)
            WHEN 'verification' THEN 5000
            WHEN 'featured' THEN 10000
        END,
        CASE p_kind
            WHEN 'inspection' THEN 5000
            WHEN 'rent' THEN round(p_rent) + round(p_rent * 0.03)
            WHEN 'verification' THEN 5000
            WHEN 'featured' THEN 10000
        END;
$$;

-- ----------------------------------------------------------------------------
-- 2. PAYMENTS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reference TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('inspection', 'rent', 'verification', 'featured')),
    -- The listing, copied in so the record stays readable if the listing goes.
    listing_id TEXT REFERENCES public.listings(id) ON DELETE SET NULL,
    listing_title TEXT,
    listing_area TEXT,
    listing_state TEXT,
    listing_period TEXT,
    agent_name TEXT,
    agent_phone TEXT,
    -- Who pays
    payer_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    payer_name TEXT NOT NULL DEFAULT '',
    payer_email TEXT,
    payer_phone TEXT,
    -- Money: base_amount goes to the agent (rent only); platform_fee is DOMA's.
    base_amount NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (base_amount >= 0),
    platform_fee NUMERIC(14, 2) NOT NULL DEFAULT 0 CHECK (platform_fee >= 0),
    total_amount NUMERIC(14, 2) NOT NULL CHECK (total_amount > 0),
    -- awaiting_transfer -> submitted -> confirmed -> (rent) released | refunded
    --                                 \-> rejected        (any time before) cancelled
    status TEXT NOT NULL DEFAULT 'awaiting_transfer'
        CHECK (status IN ('awaiting_transfer', 'submitted', 'confirmed', 'released', 'refunded', 'rejected', 'cancelled')),
    -- Inspection details
    preferred_date DATE,
    preferred_time TEXT CHECK (preferred_time IS NULL OR char_length(preferred_time) <= 40),
    note TEXT CHECK (note IS NULL OR char_length(note) <= 500),
    -- What the payer says they sent
    transfer_name TEXT CHECK (transfer_name IS NULL OR char_length(transfer_name) <= 120),
    transfer_bank TEXT CHECK (transfer_bank IS NULL OR char_length(transfer_bank) <= 80),
    transfer_amount NUMERIC(14, 2),
    proof_path TEXT CHECK (proof_path IS NULL OR char_length(proof_path) <= 300),
    -- Rent: the renter says they moved in (asks DOMA to pay the agent), or reports a problem
    renter_confirmed_at TIMESTAMPTZ,
    dispute_note TEXT CHECK (dispute_note IS NULL OR char_length(dispute_note) <= 1000),
    disputed_at TIMESTAMPTZ,
    admin_note TEXT CHECK (admin_note IS NULL OR char_length(admin_note) <= 1000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    submitted_at TIMESTAMPTZ,
    confirmed_at TIMESTAMPTZ,
    settled_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS payments_payer_idx ON public.payments (payer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS payments_status_idx ON public.payments (status, created_at DESC);

ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payments FROM anon, authenticated;
GRANT SELECT ON TABLE public.payments TO authenticated;

-- You see your own payments; admins see all. Changes only go through the functions below.
DROP POLICY IF EXISTS "Payments: payer or admin read" ON public.payments;
CREATE POLICY "Payments: payer or admin read" ON public.payments
    FOR SELECT USING (payer_id = auth.uid() OR public.is_admin());

CREATE OR REPLACE FUNCTION public.payments_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public
AS $$
BEGIN
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.payments_touch_updated_at() FROM public;
DROP TRIGGER IF EXISTS payments_touch ON public.payments;
CREATE TRIGGER payments_touch BEFORE UPDATE ON public.payments
    FOR EACH ROW EXECUTE FUNCTION public.payments_touch_updated_at();

-- ----------------------------------------------------------------------------
-- 3. FUNCTIONS FOR PAYERS
-- ----------------------------------------------------------------------------

-- Starts a payment (or returns the one already waiting for the same thing).
CREATE OR REPLACE FUNCTION public.create_payment(
    p_kind TEXT,
    p_listing_id TEXT DEFAULT NULL,
    p_phone TEXT DEFAULT NULL,
    p_preferred_date DATE DEFAULT NULL,
    p_preferred_time TEXT DEFAULT NULL,
    p_note TEXT DEFAULT NULL
)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_profile public.profiles%ROWTYPE;
    l public.listings%ROWTYPE;
    v_listing_agent_user UUID;
    v_price RECORD;
    v_existing public.payments%ROWTYPE;
    v_reference TEXT;
    v_prefix TEXT;
    v_row public.payments%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Please sign in to pay.';
    END IF;
    IF p_kind NOT IN ('inspection', 'rent', 'verification', 'featured') THEN
        RAISE EXCEPTION 'Unknown payment type.';
    END IF;
    SELECT * INTO v_profile FROM public.profiles WHERE id = v_uid;

    IF p_kind IN ('inspection', 'rent', 'featured') THEN
        SELECT * INTO l FROM public.listings WHERE id = p_listing_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'This listing was not found.';
        END IF;
        SELECT a.user_id INTO v_listing_agent_user FROM public.agents a WHERE a.id = l.agent_id;
        IF p_kind IN ('inspection', 'rent') THEN
            IF NOT l.is_active THEN
                RAISE EXCEPTION 'This listing is no longer available.';
            END IF;
            IF v_listing_agent_user = v_uid THEN
                RAISE EXCEPTION 'This is your own listing.';
            END IF;
        ELSE
            IF v_listing_agent_user IS DISTINCT FROM v_uid THEN
                RAISE EXCEPTION 'You can only feature your own listings.';
            END IF;
        END IF;
    ELSIF p_kind = 'verification' AND COALESCE(v_profile.role, '') <> 'agent' THEN
        RAISE EXCEPTION 'Only agent accounts pay the verification fee.';
    END IF;

    IF p_preferred_date IS NOT NULL AND p_preferred_date < CURRENT_DATE THEN
        RAISE EXCEPTION 'Please choose a date from today onwards.';
    END IF;

    -- One open payment per person and thing: reopening the page shows the same one.
    SELECT * INTO v_existing FROM public.payments
    WHERE payer_id = v_uid AND kind = p_kind AND status = 'awaiting_transfer'
      AND listing_id IS NOT DISTINCT FROM (CASE WHEN p_kind = 'verification' THEN NULL ELSE l.id END)
    ORDER BY created_at DESC LIMIT 1;
    IF FOUND THEN
        UPDATE public.payments SET
            payer_phone = COALESCE(NULLIF(btrim(p_phone), ''), payer_phone),
            preferred_date = COALESCE(p_preferred_date, preferred_date),
            preferred_time = COALESCE(NULLIF(btrim(p_preferred_time), ''), preferred_time),
            note = COALESCE(NULLIF(btrim(p_note), ''), note)
        WHERE id = v_existing.id
        RETURNING * INTO v_row;
        RETURN v_row;
    END IF;

    SELECT * INTO v_price FROM public.doma_payment_price(p_kind, COALESCE(l.price, 0));
    v_prefix := CASE p_kind WHEN 'inspection' THEN 'INS' WHEN 'rent' THEN 'RNT' WHEN 'verification' THEN 'VER' ELSE 'FEA' END;
    LOOP
        -- gen_random_uuid() is built in; pgcrypto's functions live in Supabase's
        -- "extensions" schema, which this function's search_path leaves out.
        v_reference := 'DOMA-' || v_prefix || '-' || upper(substr(replace(gen_random_uuid()::TEXT, '-', ''), 1, 6));
        EXIT WHEN NOT EXISTS (SELECT 1 FROM public.payments WHERE reference = v_reference);
    END LOOP;

    INSERT INTO public.payments (
        reference, kind, listing_id, listing_title, listing_area, listing_state, listing_period, agent_name, agent_phone,
        payer_id, payer_name, payer_email, payer_phone,
        base_amount, platform_fee, total_amount,
        preferred_date, preferred_time, note
    ) VALUES (
        v_reference, p_kind,
        CASE WHEN p_kind = 'verification' THEN NULL ELSE l.id END,
        l.title, l.area, l.state, l.period, l.agent_name, l.agent_phone,
        v_uid, COALESCE(NULLIF(btrim(v_profile.full_name), ''), split_part(v_profile.email, '@', 1), ''), v_profile.email,
        left(COALESCE(NULLIF(btrim(p_phone), ''), v_profile.phone), 32),
        v_price.base_amount, v_price.platform_fee, v_price.total_amount,
        p_preferred_date, left(NULLIF(btrim(p_preferred_time), ''), 40), left(NULLIF(btrim(p_note), ''), 500)
    )
    RETURNING * INTO v_row;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.create_payment(TEXT, TEXT, TEXT, DATE, TEXT, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.create_payment(TEXT, TEXT, TEXT, DATE, TEXT, TEXT) TO authenticated;

-- "I have sent the money": the details of the transfer, and the receipt if any.
CREATE OR REPLACE FUNCTION public.submit_payment(
    p_payment_id UUID,
    p_transfer_name TEXT,
    p_transfer_bank TEXT,
    p_transfer_amount NUMERIC,
    p_proof_path TEXT DEFAULT NULL
)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_row public.payments%ROWTYPE;
BEGIN
    IF char_length(btrim(COALESCE(p_transfer_name, ''))) < 2 THEN
        RAISE EXCEPTION 'Please give the name on the account you paid from.';
    END IF;
    IF p_transfer_amount IS NULL OR p_transfer_amount <= 0 THEN
        RAISE EXCEPTION 'Please enter the amount you sent.';
    END IF;
    -- A receipt can only come from the payer's own private folder.
    IF p_proof_path IS NOT NULL AND split_part(p_proof_path, '/', 1) <> auth.uid()::TEXT THEN
        RAISE EXCEPTION 'That receipt cannot be used.';
    END IF;
    UPDATE public.payments SET
        status = 'submitted',
        transfer_name = left(btrim(p_transfer_name), 120),
        transfer_bank = left(NULLIF(btrim(p_transfer_bank), ''), 80),
        transfer_amount = p_transfer_amount,
        proof_path = p_proof_path,
        submitted_at = NOW()
    WHERE id = p_payment_id AND payer_id = auth.uid() AND status = 'awaiting_transfer'
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This payment cannot be updated any more.';
    END IF;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.submit_payment(UUID, TEXT, TEXT, NUMERIC, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.submit_payment(UUID, TEXT, TEXT, NUMERIC, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_payment(p_payment_id UUID)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_row public.payments%ROWTYPE;
BEGIN
    UPDATE public.payments SET status = 'cancelled', settled_at = NOW()
    WHERE id = p_payment_id AND payer_id = auth.uid() AND status = 'awaiting_transfer'
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Only a payment you have not sent yet can be cancelled.';
    END IF;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_payment(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.cancel_payment(UUID) TO authenticated;

-- Rent: "I have moved in" tells DOMA to pay the agent.
CREATE OR REPLACE FUNCTION public.confirm_move_in(p_payment_id UUID)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_row public.payments%ROWTYPE;
BEGIN
    UPDATE public.payments SET renter_confirmed_at = NOW()
    WHERE id = p_payment_id AND payer_id = auth.uid() AND kind = 'rent' AND status = 'confirmed'
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Only rent that DOMA is holding for you can be released.';
    END IF;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.confirm_move_in(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.confirm_move_in(UUID) TO authenticated;

-- Something is wrong (fake listing, agent unreachable, house not as shown…).
CREATE OR REPLACE FUNCTION public.report_payment_problem(p_payment_id UUID, p_note TEXT)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_row public.payments%ROWTYPE;
BEGIN
    IF char_length(btrim(COALESCE(p_note, ''))) < 5 THEN
        RAISE EXCEPTION 'Please tell us what went wrong.';
    END IF;
    UPDATE public.payments SET dispute_note = left(btrim(p_note), 1000), disputed_at = NOW()
    WHERE id = p_payment_id AND payer_id = auth.uid() AND status IN ('submitted', 'confirmed')
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This payment cannot take a report any more.';
    END IF;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.report_payment_problem(UUID, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.report_payment_problem(UUID, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 4. ADMIN: confirm a transfer once it is in the bank account, reject one that
--    never arrived, release held rent to the agent, or refund.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_update_payment(p_payment_id UUID, p_action TEXT, p_note TEXT DEFAULT NULL)
RETURNS public.payments
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_row public.payments%ROWTYPE;
BEGIN
    IF NOT public.is_admin() THEN
        RAISE EXCEPTION 'Only an administrator can do that.';
    END IF;
    UPDATE public.payments SET
        status = CASE p_action
            WHEN 'confirm' THEN 'confirmed'
            WHEN 'reject' THEN 'rejected'
            WHEN 'release' THEN 'released'
            WHEN 'refund' THEN 'refunded'
        END,
        confirmed_at = CASE WHEN p_action = 'confirm' THEN NOW() ELSE confirmed_at END,
        settled_at = CASE WHEN p_action IN ('reject', 'release', 'refund') THEN NOW() ELSE settled_at END,
        admin_note = COALESCE(left(NULLIF(btrim(p_note), ''), 1000), admin_note)
    WHERE id = p_payment_id
      AND (
           (p_action = 'confirm' AND status IN ('awaiting_transfer', 'submitted'))
        OR (p_action = 'reject' AND status IN ('awaiting_transfer', 'submitted'))
        OR (p_action = 'release' AND status = 'confirmed' AND kind = 'rent')
        OR (p_action = 'refund' AND status = 'confirmed')
      )
    RETURNING * INTO v_row;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'That action does not fit this payment''s current state.';
    END IF;
    RETURN v_row;
END;
$$;
REVOKE ALL ON FUNCTION public.admin_update_payment(UUID, TEXT, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_payment(UUID, TEXT, TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 5. RECEIPTS: a private bucket. Each person uploads into their own folder
--    (<user id>/…); only they and admins can open the files.
-- ----------------------------------------------------------------------------
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('payment-proofs', 'payment-proofs', FALSE, 5242880, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
ON CONFLICT (id) DO UPDATE SET public = FALSE, file_size_limit = EXCLUDED.file_size_limit, allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS "Payment proofs: upload to own folder" ON storage.objects;
CREATE POLICY "Payment proofs: upload to own folder" ON storage.objects
    FOR INSERT TO authenticated
    WITH CHECK (bucket_id = 'payment-proofs' AND (storage.foldername(name))[1] = auth.uid()::TEXT);

DROP POLICY IF EXISTS "Payment proofs: owner or admin read" ON storage.objects;
CREATE POLICY "Payment proofs: owner or admin read" ON storage.objects
    FOR SELECT TO authenticated
    USING (bucket_id = 'payment-proofs' AND ((storage.foldername(name))[1] = auth.uid()::TEXT OR public.is_admin()));

-- ----------------------------------------------------------------------------
-- 6. Make the site's API see the new functions and tables straight away.
-- ----------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';
