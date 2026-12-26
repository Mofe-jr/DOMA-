-- ============================================================================
-- DOMA.ng - In-app chat between renters and agents
--
-- Run in the Supabase SQL Editor AFTER supabase_schema.sql. Safe to run again.
--
-- A renter (any signed-in user) starts a chat about a listing whose agent has
-- a DOMA account and passed KYC. Only the two people in a conversation can
-- read it. New messages arrive live through Supabase Realtime.
-- Listings imported by the WhatsApp bot have no agent account behind them, so
-- they keep their WhatsApp button instead.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. CONVERSATIONS: one per renter and listing. The listing's title, photo and
--    price, and both people's names, are copied in when it starts, so each
--    side sees them without needing access to the other's private records.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.chat_threads (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    listing_id TEXT REFERENCES public.listings(id) ON DELETE SET NULL,
    listing_title TEXT NOT NULL DEFAULT '',
    listing_image TEXT,
    listing_price TEXT,
    renter_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    agent_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    renter_name TEXT NOT NULL DEFAULT '',
    agent_name TEXT NOT NULL DEFAULT '',
    last_message_at TIMESTAMPTZ,
    last_message_preview TEXT,
    last_sender_id UUID,
    renter_last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    agent_last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chat_threads_two_people CHECK (renter_id <> agent_user_id),
    CONSTRAINT chat_threads_one_per_listing UNIQUE (listing_id, renter_id)
);

