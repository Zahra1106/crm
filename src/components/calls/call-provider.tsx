"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import {
  getIceServers,
  isCallingSupported,
  waitForConnected,
  waitForIceGathering,
} from "@/lib/calls/webrtc";
import type { WhatsAppCall } from "@/types";
import { CallOverlay } from "./call-overlay";

/** A ringing inbound call that nobody has claimed, and who is calling. */
export interface IncomingCall {
  call: WhatsAppCall;
  contactName: string;
}

export type ActiveCallPhase = "ringing" | "connecting" | "in_progress";

export interface ActiveCall {
  /** whatsapp_calls.id */
  id: string;
  direction: "inbound" | "outbound";
  phase: ActiveCallPhase;
  contactName: string;
  conversationId: string | null;
  /** ms epoch when audio started flowing; drives the on-screen timer. */
  connectedAt: number | null;
  muted: boolean;
}

export interface PermissionPrompt {
  conversationId: string;
  contactName: string;
}

interface CallContextValue {
  /** Calling switched on for this account's WhatsApp number. */
  callingEnabled: boolean;
  incoming: IncomingCall | null;
  active: ActiveCall | null;
  permissionPrompt: PermissionPrompt | null;
  startCall: (conversationId: string, contactName: string) => Promise<void>;
  answerIncoming: () => Promise<void>;
  declineIncoming: () => Promise<void>;
  hangUp: () => Promise<void>;
  toggleMute: () => void;
  sendPermissionRequest: () => Promise<void>;
  dismissPermissionPrompt: () => void;
}

const CallContext = createContext<CallContextValue | null>(null);

/**
 * Safe outside the provider (returns a disabled stub) so the inbox can
 * render the Call button without caring where it is mounted.
 */
export function useCalls(): CallContextValue {
  const ctx = useContext(CallContext);
  if (ctx) return ctx;
  return {
    callingEnabled: false,
    incoming: null,
    active: null,
    permissionPrompt: null,
    startCall: async () => {},
    answerIncoming: async () => {},
    declineIncoming: async () => {},
    hangUp: async () => {},
    toggleMute: () => {},
    sendPermissionRequest: async () => {},
    dismissPermissionPrompt: () => {},
  };
}

const TERMINAL = new Set(["completed", "missed", "rejected", "failed"]);
/** Meta gives up on an unanswered inbound call after 30–60 s. */
const INBOUND_RING_MS = 60_000;
/** How long we let an outbound call ring before cancelling it. */
const OUTBOUND_RING_MS = 45_000;

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    id?: string;
  };
  return { ok: res.ok, status: res.status, data };
}

