"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { formatCallDuration } from "@/lib/calls/webrtc";
import { useCalls } from "./call-provider";

/**
 * A two-tone ring while a call is waiting. Synthesised with the Web
 * Audio API so there is no audio asset to ship. Browsers only allow
 * sound after the user has interacted with the page; until then the
 * AudioContext stays suspended and the visual card does the work.
 */
function useRingtone(ringing: boolean) {
  useEffect(() => {
    if (!ringing) return;
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!Ctx) return;

    const ctx = new Ctx();
    const burst = () => {
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const start = ctx.currentTime;
      [440, 480].forEach((freq) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.12, start + 0.05);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 1.1);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 1.2);
      });
    };
    burst();
    const interval = setInterval(burst, 3000);

    return () => {
      clearInterval(interval);
      void ctx.close().catch(() => {});
    };
  }, [ringing]);
}

function useElapsed(connectedAt: number | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!connectedAt) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [connectedAt]);
  return connectedAt ? Math.max(0, (now - connectedAt) / 1000) : 0;
}

function Avatar({ name }: { name: string }) {
  return (
    <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-primary/15 text-base font-semibold text-primary">
      {(name.trim()[0] ?? "?").toUpperCase()}
    </div>
  );
}

export function CallOverlay() {
  const t = useTranslations("Calls");
  const {
    incoming,
    active,
    permissionPrompt,
    answerIncoming,
    declineIncoming,
    hangUp,
    toggleMute,
    sendPermissionRequest,
    dismissPermissionPrompt,
  } = useCalls();

  useRingtone(Boolean(incoming) && !active);
  const elapsed = useElapsed(active?.connectedAt ?? null);
  const [sendingPermission, setSendingPermission] = useState(false);

  const statusText = active
    ? active.phase === "in_progress"
      ? t("statusInCall", { duration: formatCallDuration(elapsed) })
      : active.phase === "ringing"
        ? t("statusRinging")
        : t("statusConnecting")
    : "";

  return (
    <>
      {(incoming || active) && (
        <div
          className="fixed bottom-4 right-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-3"
          role="region"
          aria-live="polite"
        >
          {incoming && !active && (
            <div className="rounded-xl border border-border bg-card p-4 shadow-lg">
              <div className="flex items-center gap-3">
                <Avatar name={incoming.contactName} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-foreground">
                    {incoming.contactName}
                  </p>
                  <p className="text-xs text-muted-foreground">{t("incomingTitle")}</p>
                </div>
                <span className="relative flex h-2.5 w-2.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-primary opacity-60" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-primary" />
                </span>
              </div>
              <div className="mt-4 flex gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="flex-1 gap-2 text-red-500 hover:text-red-500"
                  onClick={() => void declineIncoming()}
                >
                  <PhoneOff className="h-4 w-4" />
                  {t("decline")}
                </Button>
                <Button
                  type="button"
                  className="flex-1 gap-2"
                  onClick={() => void answerIncoming()}
                >
                  <Phone className="h-4 w-4" />
                  {t("answer")}
                </Button>
              </div>
            </div>
          )}

          {active && (
            <div className="rounded-xl border border-border bg-card p-4 shadow-lg">
              <div className="flex items-center gap-3">
                <Avatar name={active.contactName} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-foreground">
                    {active.contactName}
                  </p>
                  <p className="text-xs tabular-nums text-muted-foreground">{statusText}</p>
                </div>
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={active.muted ? t("unmute") : t("mute")}
                  aria-pressed={active.muted}
                  title={active.muted ? t("unmute") : t("mute")}
                  className={cn(
                    "inline-flex h-9 w-9 items-center justify-center rounded-full border border-border transition-colors hover:bg-muted",
                    active.muted ? "bg-muted text-red-500" : "text-foreground",
                  )}
                >
                  {active.muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>
                <button
                  type="button"
                  onClick={() => void hangUp()}
                  aria-label={t("hangUp")}
                  title={t("hangUp")}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-full bg-red-600 text-white transition-colors hover:bg-red-700"
                >
                  <PhoneOff className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <Dialog
        open={Boolean(permissionPrompt)}
        onOpenChange={(open) => {
          if (!open) dismissPermissionPrompt();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("permissionTitle")}</DialogTitle>
            <DialogDescription>{t("permissionBody")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={dismissPermissionPrompt}>
              {t("dismiss")}
            </Button>
            <Button
              type="button"
              disabled={sendingPermission}
              onClick={async () => {
                setSendingPermission(true);
                try {
                  await sendPermissionRequest();
                } finally {
                  setSendingPermission(false);
                }
              }}
            >
              {t("sendPermission")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