CREATE INDEX IF NOT EXISTS chat_threads_renter_idx ON public.chat_threads (renter_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS chat_threads_agent_idx ON public.chat_threads (agent_user_id, last_message_at DESC);

-- ----------------------------------------------------------------------------
-- 2. MESSAGES
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    thread_id UUID NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
    sender_id UUID NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
    body TEXT NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- When the chat-push Edge Function sent this message's notification (never twice).
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS chat_messages_thread_idx ON public.chat_messages (thread_id, created_at);
CREATE INDEX IF NOT EXISTS chat_messages_sender_idx ON public.chat_messages (sender_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 3. ROW LEVEL SECURITY: only the renter and the agent of a conversation see it.
--    Conversations are started and marked read only through the functions
--    below; messages can be sent but never edited or deleted.
-- ----------------------------------------------------------------------------
ALTER TABLE public.chat_threads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.chat_threads FROM anon, authenticated;
REVOKE ALL ON TABLE public.chat_messages FROM anon, authenticated;
GRANT SELECT ON TABLE public.chat_threads TO authenticated;
GRANT SELECT, INSERT ON TABLE public.chat_messages TO authenticated;

DROP POLICY IF EXISTS "Chat threads: participants read" ON public.chat_threads;
CREATE POLICY "Chat threads: participants read" ON public.chat_threads
    FOR SELECT USING (auth.uid() = renter_id OR auth.uid() = agent_user_id);

DROP POLICY IF EXISTS "Chat messages: participants read" ON public.chat_messages;
CREATE POLICY "Chat messages: participants read" ON public.chat_messages
    FOR SELECT USING (EXISTS (
        SELECT 1 FROM public.chat_threads t
        WHERE t.id = chat_messages.thread_id AND auth.uid() IN (t.renter_id, t.agent_user_id)
    ));

DROP POLICY IF EXISTS "Chat messages: participants send" ON public.chat_messages;
CREATE POLICY "Chat messages: participants send" ON public.chat_messages
    FOR INSERT WITH CHECK (
        sender_id = auth.uid()
        AND EXISTS (
            SELECT 1 FROM public.chat_threads t
            WHERE t.id = chat_messages.thread_id AND auth.uid() IN (t.renter_id, t.agent_user_id)
        )
    );

-- ----------------------------------------------------------------------------
-- 4. MESSAGE TRIGGERS: the sender and time are always the server's, messages
--    are capped at 20 a minute per person, and each message updates its
--    conversation's preview and the sender's read position.
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.chat_before_message()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    IF auth.uid() IS NOT NULL THEN
        NEW.sender_id := auth.uid();
    END IF;
    NEW.created_at := NOW();
    NEW.body := btrim(NEW.body);
    NEW.pushed_at := NULL;
    IF (SELECT count(*) FROM public.chat_messages
        WHERE sender_id = NEW.sender_id AND created_at > NOW() - INTERVAL '1 minute') >= 20 THEN
        RAISE EXCEPTION 'You are sending messages too fast. Please wait a moment.';
    END IF;
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.chat_after_message()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    UPDATE public.chat_threads SET
        last_message_at = NEW.created_at,
        last_message_preview = left(regexp_replace(NEW.body, '\s+', ' ', 'g'), 140),
        last_sender_id = NEW.sender_id,
        renter_last_read_at = CASE WHEN renter_id = NEW.sender_id THEN NEW.created_at ELSE renter_last_read_at END,
        agent_last_read_at = CASE WHEN agent_user_id = NEW.sender_id THEN NEW.created_at ELSE agent_last_read_at END
    WHERE id = NEW.thread_id;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.chat_before_message() FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public.chat_after_message() FROM public, anon, authenticated;

DROP TRIGGER IF EXISTS chat_messages_before ON public.chat_messages;
CREATE TRIGGER chat_messages_before BEFORE INSERT ON public.chat_messages
    FOR EACH ROW EXECUTE FUNCTION public.chat_before_message();
DROP TRIGGER IF EXISTS chat_messages_after ON public.chat_messages;
CREATE TRIGGER chat_messages_after AFTER INSERT ON public.chat_messages
    FOR EACH ROW EXECUTE FUNCTION public.chat_after_message();

-- ----------------------------------------------------------------------------
-- 5. FUNCTIONS the site calls
-- ----------------------------------------------------------------------------

-- Which of these listings can be chatted about: active, with a KYC-verified
-- agent who has a DOMA account. Anyone may ask (it only says yes or no).
CREATE OR REPLACE FUNCTION public.chat_enabled_listings(p_listing_ids TEXT[])
RETURNS SETOF TEXT
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
    SELECT l.id
    FROM public.listings l
    JOIN public.agents a ON a.id = l.agent_id
    WHERE l.id = ANY (p_listing_ids[1:200])
      AND l.is_active
      AND a.user_id IS NOT NULL
      AND a.kyc_status = 'verified';
$$;
REVOKE ALL ON FUNCTION public.chat_enabled_listings(TEXT[]) FROM public;
GRANT EXECUTE ON FUNCTION public.chat_enabled_listings(TEXT[]) TO anon, authenticated;

-- Opens (or reopens) the signed-in user's conversation about a listing and
-- returns its id. The agent is taken from the listing, never from the caller.
-- The price renters see for a listing: the agent's rent plus DOMA's 3% fee,
-- written like the website does (e.g. ₦257,500/year).
CREATE OR REPLACE FUNCTION public.doma_listed_price(p_rent NUMERIC, p_period TEXT)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = public
AS $$
    SELECT '₦' || to_char(round(COALESCE(p_rent, 0)) + round(COALESCE(p_rent, 0) * 0.03), 'FM999,999,999,999,990')
           || COALESCE(p_period, '');
$$;

CREATE OR REPLACE FUNCTION public.start_chat(p_listing_id TEXT)
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
    l public.listings%ROWTYPE;
    v_agent_user UUID;
    v_agent_name TEXT;
    v_renter_name TEXT;
    v_image TEXT;
    v_thread UUID;
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Please sign in to chat with the agent.';
    END IF;

    SELECT * INTO l FROM public.listings WHERE id = p_listing_id AND is_active;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'This listing is no longer available.';
    END IF;

    SELECT a.user_id, a.name INTO v_agent_user, v_agent_name
    FROM public.agents a
    WHERE a.id = l.agent_id AND a.kyc_status = 'verified';
    IF v_agent_user IS NULL THEN
        RAISE EXCEPTION 'This agent does not take chats on DOMA yet. Please use WhatsApp.';
    END IF;
    IF v_agent_user = v_uid THEN
        RAISE EXCEPTION 'This is your own listing.';
    END IF;

    SELECT id INTO v_thread FROM public.chat_threads WHERE listing_id = l.id AND renter_id = v_uid;
    IF v_thread IS NOT NULL THEN
        RETURN v_thread;
    END IF;

    SELECT COALESCE(NULLIF(btrim(full_name), ''), split_part(email, '@', 1)) INTO v_renter_name
    FROM public.profiles WHERE id = v_uid;

    -- A web address only: photos stored inside the listing itself are too large to copy.
    SELECT m->>'url' INTO v_image
    FROM jsonb_array_elements(l.media) m
    WHERE m->>'type' = 'image' AND ((m->>'url') LIKE 'https://%' OR (m->>'url') LIKE 'assets/%')
    LIMIT 1;

    INSERT INTO public.chat_threads (listing_id, listing_title, listing_image, listing_price, renter_id, agent_user_id, renter_name, agent_name)
    VALUES (l.id, l.title, v_image, public.doma_listed_price(l.price, l.period), v_uid, v_agent_user,
            COALESCE(v_renter_name, 'Renter'), COALESCE(NULLIF(v_agent_name, ''), l.agent_name, 'Agent'))
    ON CONFLICT ON CONSTRAINT chat_threads_one_per_listing DO UPDATE SET listing_title = EXCLUDED.listing_title
    RETURNING id INTO v_thread;
    RETURN v_thread;
END;
$$;
REVOKE ALL ON FUNCTION public.start_chat(TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.start_chat(TEXT) TO authenticated;

-- Marks a conversation read up to now, for the caller's side only.
CREATE OR REPLACE FUNCTION public.mark_chat_read(p_thread_id UUID)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
    UPDATE public.chat_threads SET
        renter_last_read_at = CASE WHEN renter_id = auth.uid() THEN NOW() ELSE renter_last_read_at END,
        agent_last_read_at = CASE WHEN agent_user_id = auth.uid() THEN NOW() ELSE agent_last_read_at END
    WHERE id = p_thread_id AND auth.uid() IN (renter_id, agent_user_id);
$$;
REVOKE ALL ON FUNCTION public.mark_chat_read(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.mark_chat_read(UUID) TO authenticated;

-- How many conversations have a message the caller has not read yet.
CREATE OR REPLACE FUNCTION public.chat_unread_count()
RETURNS INTEGER
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
    SELECT count(*)::INTEGER
    FROM public.chat_threads t
    WHERE t.last_message_at IS NOT NULL
      AND t.last_sender_id IS DISTINCT FROM auth.uid()
      AND ((t.renter_id = auth.uid() AND t.last_message_at > t.renter_last_read_at)
        OR (t.agent_user_id = auth.uid() AND t.last_message_at > t.agent_last_read_at));
$$;
REVOKE ALL ON FUNCTION public.chat_unread_count() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.chat_unread_count() TO authenticated;

-- ----------------------------------------------------------------------------
-- 6. LIVE UPDATES: send new messages and conversation changes to the site.
--    Realtime applies the read policies above, so each person only receives
--    their own conversations.
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'chat_messages') THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_messages;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'chat_threads') THEN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.chat_threads;
        END IF;
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 7. NOTIFICATIONS: the phones and computers where each person turned on
--    message alerts (Web Push). The chat-push Edge Function reads them with the
--    service role; a browser can only save or remove its own, for whoever is
--    signed in on it.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.push_subscriptions (
    endpoint TEXT PRIMARY KEY CHECK (char_length(endpoint) BETWEEN 10 AND 1000 AND endpoint LIKE 'https://%'),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    p256dh TEXT NOT NULL CHECK (char_length(p256dh) BETWEEN 10 AND 200),
    auth TEXT NOT NULL CHECK (char_length(auth) BETWEEN 8 AND 100),
    user_agent TEXT CHECK (user_agent IS NULL OR char_length(user_agent) <= 300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON public.push_subscriptions (user_id);

ALTER TABLE public.push_subscriptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.push_subscriptions FROM anon, authenticated;

-- Saves this browser's alert address for the signed-in user. A browser shared
-- by two people moves to whoever signed in last.
CREATE OR REPLACE FUNCTION public.save_push_subscription(p_endpoint TEXT, p_p256dh TEXT, p_auth TEXT, p_user_agent TEXT DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
    IF auth.uid() IS NULL THEN
        RAISE EXCEPTION 'Please sign in to turn on alerts.';
    END IF;
    INSERT INTO public.push_subscriptions (endpoint, user_id, p256dh, auth, user_agent)
    VALUES (p_endpoint, auth.uid(), p_p256dh, p_auth, left(p_user_agent, 300))
    ON CONFLICT (endpoint) DO UPDATE SET
        user_id = auth.uid(),
        p256dh = EXCLUDED.p256dh,
        auth = EXCLUDED.auth,
        user_agent = EXCLUDED.user_agent,
        updated_at = NOW();
END;
$$;
REVOKE ALL ON FUNCTION public.save_push_subscription(TEXT, TEXT, TEXT, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.save_push_subscription(TEXT, TEXT, TEXT, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION public.delete_push_subscription(p_endpoint TEXT)
RETURNS VOID
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
    DELETE FROM public.push_subscriptions WHERE endpoint = p_endpoint AND user_id = auth.uid();
$$;
REVOKE ALL ON FUNCTION public.delete_push_subscription(TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.delete_push_subscription(TEXT) TO authenticated;

-- ----------------------------------------------------------------------------
-- 8. Make the site's API see the new functions and tables straight away.
-- ----------------------------------------------------------------------------
-- Conversations started before prices included DOMA's 3% show the new price.
UPDATE public.chat_threads t
SET listing_price = public.doma_listed_price(l.price, l.period)
FROM public.listings l
WHERE l.id = t.listing_id
  AND t.listing_price IS DISTINCT FROM public.doma_listed_price(l.price, l.period);

NOTIFY pgrst, 'reload schema';
