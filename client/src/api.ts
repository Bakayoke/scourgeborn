import { installWakeReconnect } from './wakeReconnect'
import { captureSessionToken, withSessionToken } from './sessionToken'
import { io, type Socket } from 'socket.io-client'
import type { Difficulty, Lang, PublicRoom, Session } from './types'

const API_BASE = (import.meta.env.VITE_SOCKET_URL || '').replace(/\/$/, '')

let socket: Socket | null = null
let rejoinInFlight: Promise<{ ok: boolean; playerId?: string; room?: PublicRoom; error?: string } | null> | null =
  null
let connectionListenersAttached = false

type RoomHandler = (room: PublicRoom) => void
let onRoomHandler: RoomHandler | null = null

function isGoneError(error: string) {
  const e = error.toLowerCase()
  return (
    e.includes('finns inte') ||
    e.includes('hittades inte') ||
    e.includes('saknas') ||
    e.includes('not found') ||
    e.includes('missing')
  )
}

export function getSocket() {
  if (!socket) {
    socket = io(API_BASE || undefined, {
      autoConnect: true,
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 400,
      reconnectionDelayMax: 4000,
      timeout: 12_000,
    })
    installWakeReconnect(socket, () => ensureSessionBound())
  }
  if (!connectionListenersAttached) {
    connectionListenersAttached = true
    socket.on('room', (room: PublicRoom) => onRoomHandler?.(room))
  }
  return socket
}

export type ConnState = 'connected' | 'connecting' | 'disconnected'

export function subscribeConnection(handler: (state: ConnState) => void): () => void {
  const s = getSocket()
  const emit = () => handler(s.connected ? 'connected' : s.active ? 'connecting' : 'disconnected')
  s.on('connect', () => handler('connected'))
  s.on('disconnect', () => handler('disconnected'))
  emit()
  return () => {}
}

export function setRoomHandler(handler: RoomHandler | null) {
  onRoomHandler = handler
  getSocket()
}

async function ack<T>(event: string, payload?: unknown): Promise<T> {
  const s = getSocket()
  if (!s.connected) {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 12_000)
      s.once('connect', () => {
        clearTimeout(t)
        resolve()
      })
    })
  }
  const session = loadSession()
  const raw = payload && typeof payload === 'object' ? { ...(payload as Record<string, unknown>) } : {}
  const isIdentity = event === 'create' || event === 'join' || event === 'rejoin'
  const body = isIdentity
    ? raw
    : { ...raw, playerId: raw.playerId ?? session?.playerId, roomCode: raw.roomCode ?? session?.code }
  return new Promise((resolve, reject) => {
    s.timeout(12000).emit(event, withSessionToken(body), (err: Error | null, res: T) => {
      if (!err) captureSessionToken(res, body)
      if (err) reject(err)
      else resolve(res)
    })
  })
}

type OkRoom = { ok: true; playerId: string; room: PublicRoom }
type Err = { ok: false; error: string }

export type PublicLobbyRow = {
  code: string
  language: Lang
  playerCount: number
  hostName: string
  ageMs: number
}

export async function fetchPublicLobbies(lang?: Lang): Promise<{ lobbies: PublicLobbyRow[]; count: number }> {
  const base = API_BASE || ''
  const q = lang ? `?lang=${lang}` : ''
  const res = await fetch(`${base}/api/lobbies${q}`)
  if (!res.ok) return { lobbies: [], count: 0 }
  return res.json() as Promise<{ lobbies: PublicLobbyRow[]; count: number }>
}

export async function createGame(name: string, language: Lang, isPublic = false) {
  return ack<OkRoom | Err>('create', { name, language, isPublic })
}

export async function setPublicLobby(isPublic: boolean) {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('setPublicLobby', { isPublic })
}

export async function joinGame(code: string, name: string) {
  return ack<OkRoom | Err>('join', { code, name })
}

export async function rejoinGame(code: string, playerId: string) {
  return ack<OkRoom | Err>('rejoin', { code, playerId })
}

export async function startGame() {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('startGame', {})
}

export async function labAction(action: string, data: Record<string, unknown> = {}) {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('labAction', { action, data })
}

export async function backToLobby() {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('backToLobby', {})
}

export async function rematch() {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('rematch', {})
}

export async function setDifficulty(difficulty: Difficulty) {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('setDifficulty', { difficulty })
}

export async function setSeries(enabled: boolean) {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('setSeries', { enabled })
}

export async function linkRace(partnerCode: string) {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('linkRace', { partnerCode })
}

export async function endParty() {
  return ack<{ ok: boolean; error?: string; room?: PublicRoom }>('endParty', {})
}

export async function leaveParty() {
  return ack<{ ok: boolean; error?: string }>('leave', {})
}

/** Re-bind saved session to the current socket after reconnect. */
export async function ensureSessionBound(retries = 4) {
  const session = loadSession()
  if (!session) return null
  if (rejoinInFlight) return rejoinInFlight
  rejoinInFlight = (async () => {
    for (let i = 0; i < retries; i++) {
      try {
        const last = await rejoinGame(session.code, session.playerId)
        if (last.ok && last.room) return last
        if (!last.ok && last.error && isGoneError(last.error)) {
          clearSession()
          return { ok: false, error: last.error }
        }
      } catch {
        // transient — retry
      }
      await new Promise((r) => setTimeout(r, 700 * (i + 1)))
    }
    return { ok: false, error: 'rejoin failed' }
  })()
  try {
    return await rejoinInFlight
  } finally {
    rejoinInFlight = null
  }
}

const SESSION_KEY = 'scourgeborn-session'

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    return raw ? (JSON.parse(raw) as Session) : null
  } catch {
    return null
  }
}

export function saveSession(session: Session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session))
}

export function clearSession() {
  localStorage.removeItem(SESSION_KEY)
}
