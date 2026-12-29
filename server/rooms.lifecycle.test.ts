import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  allRooms,
  createRoom,
  getRoom,
  handleDisconnect,
  joinRoom,
  labAction,
  onPhaseTimeout,
  pruneIdleRooms,
  reconnectSocket,
  restoreRooms,
  startGame,
  toPublicRoom,
} from './rooms.js'
import type { Room } from './types.js'

const HOUR = 60 * 60 * 1000

function startParty(prefix: string) {
  const { room, playerId: hostId } = createRoom('Host', `${prefix}-host`, 'sv')
  const ids = ['Ada', 'Bo', 'Cy'].map((name) => {
    const res = joinRoom(room.code, name, `${prefix}-${name}`)
    if ('error' in res) throw new Error(res.error)
    return res.playerId
  })
  const started = startGame(room.code, hostId)
  if ('error' in started) throw new Error(started.error)
  return { room, ids }
}

describe('abandoned games', () => {
  it('go idle and get pruned once everyone has left', () => {
    const { room, playerId } = createRoom('Host', 'idle-host', 'sv')
    startGame(room.code, playerId)
    handleDisconnect('idle-host')
    room.updatedAt = Date.now() - 13 * HOUR
    room.lastTickAt = 0

    assert.equal(onPhaseTimeout(room), false)
    pruneIdleRooms()
    assert.equal(getRoom(room.code), null)
  })

  it('tick once per second while someone is connected', () => {
    const { room, playerId } = createRoom('Host', 'tick-host', 'sv')
    startGame(room.code, playerId)
    room.updatedAt = 0
    assert.equal(onPhaseTimeout(room), false)
    assert.equal(room.updatedAt, 0)
    room.lastTickAt -= 1000
    assert.equal(onPhaseTimeout(room), true)
    assert.ok(room.updatedAt > 0)
  })
})

describe('session tokens across a restart', () => {
  it('still reject a wrong token and accept the right one', async () => {
    const { room, playerId: hostId } = createRoom('Host', 'tok-host', 'sv')
    const joined = joinRoom(room.code, 'Ada', 'tok-ada')
    if ('error' in joined) throw new Error(joined.error)
    // Tokens must exist already here, since this is what create/join persist.
    const saved = JSON.parse(JSON.stringify(room)) as Room
    const token = saved.sessionTokens?.[hostId]
    assert.ok(token)
    assert.ok(saved.sessionTokens?.[joined.playerId])

    allRooms().delete(room.code)
    restoreRooms([saved])

    assert.ok('error' in (await reconnectSocket(room.code, hostId, 'tok-evil', 'wrong')))
    assert.ok('error' in (await reconnectSocket(room.code, hostId, 'tok-evil')))
    assert.ok(!('error' in (await reconnectSocket(room.code, hostId, 'tok-new', token))))
  })

  it('are never part of the public room', () => {
    const { room, playerId } = createRoom('Host', 'tok-pub', 'sv')
    const token = room.sessionTokens![playerId]!
    assert.ok(!JSON.stringify(toPublicRoom(room, playerId)).includes(token))
  })
})

describe('stations with nobody online', () => {
  it('can be worked by teammates until the player is back', async () => {
    const { room, ids } = startParty('cover')
    const [ada, bo] = ids as [string, string]
    assert.equal(room.lab[ada]?.assignedStation, 'extractor')
    assert.deepEqual(toPublicRoom(room, bo).openStations, [])
    assert.ok('error' in labAction(room.code, bo, 'extract', { element: 'red_rna' }))

    handleDisconnect('cover-Ada')
    assert.deepEqual(toPublicRoom(room, bo).openStations, ['extractor'])
    assert.ok(!('error' in labAction(room.code, bo, 'extract', { element: 'red_rna' })))
    assert.equal(room.lab[bo]?.itemInHand, 'red_rna')

    await reconnectSocket(room.code, ada, 'cover-Ada-2', room.sessionTokens![ada])
    assert.deepEqual(toPublicRoom(room, bo).openStations, [])
    labAction(room.code, bo, 'drop')
    assert.ok('error' in labAction(room.code, bo, 'extract', { element: 'red_rna' }))
  })
})
