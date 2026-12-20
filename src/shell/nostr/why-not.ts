import { lookup } from 'node:dns/promises'
import { connect as tcpConnect } from 'node:net'
import { connect as tlsConnect } from 'node:tls'

/** Why a relay address will not connect, in words.
 *
 *  A WebSocket that fails says only that it failed. So, once per run of
 *  failures, the same address is tried by hand: is there such a name, does
 *  anything answer there, does it answer securely. This reaches nowhere the
 *  connection attempt itself did not just reach. */
export async function whyNot(url: string, timeoutMs = 5_000): Promise<string> {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'That is not an address.'
  }
  const secure = u.protocol === 'wss:'
  const host = u.hostname.replace(/^\[|\]$/g, '')
  const port = Number(u.port) || (secure ? 443 : 80)
  try {
    await lookup(host)
  } catch {
    return `There is no such name as ${host}. Check the address for a typing mistake.`
  }
  return new Promise((resolve) => {
    const socket = secure ? tlsConnect({ host, port, servername: host }) : tcpConnect({ host, port })
    const done = (words: string): void => {
      clearTimeout(timer)
      socket.destroy()
      resolve(words)
    }
    const timer = setTimeout(() => done(`${host} did not answer within ${Math.round(timeoutMs / 1000)} seconds. It may be down, or something between you and it is blocking the connection.`), timeoutMs)
    timer.unref?.()
    socket.once(secure ? 'secureConnect' : 'connect', () =>
      done(`Something answers at ${host}, but it did not accept a relay connection. It may not be a relay, or the path after the name may be wrong.`)
    )
    socket.once('error', (e: NodeJS.ErrnoException) => {
      const code = e.code ?? ''
      if (code === 'ECONNREFUSED') return done(`Nothing is listening at ${host} on port ${port}. The relay may be down.`)
      if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ECONNRESET')
        return done(`${host} could not be reached. It may be down, or you may be offline.`)
      if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code)) return done(`${host} answered, but its security certificate was not accepted (${code}).`)
      if (/SSL|TLS|EPROTO/.test(code)) return done(`${host} answered, but not with a secure connection. Try ws:// only if you trust the network in between.`)
      done(`Could not connect to ${host}${code ? ` (${code})` : ''}.`)
    })
  })
}