export function CallProvider({ children }: { children: ReactNode }) {
  const t = useTranslations("Calls");
  const { user, accountId, canSendMessages } = useAuth();

  const [callingEnabled, setCallingEnabled] = useState(false);
  const [incomingQueue, setIncomingQueue] = useState<IncomingCall[]>([]);
  const [active, setActive] = useState<ActiveCall | null>(null);
  const [permissionPrompt, setPermissionPrompt] =
    useState<PermissionPrompt | null>(null);

  // Live handles. Refs, not state: they change without needing a render
  // and the realtime callbacks must always see the latest value.
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const activeRef = useRef<ActiveCall | null>(null);
  const answerAppliedRef = useRef(false);
  const ringTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  const incoming = incomingQueue[0] ?? null;

  // ---- Is calling on for this account? ------------------------------
  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    fetch("/api/whatsapp/calls/settings")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled) setCallingEnabled(Boolean(data?.calling_enabled));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  // ---- Teardown ------------------------------------------------------
  const cleanup = useCallback(() => {
    if (ringTimerRef.current) {
      clearTimeout(ringTimerRef.current);
      ringTimerRef.current = null;
    }
    pcRef.current?.close();
    pcRef.current = null;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (audioRef.current) audioRef.current.srcObject = null;
    answerAppliedRef.current = false;
    busyRef.current = false;
    setActive(null);
  }, []);

  useEffect(() => cleanup, [cleanup]);

  // ---- Peer connection + microphone ---------------------------------
  const openMicrophone = useCallback(async (): Promise<MediaStream | null> => {
    if (!isCallingSupported()) {
      toast.error(t("micUnsupported"));
      return null;
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch {
      toast.error(t("micDenied"));
      return null;
    }
  }, [t]);

  const createPeer = useCallback(
    (stream: MediaStream, onFailed: () => void): RTCPeerConnection => {
      const pc = new RTCPeerConnection({ iceServers: getIceServers() });
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
      pc.ontrack = (event) => {
        if (audioRef.current) {
          audioRef.current.srcObject = event.streams[0] ?? null;
          void audioRef.current.play().catch(() => {});
        }
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") onFailed();
      };
      pcRef.current = pc;
      streamRef.current = stream;
      return pc;
    },
    [],
  );

  const markConnected = useCallback(() => {
    setActive((prev) =>
      prev && prev.phase !== "in_progress"
        ? { ...prev, phase: "in_progress", connectedAt: Date.now() }
        : prev,
    );
  }, []);

  // ---- Contact name for a call row -----------------------------------
  const contactNameFor = useCallback(
    async (contactId: string | null): Promise<string> => {
      if (!contactId) return t("unknownContact");
      const supabase = createClient();
      const { data } = await supabase
        .from("contacts")
        .select("name, phone")
        .eq("id", contactId)
        .maybeSingle();
      return data?.name || data?.phone || t("unknownContact");
    },
    [t],
  );

  const enqueueIncoming = useCallback(
    async (call: WhatsAppCall) => {
      if (call.direction !== "inbound" || call.status !== "ringing") return;
      if (Date.now() - new Date(call.created_at).getTime() > INBOUND_RING_MS) {
        return;
      }
      const contactName = await contactNameFor(call.contact_id);
      setIncomingQueue((queue) =>
        queue.some((q) => q.call.id === call.id)
          ? queue
          : [...queue, { call, contactName }],
      );
    },
    [contactNameFor],
  );

  // ---- Realtime: ring, connect and end ---------------------------------
  const applyOutboundAnswer = useCallback(async (call: WhatsAppCall) => {
    const pc = pcRef.current;
    if (!pc || answerAppliedRef.current || !call.sdp_answer) return;
    answerAppliedRef.current = true;
    try {
      await pc.setRemoteDescription({ type: "answer", sdp: call.sdp_answer });
    } catch (error) {
      console.error("[calls] could not apply SDP answer:", error);
      answerAppliedRef.current = false;
    }
  }, []);

  const handleCallRow = useCallback(
    (row: WhatsAppCall) => {
      // Inbound ringing: show / hide the incoming card.
      if (row.direction === "inbound") {
        if (row.status === "ringing" && !row.handled_by) {
          void enqueueIncoming(row);
        } else {
          setIncomingQueue((queue) => queue.filter((q) => q.call.id !== row.id));
        }
      }

      const current = activeRef.current;
      if (!current || current.id !== row.id) return;

      if (row.direction === "outbound" && row.sdp_answer) {
        void applyOutboundAnswer(row);
      }
      if (TERMINAL.has(row.status)) {
        if (row.status === "failed") toast.error(t("callFailed"));
        else if (row.status === "rejected" && row.direction === "outbound") {
          toast.info(t("log.declinedByCustomer"));
        }
        cleanup();
        return;
      }
      if (row.status === "in_progress") markConnected();
    },
    [applyOutboundAnswer, cleanup, enqueueIncoming, markConnected, t],
  );

  useEffect(() => {
    if (!accountId || !canSendMessages) return;
    const supabase = createClient();

    // A page opened mid-ring should still show the call.
    const since = new Date(Date.now() - INBOUND_RING_MS).toISOString();
    void supabase
      .from("whatsapp_calls")
      .select("*")
      .eq("account_id", accountId)
      .eq("direction", "inbound")
      .eq("status", "ringing")
      .is("handled_by", null)
      .gte("created_at", since)
      .then(({ data }) => {
        (data as WhatsAppCall[] | null)?.forEach((row) => void enqueueIncoming(row));
      });

    const channel = supabase
      .channel(`whatsapp-calls:${accountId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "whatsapp_calls",
          filter: `account_id=eq.${accountId}`,
        },
        (payload) => {
          if (payload.eventType === "DELETE") return;
          handleCallRow(payload.new as WhatsAppCall);
        },
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [accountId, canSendMessages, enqueueIncoming, handleCallRow]);

  // An unanswered inbound call disappears on its own once Meta gives up.
  useEffect(() => {
    if (!incoming) return;
    const remaining =
      INBOUND_RING_MS - (Date.now() - new Date(incoming.call.created_at).getTime());
    const timer = setTimeout(
      () =>
        setIncomingQueue((queue) =>
          queue.filter((q) => q.call.id !== incoming.call.id),
        ),
      Math.max(remaining, 0),
    );
    return () => clearTimeout(timer);
  }, [incoming]);

  // ---- Actions -------------------------------------------------------
  const hangUp = useCallback(async () => {
    const current = activeRef.current;
    if (!current) return;
    cleanup();
    await postJson(`/api/whatsapp/calls/${current.id}`, { action: "terminate" });
  }, [cleanup]);

  const startCall = useCallback(
    async (conversationId: string, contactName: string) => {
      if (busyRef.current || activeRef.current) {
        toast.info(t("alreadyOnCall"));
        return;
      }
      busyRef.current = true;

      const stream = await openMicrophone();
      if (!stream) {
        busyRef.current = false;
        return;
      }

      try {
        const pc = createPeer(stream, () => {
          toast.error(t("callFailed"));
          void hangUp();
        });
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await waitForIceGathering(pc);
        const sdp = pc.localDescription?.sdp;
        if (!sdp) throw new Error("no local SDP");

        const res = await postJson("/api/whatsapp/calls", {
          conversation_id: conversationId,
          sdp_offer: sdp,
        });

        if (!res.ok || !res.data.id) {
          const prompt = res.data.code === "permission_required";
          cleanup();
          if (prompt) {
            setPermissionPrompt({ conversationId, contactName });
          } else {
            toast.error(res.data.error || t("callFailed"));
          }
          return;
        }

        const callId = res.data.id;
        setActive({
          id: callId,
          direction: "outbound",
          phase: "ringing",
          contactName,
          conversationId,
          connectedAt: null,
          muted: false,
        });
        activeRef.current = {
          id: callId,
          direction: "outbound",
          phase: "ringing",
          contactName,
          conversationId,
          connectedAt: null,
          muted: false,
        };

        // The answer may have landed before we started listening.
        const supabase = createClient();
        const { data: row } = await supabase
          .from("whatsapp_calls")
          .select("*")
          .eq("id", callId)
          .maybeSingle();
        if (row) handleCallRow(row as WhatsAppCall);

        // Stop ringing someone who isn't picking up.
        ringTimerRef.current = setTimeout(() => {
          if (activeRef.current?.id === callId && activeRef.current.phase === "ringing") {
            void hangUp();
          }
        }, OUTBOUND_RING_MS);
      } catch (error) {
        console.error("[calls] could not start call:", error);
        cleanup();
        toast.error(t("callFailed"));
      }
    },
    [cleanup, createPeer, handleCallRow, hangUp, openMicrophone, t],
  );

  const answerIncoming = useCallback(async () => {
    const target = incomingQueue[0];
    if (!target) return;
    if (busyRef.current || activeRef.current) {
      toast.info(t("alreadyOnCall"));
      return;
    }
    const { call, contactName } = target;
    if (!call.sdp_offer) {
      toast.error(t("callFailed"));
      return;
    }
    busyRef.current = true;

    const stream = await openMicrophone();
    if (!stream) {
      busyRef.current = false;
      return;
    }

    setIncomingQueue((queue) => queue.filter((q) => q.call.id !== call.id));

    try {
      const pc = createPeer(stream, () => {
        toast.error(t("callFailed"));
        void hangUp();
      });

      const initial: ActiveCall = {
        id: call.id,
        direction: "inbound",
        phase: "connecting",
        contactName,
        conversationId: call.conversation_id,
        connectedAt: null,
        muted: false,
      };
      activeRef.current = initial;
      setActive(initial);

      await pc.setRemoteDescription({ type: "offer", sdp: call.sdp_offer });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);
      const sdp = pc.localDescription?.sdp;
      if (!sdp) throw new Error("no local SDP");

      // Pre-accept claims the call and opens the media path, so the
      // customer doesn't lose the first words once we accept.
      const pre = await postJson(`/api/whatsapp/calls/${call.id}`, {
        action: "pre_accept",
        sdp_answer: sdp,
      });
      if (!pre.ok) {
        cleanup();
        toast.error(
          pre.data.code === "answered_by_other"
            ? t("answeredByOther")
            : pre.data.error || t("callFailed"),
        );
        return;
      }

      await waitForConnected(pc);

      const accepted = await postJson(`/api/whatsapp/calls/${call.id}`, {
        action: "accept",
        sdp_answer: sdp,
      });
      if (!accepted.ok) {
        cleanup();
        toast.error(accepted.data.error || t("callFailed"));
        return;
      }
      markConnected();
    } catch (error) {
      console.error("[calls] could not answer call:", error);
      cleanup();
      toast.error(t("callFailed"));
    }
  }, [cleanup, createPeer, hangUp, incomingQueue, markConnected, openMicrophone, t]);

  const declineIncoming = useCallback(async () => {
    const target = incomingQueue[0];
    if (!target) return;
    setIncomingQueue((queue) => queue.filter((q) => q.call.id !== target.call.id));
    await postJson(`/api/whatsapp/calls/${target.call.id}`, { action: "reject" });
  }, [incomingQueue]);

  const toggleMute = useCallback(() => {
    const stream = streamRef.current;
    if (!stream) return;
    setActive((prev) => {
      if (!prev) return prev;
      const muted = !prev.muted;
      stream.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
      return { ...prev, muted };
    });
  }, []);

  const sendPermissionRequest = useCallback(async () => {
    if (!permissionPrompt) return;
    const res = await postJson("/api/whatsapp/calls/permission", {
      conversation_id: permissionPrompt.conversationId,
    });
    if (res.ok) {
      toast.success(t("permissionSent"));
      setPermissionPrompt(null);
    } else {
      toast.error(res.data.error || t("permissionFailed"));
    }
  }, [permissionPrompt, t]);

  const dismissPermissionPrompt = useCallback(() => setPermissionPrompt(null), []);

  const value = useMemo<CallContextValue>(
    () => ({
      callingEnabled,
      incoming,
      active,
      permissionPrompt,
      startCall,
      answerIncoming,
      declineIncoming,
      hangUp,
      toggleMute,
      sendPermissionRequest,
      dismissPermissionPrompt,
    }),
    [
      callingEnabled,
      incoming,
      active,
      permissionPrompt,
      startCall,
      answerIncoming,
      declineIncoming,
      hangUp,
      toggleMute,
      sendPermissionRequest,
      dismissPermissionPrompt,
    ],
  );

  return (
    <CallContext.Provider value={value}>
      {children}
      {/* Remote party's voice. Must live in the DOM for playback. */}
      <audio ref={audioRef} autoPlay playsInline />
      {user && canSendMessages && <CallOverlay />}
    </CallContext.Provider>
  );
}
