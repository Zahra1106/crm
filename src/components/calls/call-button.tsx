"use client";

import { Phone } from "lucide-react";
import { useTranslations } from "next-intl";
import { cn } from "@/lib/utils";
import { useAuth } from "@/hooks/use-auth";
import { useCalls } from "./call-provider";

/**
 * Header button that dials the customer of a conversation. Hidden for
 * read-only roles; when calling isn't switched on it stays visible but
 * disabled so people can see the feature exists and why it's idle.
 */
export function CallButton({
  conversationId,
  contactName,
  className,
}: {
  conversationId: string;
  contactName: string;
  className?: string;
}) {
  const t = useTranslations("Calls");
  const { canSendMessages } = useAuth();
  const { callingEnabled, active, startCall } = useCalls();

  if (!canSendMessages) return null;

  const busy = Boolean(active);
  const disabled = !callingEnabled || busy;
  const label = callingEnabled
    ? t("callContact", { name: contactName })
    : t("callingDisabledHint");

  return (
    <button
      type="button"
      onClick={() => void startCall(conversationId, contactName)}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-primary disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-transparent disabled:hover:text-muted-foreground",
        className,
      )}
    >
      <Phone className="h-4 w-4" />
    </button>
  );
}
