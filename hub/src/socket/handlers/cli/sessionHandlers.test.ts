import { describe, expect, it } from 'bun:test'
import { Store, type StoredSession } from '../../../store'
import type { SyncEvent } from '../../../sync/syncEngine'
import { SSEManager } from '../../../sse/sseManager'
import { VisibilityTracker } from '../../../visibility/visibilityTracker'
import type { CliSocketWithData } from '../../socketTypes'
import { registerSessionHandlers } from './sessionHandlers'

class FakeSocket {
    readonly roomEvents: Array<{ room: string; event: string; data: unknown }> = []
    private readonly handlers = new Map<string, (data: unknown) => void>()

    on(event: string, handler: (data: unknown) => void): this {
        this.handlers.set(event, handler)
        return this
    }

    to(room: string): { emit: (event: string, data: unknown) => void } {
        return {
            emit: (event: string, data: unknown) => {
                this.roomEvents.push({ room, event, data })
            }
        }
    }

    trigger(event: string, data: unknown): void {
        this.handlers.get(event)?.(data)
    }
}

function redundantGoalStatusContent(message: string): unknown {
    return {
        role: 'agent',
        content: {
            id: `event-${message}`,
            type: 'event',
            data: { type: 'message', message }
        }
    }
}

describe('cli session handlers', () => {
    it('deletes and broadcasts queued messages dropped by CLI isolate commands', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('dropped-queue-session', {}, null, 'default')
        const droppedMessage = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'normal follow-up' } },
            'local-dropped'
        )
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger('messages-dropped', {
            sid: session.id,
            localIds: ['local-dropped']
        })

        expect(store.messages.lookupQueuedMessage(session.id, 'local-dropped').status).toBe('absent')
        expect(webEvents).toContainEqual({
            type: 'message-cancelled',
            sessionId: session.id,
            messageId: droppedMessage.id,
            localId: 'local-dropped'
        })
    })

    it('does not cancel a dropped localId that was already marked invoked', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('invoked-dropped-queue-session', {}, null, 'default')
        const invokedMessage = store.messages.addMessage(
            session.id,
            { role: 'user', content: { type: 'text', text: 'already consumed' } },
            'local-invoked'
        )
        store.messages.markMessagesInvoked(session.id, ['local-invoked'], Date.now())
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger('messages-dropped', {
            sid: session.id,
            localIds: ['local-invoked']
        })

        const lookup = store.messages.lookupQueuedMessage(session.id, invokedMessage.id)
        expect(lookup.status).toBe('invoked')
        expect(webEvents).toEqual([])
    })

    it('ignores dropped localIds that do not match a queued message', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('missing-dropped-queue-session', {}, null, 'default')
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger('messages-dropped', {
            sid: session.id,
            localIds: ['missing-local-id']
        })

        expect(store.messages.lookupQueuedMessage(session.id, 'missing-local-id').status).toBe('absent')
        expect(webEvents).toEqual([])
    })

    it('drops redundant goal status events before persistence and broadcast', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('goal-status-session', {}, null, 'default')
        const socket = new FakeSocket()
        const webEvents: SyncEvent[] = []

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                webEvents.push(event)
            }
        })

        socket.trigger('message', {
            sid: session.id,
            message: redundantGoalStatusContent('Goal active · 8016 tokens')
        })

        expect(store.messages.getMessages(session.id)).toHaveLength(0)
        expect(socket.roomEvents).toHaveLength(0)
        expect(webEvents).toHaveLength(0)
    })

    it('persists and broadcasts Codex tool output delta messages to SSE subscribers', () => {
        const store = new Store(':memory:')
        const session = store.sessions.getOrCreateSession('tool-output-delta-session', {}, null, 'default')
        const socket = new FakeSocket()
        const sse = new SSEManager(0, new VisibilityTracker())
        const allSubscriberEvents: SyncEvent[] = []
        const sessionSubscriberEvents: SyncEvent[] = []
        const otherSessionEvents: SyncEvent[] = []

        sse.subscribe({
            id: 'web-all',
            namespace: 'default',
            all: true,
            visibility: 'visible',
            send: (event) => {
                allSubscriberEvents.push(event)
            },
            sendHeartbeat: () => {}
        })
        sse.subscribe({
            id: 'web-session',
            namespace: 'default',
            sessionId: session.id,
            visibility: 'visible',
            send: (event) => {
                sessionSubscriberEvents.push(event)
            },
            sendHeartbeat: () => {}
        })
        sse.subscribe({
            id: 'web-other-session',
            namespace: 'default',
            sessionId: 'other-session',
            visibility: 'visible',
            send: (event) => {
                otherSessionEvents.push(event)
            },
            sendHeartbeat: () => {}
        })

        registerSessionHandlers(socket as unknown as CliSocketWithData, {
            store,
            resolveSessionAccess: () => ({ ok: true, value: session as StoredSession }),
            emitAccessError: () => {
                throw new Error('unexpected access error')
            },
            onWebappEvent: (event) => {
                sse.broadcast({ ...event, namespace: 'default' })
            }
        })

        const content = {
            role: 'agent',
            content: {
                type: 'codex',
                data: {
                    type: 'tool-call-output-delta',
                    callId: 'cmd-1',
                    delta: 'TOOL-DELTA-LINE-001\n'
                }
            }
        }

        socket.trigger('message', {
            sid: session.id,
            message: content
        })

        const persisted = store.messages.getMessages(session.id)
        expect(persisted).toHaveLength(1)
        expect(persisted[0].content).toEqual(content)
        expect((persisted[0].content as typeof content).content.data.callId).toBe('cmd-1')
        expect((persisted[0].content as typeof content).content.data.delta).toBe('TOOL-DELTA-LINE-001\n')

        const expectedSseEvent = expect.objectContaining({
            type: 'message-received',
            namespace: 'default',
            sessionId: session.id,
            message: expect.objectContaining({
                id: persisted[0].id,
                seq: persisted[0].seq,
                content
            })
        })
        expect(allSubscriberEvents).toContainEqual(expectedSseEvent)
        expect(sessionSubscriberEvents).toContainEqual(expectedSseEvent)
        expect(otherSessionEvents).toHaveLength(0)

        expect(socket.roomEvents).toContainEqual(expect.objectContaining({
            room: `session:${session.id}`,
            event: 'update',
            data: expect.objectContaining({
                body: expect.objectContaining({
                    t: 'new-message',
                    sid: session.id,
                    message: expect.objectContaining({
                        id: persisted[0].id,
                        content
                    })
                })
            })
        }))
    })
})
