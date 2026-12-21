// Open Sound Control 1.0: decode and encode, for the messages that MuseLog
// sends. No dependency.

export interface OscMessage {
  address: string
  args: (number | string | boolean)[]
}

const text = new TextDecoder()

// One UDP datagram holds one message, or a bundle of messages. A datagram
// that is not OSC gives an empty list.
export function decodeOsc(buf: Uint8Array): OscMessage[] {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const out: OscMessage[] = []

  // A string ends at a zero byte, and is filled with zeros to 4 bytes.
  const str = (pos: number, end: number): [string, number] => {
    let z = pos
    while (z < end && buf[z] !== 0) z++
    if (z >= end) throw new Error('string has no end')
    return [text.decode(buf.subarray(pos, z)), (z + 4) & ~3]
  }

  const read = (start: number, end: number): void => {
    let [address, pos] = str(start, end)
    if (address === '#bundle') {
      pos += 8 // time tag
      while (pos + 4 <= end) {
        const size = view.getInt32(pos)
        if (size <= 0 || pos + 4 + size > end) throw new Error('bad bundle')
        read(pos + 4, pos + 4 + size)
        pos += 4 + size
      }
      return
    }
    const args: OscMessage['args'] = []
    if (pos < end && buf[pos] === 0x2c /* , */) {
      let tags: string
      ;[tags, pos] = str(pos, end)
      for (const tag of tags.slice(1)) {
        if (tag === 'i') (args.push(view.getInt32(pos)), (pos += 4))
        else if (tag === 'f') (args.push(view.getFloat32(pos)), (pos += 4))
        else if (tag === 'd') (args.push(view.getFloat64(pos)), (pos += 8))
        else if (tag === 'h') (args.push(Number(view.getBigInt64(pos))), (pos += 8))
        else if (tag === 's' || tag === 'S') {
          let s: string
          ;[s, pos] = str(pos, end)
          args.push(s)
        } else if (tag === 'T') args.push(true)
        else if (tag === 'F') args.push(false)
        else if (tag === 't') pos += 8
        else if (tag === 'b') pos += 4 + ((view.getInt32(pos) + 3) & ~3)
        else if (tag !== 'N' && tag !== 'I') throw new Error(`unknown type tag ${tag}`)
      }
    }
    out.push({ address, args })
  }

  try {
    read(0, buf.byteLength)
  } catch {
    // Not OSC, or cut short: keep the messages that were complete.
  }
  return out
}

// One message with numbers only. `tag` is 'f' (32-bit float) or 'i' (32-bit
// integer) for all arguments.
export function encodeOsc(address: string, args: number[], tag: 'f' | 'i' = 'f'): Uint8Array {
  const pad = (s: string): Uint8Array => {
    const bytes = new TextEncoder().encode(s)
    const out = new Uint8Array((bytes.length + 4) & ~3)
    out.set(bytes)
    return out
  }
  const a = pad(address)
  const t = pad(`,${tag.repeat(args.length)}`)
  const out = new Uint8Array(a.length + t.length + 4 * args.length)
  out.set(a)
  out.set(t, a.length)
  const view = new DataView(out.buffer)
  args.forEach((v, i) => {
    const pos = a.length + t.length + 4 * i
    if (tag === 'i') view.setInt32(pos, Math.round(v))
    else view.setFloat32(pos, v)
  })
  return out
}
