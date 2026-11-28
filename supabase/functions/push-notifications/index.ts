import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.119.2";
import webpush from "npm:web-push@3.6.7";

type PushSubscription = {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
};

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Method not allowed." }, 405);

  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token) return json({ error: "Please sign in first." }, 401);

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    console.error("Push function is missing Supabase server credentials.");
    return json({ error: "Push service is not configured." }, 503);
  }

  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  if (authError || !authData.user) return json({ error: "Your session has expired." }, 401);
  const userId = authData.user.id;

  let body: { action?: string; subscription?: PushSubscription; endpoint?: string; messageId?: string; callId?: string };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid request body." }, 400);
  }

  if (body.action === "vapid-public-key") {
    const { data, error } = await admin.rpc("get_private_push_config").maybeSingle();
    if (error || !data?.public_key) {
      console.error("Could not load public VAPID configuration:", error?.message);
      return json({ error: "Push service is not ready." }, 503);
    }
    return json({ publicKey: data.public_key });
  }

  if (body.action === "subscribe") {
    const subscription = body.subscription;
    if (
      !subscription ||
      typeof subscription.endpoint !== "string" ||
      !subscription.endpoint.startsWith("https://") ||
      typeof subscription.keys?.p256dh !== "string" ||
      typeof subscription.keys?.auth !== "string"
    ) return json({ error: "Invalid push subscription." }, 400);

    const { error } = await admin.from("push_subscriptions").upsert({
      user_id: userId,
      endpoint: subscription.endpoint,
      subscription,
      updated_at: new Date().toISOString(),
    }, { onConflict: "endpoint" });
    if (error) {
      console.error("Could not save push subscription:", error.message);
      return json({ error: "Could not enable notifications on this device." }, 500);
    }
    return json({ subscribed: true });
  }

  if (body.action === "unsubscribe") {
    if (typeof body.endpoint !== "string" || !body.endpoint.startsWith("https://")) {
      return json({ error: "Invalid push endpoint." }, 400);
    }
    const { error } = await admin.from("push_subscriptions")
      .delete().eq("user_id", userId).eq("endpoint", body.endpoint);
    if (error) return json({ error: "Could not remove this device subscription." }, 500);
    return json({ unsubscribed: true });
  }

  if (body.action === "send-call") {
    if (typeof body.callId !== "string") return json({ error: "Invalid call ID." }, 400);
    const { data: call, error: callError } = await admin.from("call_sessions")
      .select("id, caller_id, callee_id, call_type, status")
      .eq("id", body.callId).eq("caller_id", userId).eq("status", "ringing").maybeSingle();
    if (callError || !call) return json({ error: "Active outgoing call not found." }, 404);

    const [{ data: callerProfile }, { data: subscriptions }, { data: config, error: configError }] = await Promise.all([
      admin.from("profiles").select("username, avatar_url").eq("id", userId).maybeSingle(),
      admin.from("push_subscriptions").select("endpoint, subscription").eq("user_id", call.callee_id),
      admin.rpc("get_private_push_config").maybeSingle(),
    ]);
    if (configError || !config?.public_key || !config?.private_key || !config?.subject) {
      console.error("Push signing configuration is unavailable:", configError?.message);
      return json({ error: "Push service is not ready." }, 503);
    }
    const devices = subscriptions ?? [];
    if (!devices.length) return json({ sent: 0, devices: 0 });
    webpush.setVapidDetails(config.subject, config.public_key, config.private_key);
    const callerName = callerProfile?.username ? `@${callerProfile.username}` : "Gupshup member";
    const callLabel = call.call_type === "video" ? "Video call" : "Audio call";
    const payload = JSON.stringify({
      type: "incoming_call",
      callId: call.id,
      callType: call.call_type,
      callerId: userId,
      title: `Incoming ${callLabel}`,
      body: `${callerName} is calling you`,
      tag: `gupshup-call-${call.id}`,
      url: `/?incomingCall=${encodeURIComponent(call.id)}`,
    });
    let sent = 0;
    let removed = 0;
    await Promise.all(devices.map(async (device) => {
      try {
        await webpush.sendNotification(device.subscription, payload, { TTL: 60, urgency: "high" });
        sent += 1;
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          const { error: deleteError } = await admin.from("push_subscriptions").delete().eq("endpoint", device.endpoint);
          if (!deleteError) removed += 1;
        } else {
          console.warn("Call push delivery failed for a device:", statusCode ?? "unknown status");
        }
      }
    }));
    return json({ sent, devices: devices.length, removed });
  }

  if (body.action !== "send" || typeof body.messageId !== "string") {
    return json({ error: "Unsupported push action." }, 400);
  }

  const { data: message, error: messageError } = await admin.from("messages")
    .select("id, sender_id, receiver_id, body, kind")
    .eq("id", body.messageId)
    .eq("sender_id", userId)
    .maybeSingle();
  if (messageError || !message) return json({ error: "Message not found or not owned by sender." }, 404);

  const [{ data: senderProfile }, { data: subscriptions }, { data: config, error: configError }] = await Promise.all([
    admin.from("profiles").select("username").eq("id", userId).maybeSingle(),
    admin.from("push_subscriptions").select("endpoint, subscription").eq("user_id", message.receiver_id),
    admin.rpc("get_private_push_config").maybeSingle(),
  ]);
  if (configError || !config?.public_key || !config?.private_key || !config?.subject) {
    console.error("Push signing configuration is unavailable:", configError?.message);
    return json({ error: "Push service is not ready." }, 503);
  }

  const devices = subscriptions ?? [];
  if (!devices.length) return json({ sent: 0, devices: 0 });

  webpush.setVapidDetails(config.subject, config.public_key, config.private_key);
  const senderName = senderProfile?.username ? `@${senderProfile.username}` : "Gupshup member";
  const preview = message.kind === "photo"
    ? "Sent you a photo"
    : message.kind === "voice"
      ? "Sent you a voice message"
      : message.kind === "drive_file"
        ? "Shared a file with you"
        : String(message.body ?? "").trim().slice(0, 120) || "Sent you a message";
  const payload = JSON.stringify({
    title: `New message from ${senderName}`,
    body: preview,
    tag: `gupshup-message-${message.id}`,
    url: "/",
  });

  let sent = 0;
  let removed = 0;
  await Promise.all(devices.map(async (device) => {
    try {
      await webpush.sendNotification(device.subscription, payload, { TTL: 60, urgency: "high" });
      sent += 1;
    } catch (error) {
      const statusCode = (error as { statusCode?: number }).statusCode;
      if (statusCode === 404 || statusCode === 410) {
        const { error: deleteError } = await admin.from("push_subscriptions")
          .delete().eq("endpoint", device.endpoint);
        if (!deleteError) removed += 1;
      } else {
        console.warn("Push delivery failed for a device:", statusCode ?? "unknown status");
      }
    }
  }));
  return json({ sent, devices: devices.length, removed });
});
