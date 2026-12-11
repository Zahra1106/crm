"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { format } from "date-fns";
import {
  Phone,
  PhoneIncoming,
  PhoneMissed,
  PhoneOff,
  PhoneOutgoing,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils";
import { formatCallDuration } from "@/lib/calls/webrtc";
import type { WhatsAppCall } from "@/types";

/**
 * Every call of one conversation, kept live over Realtime. The inbox
 * merges these into the message timeline by `created_at`.
 */
export function useConversationCalls(conversationId: string | null): WhatsAppCall[] {
  // Tagged with the conversation it belongs to, so switching threads
  // shows nothing stale instead of needing a synchronous reset.
  const [state, setState] = useState<{
    conversationId: string | null;
    calls: WhatsAppCall[];
  }>({ conversationId: null, calls: [] });

  useEffect(() => {
    if (!conversationId) return;
    const supabase = createClient();
    let cancelled = false;

    void supabase
      .from("whatsapp_calls")
      .select("*")
      .eq("conversation_id", conversationId)
      .order("created_at", { ascending: true })
      .then(({ data }) => {
        if (cancelled) return;
        setState({
          conversationId,
          calls: (data as WhatsAppCall[] | null) ?? [],
        });
      });

    const channel = supabase
      .channel(`conversation-calls:${conversationId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "whatsapp_calls",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          if (payload.eventType === "DELETE") return;
          const row = payload.new as WhatsAppCall;
          setState((prev) => {
            const base = prev.conversationId === conversationId ? prev.calls : [];
            const next = base.some((c) => c.id === row.id)
              ? base.map((c) => (c.id === row.id ? row : c))
              : [...base, row];
            return {
              conversationId,
              calls: next.sort((a, b) => a.created_at.localeCompare(b.created_at)),
            };
          });
        },
      )
      .subscribe();

    return () => {
      cancelled = true;
      void supabase.removeChannel(channel);
    };
  }, [conversationId]);

  return state.conversationId === conversationId ? state.calls : [];
}

/** One call, rendered as a centred pill in the message timeline. */
export function CallLogBubble({ call }: { call: WhatsAppCall }) {
  const t = useTranslations("Calls.log");
  const inbound = call.direction === "inbound";
  const duration = formatCallDuration(call.duration_seconds ?? 0);

  let label: string;
  let Icon = inbound ? PhoneIncoming : PhoneOutgoing;
  let tone = "text-muted-foreground";

  switch (call.status) {
    case "completed":
      label = t(inbound ? "inbound" : "outbound", { duration });
      break;
    case "missed":
      label = inbound ? t("missed") : t("noAnswer");
      Icon = inbound ? PhoneMissed : PhoneOff;
      tone = "text-red-400";
      break;
    case "rejected":
      label = inbound ? t("declinedByYou") : t("declinedByCustomer");
      Icon = PhoneOff;
      tone = "text-red-400";
      break;
    case "failed":
      label = t("failed");
      Icon = PhoneOff;
      tone = "text-red-400";
      break;
    case "in_progress":
    case "connecting":
      label = t("inProgress");
      Icon = Phone;
      tone = "text-primary";
      break;
    default:
      label = t("ringing");
      tone = "text-primary";
  }

  return (
    <div className="flex justify-center">
      <div
        className={cn(
          "inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1.5 text-xs",
          tone,
        )}
      >
        <Icon className="h-3.5 w-3.5" />
        <span>{label}</span>
        <span className="text-[10px] text-muted-foreground">
          {format(new Date(call.created_at), "HH:mm")}
        </span>
      </div>
    </div>
  );
}
