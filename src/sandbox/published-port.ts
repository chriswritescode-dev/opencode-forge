import { createHash } from 'node:crypto'
import { createServer } from 'node:net'

export interface PublishedPortRange {
  start: number
  end: number
}

export const PUBLISHED_PORTS_PER_SANDBOX = 2

function buildPublishedPortPairs(range: PublishedPortRange): number[][] {
  const pairs: number[][] = []
  for (
    let port = range.start;
    port + PUBLISHED_PORTS_PER_SANDBOX - 1 <= range.end;
    port += PUBLISHED_PORTS_PER_SANDBOX
  ) {
    pairs.push(Array.from({ length: PUBLISHED_PORTS_PER_SANDBOX }, (_, index) => port + index))
  }
  return pairs
}

export function orderPublishedPortCandidates(key: string, range: PublishedPortRange): number[][] {
  const pairs = buildPublishedPortPairs(range)
  const size = pairs.length
  if (size === 0) return []
  const offset = createHash('sha256').update(key).digest().readUInt32BE(0) % size
  const candidates: number[][] = []
  for (let index = 0; index < size; index += 1) {
    candidates.push(pairs[(offset + index) % size])
  }
  return candidates
}

const UNSUPPORTED_ADDRESS_CODES = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT'])

function isPortFreeOn(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', (err: NodeJS.ErrnoException) => resolve(UNSUPPORTED_ADDRESS_CODES.has(err.code ?? '')))
    server.listen(port, host, () => {
      server.close(() => resolve(true))
    })
  })
}

export async function isHostPortFree(port: number): Promise<boolean> {
  const results = await Promise.all([isPortFreeOn(port, '127.0.0.1'), isPortFreeOn(port, '::1')])
  return results.every(Boolean)
}
