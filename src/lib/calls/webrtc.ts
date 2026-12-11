/**
 * Browser-side WebRTC helpers for WhatsApp calling.
 *
 * Meta's signaling is not trickle-ICE: it wants one complete SDP blob
 * with every candidate already inside it. So both the offer (outbound)
 * and the answer (inbound) are produced only after ICE gathering has
 * finished.
 */

const DEFAULT_ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
]

/**
 * STUN is enough for most networks. Behind a strict corporate NAT,
 * calls need a TURN relay: set NEXT_PUBLIC_WEBRTC_ICE_SERVERS to a JSON
 * array of RTCIceServer objects, e.g.
 *   [{"urls":"turn:turn.example.com:3478","username":"u","credential":"p"}]
 */
export function getIceServers(): RTCIceServer[] {
  const raw = process.env.NEXT_PUBLIC_WEBRTC_ICE_SERVERS
  if (!raw) return DEFAULT_ICE_SERVERS
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.length > 0) return parsed as RTCIceServer[]
  } catch {
    console.warn('[calls] NEXT_PUBLIC_WEBRTC_ICE_SERVERS is not valid JSON; using defaults')
  }
  return DEFAULT_ICE_SERVERS
}

/** Whether this browser can place calls at all. */
export function isCallingSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof RTCPeerConnection !== 'undefined' &&
    !!navigator.mediaDevices?.getUserMedia
  )
}

/**
 * Resolve once ICE gathering is complete, or after `timeoutMs` so a
 * stuck candidate (a dead STUN server) can't hang the call. Whatever
 * was gathered by then is in `pc.localDescription`.
 */
export function waitForIceGathering(
  pc: RTCPeerConnection,
  timeoutMs = 4000,
): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer)
      pc.removeEventListener('icegatheringstatechange', onChange)
      resolve()
    }
    const onChange = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    const timer = setTimeout(done, timeoutMs)
    pc.addEventListener('icegatheringstatechange', onChange)
  })
}

/** Resolve when the connection reaches `connected`, or after a timeout. */
export function waitForConnected(
  pc: RTCPeerConnection,
  timeoutMs = 8000,
): Promise<boolean> {
  if (pc.connectionState === 'connected') return Promise.resolve(true)
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      pc.removeEventListener('connectionstatechange', onChange)
      resolve(ok)
    }
    const onChange = () => {
      if (pc.connectionState === 'connected') finish(true)
      else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') finish(false)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    pc.addEventListener('connectionstatechange', onChange)
  })
}

export function formatCallDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds))
  const m = Math.floor(s / 60)
  const sec = s % 60
  return `${m}:${sec.toString().padStart(2, '0')}`
}
