/**
 * Phone ⇄ desktop live link. Uses a Supabase Realtime broadcast channel when
 * signed in (works across networks) and falls back to a BrowserChannel so two
 * tabs of the same browser can talk during development.
 */
import type { RealtimeChannel } from '@supabase/supabase-js'
import type { ScanEvent } from '../data/types'
import { supabase, useAuth } from './supabase'

export interface CompanionMessage {
  type: 'scan' | 'hello' | 'report' | 'report-images' | 'report-crop' | 'report-ack'
  from: string
  at: number
  scan?: ScanEvent
  /** Diagnostic report from the phone (see utils/perfLog); images travel separately. */
  report?: any
}

type Listener = (m: CompanionMessage) => void
const listeners = new Set<Listener>()
const deviceId = (() => {
  const k = 'bind-device'
  let v = localStorage.getItem(k)
  if (!v) { v = Math.random().toString(36).slice(2, 8); localStorage.setItem(k, v) }
  return v
})()

let bc: BroadcastChannel | null = null
let rt: RealtimeChannel | null = null
let rtUid = ''
/** The live channel's state: joined, and which other devices are on it (presence keys). */
let subscribed = false
let peers: string[] = []
const stateListeners = new Set<() => void>()
const notify = () => stateListeners.forEach((l) => l())

function ensure() {
  if (!bc && 'BroadcastChannel' in window) {
    bc = new BroadcastChannel('bind-companion')
    bc.onmessage = (e) => dispatch(e.data)
  }
  const sb = supabase()
  const uid = useAuth.getState().session?.user.id ?? ''
  if (rt && (!sb || uid !== rtUid)) {
    rt.unsubscribe(); rt = null; rtUid = ''; subscribed = false; peers = []; notify()
  }
  if (sb && uid && !rt) {
    const ch = sb.channel(`companion-${uid}`, { config: { broadcast: { self: false }, presence: { key: deviceId } } })
    ch.on('broadcast', { event: 'msg' }, (p) => dispatch(p.payload as CompanionMessage))
    ch.on('presence', { event: 'sync' }, () => { peers = Object.keys(ch.presenceState()).filter((k) => k !== deviceId); notify() })
    ch.subscribe((status) => {
      subscribed = status === 'SUBSCRIBED'
      if (subscribed) void ch.track({ device: deviceId, at: Date.now() })
      else peers = []
      notify()
    })
    rt = ch; rtUid = uid
  }
}

function dispatch(m: CompanionMessage) {
  if (!m || m.from === deviceId) return
  listeners.forEach((l) => l(m))
}

export function onCompanion(l: Listener) {
  ensure()
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/** Resolves true when the message went out over the live link (false: local only, or refused). Waits a few seconds for the channel to join. */
export async function sendCompanion(partial: Omit<CompanionMessage, 'from' | 'at'>): Promise<boolean> {
  ensure()
  const m: CompanionMessage = { ...partial, from: deviceId, at: Date.now() }
  bc?.postMessage(m)
  if (!rt) return false
  for (let i = 0; i < 25 && !subscribed; i++) await new Promise((r) => setTimeout(r, 200))
  if (!subscribed) return false
  try { return (await rt.send({ type: 'broadcast', event: 'msg', payload: m })) === 'ok' } catch { return false }
}

/** This device has joined the live channel (says nothing about the other end). */
export const companionConnected = () => { ensure(); return subscribed }
/** Other devices on the channel right now: a phone and a desk see one another here. */
export const companionPeers = () => { ensure(); return peers.length }
/** Called whenever the channel joins, leaves, or a device appears or goes. */
export function onCompanionState(l: () => void) {
  ensure()
  stateListeners.add(l)
  return () => { stateListeners.delete(l) }
}
