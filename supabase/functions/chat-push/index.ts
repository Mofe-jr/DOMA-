// @ts-nocheck -- one self-contained file, so it can be pasted into the Supabase
// dashboard editor as well as deployed with the CLI.
//
// DOMA chat-push Edge Function: sends a chat message's notification to the
// other person's phones and computers (Web Push), whether or not DOMA is open.
//
// The sender's browser calls it right after sending, with their session (so
// keep "Enforce JWT Verification" ON). It only ever pushes a message that the
// caller sent, that is recent, and that has not been pushed yet.
//
// Deploy as "chat-push". Secrets: VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY (the
// public key is also in config.js), and optionally VAPID_SUBJECT (a mailto: or
// https: contact for the push services). Needs supabase_chat.sql.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
import webPush from "npm:web-push@3.6.7";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RECENT_MS = 10 * 60 * 1000;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const publicKey = Deno.env.get("VAPID_PUBLIC_KEY") || "";
    const privateKey = Deno.env.get("VAPID_PRIVATE_KEY") || "";
    const subject = Deno.env.get("VAPID_SUBJECT") || "https://mofe-jr.github.io/DOMA-/";
    if (!publicKey || !privateKey) return json({ error: "VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY are not set." }, 500);

    const admin = createClient(Deno.env.get("SUPABASE_URL") || "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "", {
      auth: { persistSession: false },
    });

    // Who is calling: the signed-in sender.
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    const { data: auth } = await admin.auth.getUser(token);
    const caller = auth?.user;
    if (!caller) return json({ error: "Please sign in." }, 401);

    const { message_id: messageId } = await req.json().catch(() => ({}));
    if (typeof messageId !== "string" || !UUID.test(messageId)) return json({ error: "A message id is required." }, 400);

    // Claim the message first, so a repeated call can never push it twice.
    const { data: message, error: claimError } = await admin
      .from("chat_messages")
      .update({ pushed_at: new Date().toISOString() })
      .eq("id", messageId)
      .eq("sender_id", caller.id)
      .is("pushed_at", null)
      .gte("created_at", new Date(Date.now() - RECENT_MS).toISOString())
      .select("id,thread_id,body")
      .maybeSingle();
    if (claimError) throw claimError;
    if (!message) return json({ skipped: "Already sent, too old, or not yours." });

    const { data: thread, error: threadError } = await admin
      .from("chat_threads")
      .select("id,listing_title,renter_id,agent_user_id,renter_name,agent_name")
      .eq("id", message.thread_id)
      .maybeSingle();
    if (threadError) throw threadError;
    if (!thread) return json({ skipped: "Conversation not found." });

    const callerIsRenter = thread.renter_id === caller.id;
    const recipient = callerIsRenter ? thread.agent_user_id : thread.renter_id;
    const senderName = (callerIsRenter ? thread.renter_name : thread.agent_name) || "Someone";

    const { data: devices, error: deviceError } = await admin
      .from("push_subscriptions")
      .select("endpoint,p256dh,auth")
      .eq("user_id", recipient);
    if (deviceError) throw deviceError;
    if (!devices?.length) return json({ skipped: "They have not turned on alerts." });

    const text = String(message.body || "").replace(/\s+/g, " ");
    const payload = JSON.stringify({
      title: `${senderName}${thread.listing_title ? ` · ${thread.listing_title}` : ""}`.slice(0, 120),
      body: text.length > 140 ? `${text.slice(0, 139)}…` : text,
      url: `messages.html?thread=${thread.id}`,
      tag: `chat-${thread.id}`,
      timestamp: Date.now(),
    });

    webPush.setVapidDetails(subject, publicKey, privateKey);
    let sent = 0;
    let failed = 0;
    for (const device of devices) {
      try {
        await webPush.sendNotification({ endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } }, payload, { TTL: 60 * 60 * 24 });
        sent += 1;
      } catch (error) {
        failed += 1;
        const statusCode = Number(error?.statusCode || 0);
        // The browser was reset or the app removed: stop sending to it.
        if (statusCode === 404 || statusCode === 410) {
          await admin.from("push_subscriptions").delete().eq("endpoint", device.endpoint);
        } else {
          console.warn("Push failed:", statusCode, error?.body || error?.message || error);
        }
      }
    }
    return json({ sent, failed });
  } catch (error) {
    console.error("chat-push failed:", error);
    return json({ error: error instanceof Error ? error.message : String(error) }, 500);
  }
});
